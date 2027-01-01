// Stepflow hub: one local server for every open flow, each a tab on one page.
//   node server.mjs <flow.json> [--no-open]   add a flow to the hub (starting the hub if needed),
//                                             then wait until that flow is finished and report it
//   node server.mjs --hub                     run the hub itself (started detached by the line above)
import { createServer } from 'node:http';
import { readFileSync, writeFileSync, mkdirSync, openSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { randomUUID, randomBytes, createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  createStore, contextPrompt, statusLine, renderRunbook, learningInput, hasLearnings, LEARN_PROMPT, STATUSES,
  REPLAN_PROMPT, replanInput, parseReplan, applyReplan, replaceable, deviated,
} from './flow.mjs';
import { runClaude, stopAll } from './claude.mjs';

const SELF = fileURLToPath(import.meta.url);
const PAGE = fileURLToPath(new URL('./page.html', import.meta.url));
const SUMMARIZE_PROMPT = 'Summarize the lesson from this conversation in 1-3 short lines: what was wrong with the step as written and what fixed it. Reply with only the lesson text.';
const DEFAULT_PORT = 47821; // a fixed first choice, so two hubs starting at once can't both get a port
const IDLE_MS = 10 * 60 * 1000; // a hub with no open flows for this long exits

// Every export is also kept here, one file per flow, so later sessions can reuse it.
export const runbookLibrary = () => join(process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'), 'stepflow', 'runbooks');
// The hub's address and secret: `hub.json` here.
export const stepflowHome = () => process.env.STEPFLOW_HOME || join(homedir(), '.stepflow');
const hubFile = () => join(stepflowHome(), 'hub.json');

class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', d => {
      data += d;
      if (data.length > 1e6) reject(new HttpError(413, 'Body too large'));
    });
    req.on('end', () => {
      if (!data) return resolve({});
      try { resolve(JSON.parse(data)); } catch { reject(new HttpError(400, 'Invalid JSON')); }
    });
    req.on('error', reject);
  });
}

function openBrowser(url) {
  const [cmd, args] = process.platform === 'win32' ? ['rundll32', ['url.dll,FileProtocolHandler', url]]
    : process.platform === 'darwin' ? ['open', [url]] : ['xdg-open', [url]];
  spawn(cmd, args, { detached: true, stdio: 'ignore' }).on('error', () => {}).unref();
}

function readJson(path) {
  try { return JSON.parse(readFileSync(path, 'utf8')); } catch { return null; }
}

async function hubFetch(hub, method, path, body) {
  const res = await fetch(`http://127.0.0.1:${hub.port}${path}`, {
    method, headers: { 'content-type': 'application/json', 'x-stepflow-token': hub.token },
    body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(5000),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new HttpError(res.status, data.error || `HTTP ${res.status}`);
  return data;
}

const isHubAt = hub => hubFetch(hub, 'GET', '/api/flows').then(() => true, () => false);

function listen(server, port) {
  return new Promise((resolve, reject) => {
    const onError = err => { server.off('listening', onListening); reject(err); };
    const onListening = () => { server.off('error', onError); resolve(server.address().port); };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(port, '127.0.0.1');
  });
}

// One flow inside the hub: its store, spin-off turns, replans and runbook export.
function openFlow(flowPath, id) {
  const dir = dirname(flowPath);
  const store = createStore(flowPath);
  const { flow } = store;
  const busy = new Set();
  const progress = {}; // step id -> { since, tool, detail } while a turn runs

  const findStep = stepId => {
    const step = flow.steps.find(s => s.id === stepId);
    if (!step) throw new HttpError(404, `No step ${stepId}`);
    return step;
  };

  // One spin-off turn. `record: false` keeps the exchange out of the visible thread.
  async function turn(step, text, { record = true } = {}) {
    if (busy.has(step.id)) throw new HttpError(409, 'Claude is still working on this step');
    busy.add(step.id);
    progress[step.id] = { since: new Date().toISOString() };
    try {
      const isFirst = !step.sessionId;
      const contextFile = join(dir, `context-${step.id}.md`);
      await store.update(() => {
        if (isFirst) {
          step.sessionId = randomUUID();
          writeFileSync(contextFile, contextPrompt(flow, step.id));
        }
        if (record) step.messages.push({ role: 'user', text, at: new Date().toISOString() });
      });
      const result = await runClaude({
        message: isFirst ? text : `${statusLine(flow)}\n\n${text}`,
        cwd: flow.cwd, sessionId: step.sessionId, isFirst, contextFile, allowed: step.allowed,
        onProgress: p => Object.assign(progress[step.id], p),
      });
      await store.update(() => {
        if (isFirst && result.error) step.sessionId = undefined; // let the next message start a fresh session
        step.cost = (step.cost ?? 0) + result.cost;
        if (record) step.messages.push({ role: 'assistant', text: result.text, denials: result.denials, error: result.error, cost: result.cost, at: new Date().toISOString() });
      });
      return result;
    } finally {
      busy.delete(step.id);
      delete progress[step.id];
    }
  }

  // A one-off claude turn (fresh session each export) that writes the "What we learned" section.
  async function learn() {
    if (!hasLearnings(flow)) return '';
    const contextFile = join(dir, 'context-learn.md');
    writeFileSync(contextFile, LEARN_PROMPT);
    const result = await runClaude({ message: learningInput(flow), cwd: dir, sessionId: randomUUID(), isFirst: true, contextFile, timeoutMs: 300000 });
    await addExtraCost(result.cost);
    return result.error || !result.text.trim() ? `_Could not summarize the learnings: ${result.error || 'empty reply'}_` : result.text;
  }

  // Cost of turns that belong to no step (learning summary, replans).
  const addExtraCost = cost => (cost ? store.update(() => { flow.extraCost = (flow.extraCost ?? 0) + cost; }) : undefined);

  // Dynamic steps: one replan at a time; a trigger that arrives meanwhile runs after it (latest wins).
  let replanning = false, queuedTrigger = null, replanDone = Promise.resolve();
  function scheduleReplan(stepId) {
    if (flow.dynamic === false) return;
    queuedTrigger = stepId;
    if (replanning) return;
    replanning = true;
    replanDone = (async () => {
      try {
        while (queuedTrigger) {
          const trigger = queuedTrigger;
          queuedTrigger = null;
          await replan(trigger).catch(() => {});
        }
      } finally {
        replanning = false;
      }
    })();
  }

  async function replan(triggerId) {
    const open = replaceable(flow, triggerId);
    if (!open.length) return;
    const contextFile = join(dir, 'context-replan.md');
    writeFileSync(contextFile, REPLAN_PROMPT);
    const result = await runClaude({ message: replanInput(flow, triggerId, open), cwd: dir, sessionId: randomUUID(), isFirst: true, contextFile, timeoutMs: 300000 });
    await addExtraCost(result.cost);
    const plan = !result.error && parseReplan(result.text);
    if (!plan) return;
    // The user may have started on one of those steps while Claude was thinking: then this plan is stale.
    const now = new Set(replaceable(flow, triggerId).map(s => s.id));
    if (open.some(s => !now.has(s.id))) return void (queuedTrigger ??= triggerId);
    await store.update(() => applyReplan(flow, triggerId, open, plan));
  }

  let exporting = false;
  async function exportRunbook() {
    if (exporting) throw new HttpError(409, 'An export is already running');
    exporting = true;
    try {
      const markdown = renderRunbook(flow, await learn());
      const path = join(dir, 'runbook.md');
      writeFileSync(path, markdown);
      const libraryPath = join(runbookLibrary(), `${basename(dir)}.md`);
      mkdirSync(dirname(libraryPath), { recursive: true });
      writeFileSync(libraryPath, markdown);
      return { path, libraryPath, markdown };
    } finally {
      exporting = false;
    }
  }

  const publicFlow = () => ({ ...flow, id, busy: [...busy], progress, version: store.version, replanning });
  // What the tab strip needs, for every open flow on each poll.
  const summary = () => ({
    id, title: flow.title, version: store.version, replanning, busy: busy.size,
    done: flow.steps.filter(s => s.status !== 'pending' && s.status !== 'blocked').length, total: flow.steps.length,
  });

  async function handle(method, sub, body) {
    if (method === 'GET' && sub === '') return publicFlow();
    if (method !== 'POST') throw new HttpError(404, 'Not found');
    if (sub === '/export') return exportRunbook();

    const m = sub.match(/^\/steps\/([^/]+)\/(status|lesson|chat|allow|summarize)$/);
    if (!m) throw new HttpError(404, 'Not found');
    const step = findStep(decodeURIComponent(m[1]));
    switch (m[2]) {
      case 'status':
        if (!STATUSES.includes(body.status)) throw new HttpError(400, 'Invalid status');
        await store.update(() => { step.status = body.status; });
        if (['done', 'skipped'].includes(step.status) && deviated(step)) scheduleReplan(step.id);
        return publicFlow();
      case 'lesson':
        if (typeof body.lesson !== 'string') throw new HttpError(400, 'lesson must be a string');
        await store.update(() => { step.lesson = body.lesson; });
        if (['done', 'skipped'].includes(step.status) && step.lesson) scheduleReplan(step.id);
        return publicFlow();
      case 'chat':
        if (typeof body.message !== 'string' || !body.message.trim()) throw new HttpError(400, 'Empty message');
        await turn(step, body.message.trim());
        return { messages: step.messages };
      case 'allow':
        if (typeof body.rule !== 'string' || !body.rule) throw new HttpError(400, 'Missing rule');
        if (busy.has(step.id)) throw new HttpError(409, 'Claude is still working on this step');
        await store.update(() => { if (!step.allowed.includes(body.rule)) step.allowed.push(body.rule); });
        await turn(step, `Approved — retry: ${body.rule}`);
        return { messages: step.messages };
      case 'summarize': {
        if (!step.sessionId) throw new HttpError(400, 'No spin-off conversation on this step yet');
        const result = await turn(step, SUMMARIZE_PROMPT, { record: false });
        if (result.error) throw new HttpError(502, result.error);
        await store.update(() => { step.lesson = result.text.trim(); });
        return { lesson: step.lesson };
      }
    }
  }

  // Finish closes only this flow: the runbook is saved and flow.json gets finishedAt.
  async function finish() {
    const result = await exportRunbook();
    await store.update(() => { flow.finishedAt = new Date().toISOString(); });
    return result;
  }

  return { id, path: flowPath, store, handle, finish, summary, replanDone: () => replanDone };
}

// The hub. Returns null when another hub already serves this STEPFLOW_HOME.
// `onIdle` runs once it has had no open flows for `idleMs` (the CLI hub exits then);
// `onStop` runs when the page's Stop server button is pressed, once the reply is sent and running Claude turns are killed.
export async function startHub({ port: wantedPort, onIdle, onStop, idleMs = IDLE_MS } = {}) {
  mkdirSync(stepflowHome(), { recursive: true });
  // The secret is created once (exclusively, so hubs racing to start share it) and kept across restarts,
  // so an open page reconnects to a restarted hub.
  try { writeFileSync(hubFile(), JSON.stringify({ token: randomBytes(16).toString('hex') }), { flag: 'wx' }); } catch {}
  const saved = readJson(hubFile());
  if (!saved?.token) throw new Error(`Unreadable ${hubFile()}`);
  const { token } = saved;
  const flows = new Map(); // id -> openFlow(...)
  const pages = new Set(); // open pages' event streams
  let port;

  const push = event => { for (const res of pages) res.write(`data: ${JSON.stringify(event)}\n\n`); };

  let idleTimer = null;
  const checkIdle = () => {
    clearTimeout(idleTimer);
    if (onIdle && !flows.size) idleTimer = setTimeout(onIdle, idleMs);
  };

  function addFlow(path) {
    path = resolve(path);
    let entry = [...flows.values()].find(f => f.path === path);
    if (!entry) {
      const base = basename(dirname(path)).replace(/[^\w.-]/g, '-') || 'flow';
      let id = base;
      for (let n = 2; flows.has(id); n++) id = `${base}-${n}`;
      entry = openFlow(path, id);
      flows.set(id, entry);
      // A reopened flow is open again; finishedAt marks only the run that pressed Finish.
      if (entry.store.flow.finishedAt) entry.store.update(f => { delete f.finishedAt; });
      checkIdle();
    }
    push({ focus: entry.id });
    return { id: entry.id, pageOpen: pages.size > 0 };
  }

  const getFlow = id => {
    const entry = flows.get(id);
    if (!entry) throw new HttpError(404, `No open flow ${id}`);
    return entry;
  };

  // A page open since an older release polls a newer hub; seeing a different version, it reloads itself.
  const page = readFileSync(PAGE, 'utf8');
  const pageVersion = createHash('sha256').update(page).digest('hex').slice(0, 12);

  async function route(req, res) {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (req.method === 'GET' && url.pathname === '/') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
      return res.end(page.replace('__PAGE_VERSION__', pageVersion));
    }
    if (!url.pathname.startsWith('/api/')) throw new HttpError(404, 'Not found');
    // EventSource can't send headers, so the event stream alone takes the secret in the query.
    const given = url.pathname === '/api/events' ? url.searchParams.get('t') : req.headers['x-stepflow-token'];
    if (given !== token) throw new HttpError(403, 'Bad token');

    if (req.method === 'GET' && url.pathname === '/api/events') {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store' });
      res.write(': open\n\n');
      pages.add(res);
      req.on('close', () => pages.delete(res));
      return;
    }
    const body = req.method === 'POST' ? await readBody(req) : {};
    if (req.method === 'POST' && url.pathname === '/api/stop') {
      if (!onStop) throw new HttpError(404, 'Not found');
      res.on('finish', () => stopAll().then(onStop)); // running spin-offs die with the hub
      return { stopping: true };
    }
    if (url.pathname === '/api/flows') {
      if (req.method === 'GET') return { flows: [...flows.values()].map(f => f.summary()), page: pageVersion };
      if (req.method !== 'POST') throw new HttpError(404, 'Not found');
      if (typeof body.path !== 'string' || !body.path) throw new HttpError(400, 'Missing path');
      try { return addFlow(body.path); } catch (err) { throw new HttpError(400, `Cannot open ${body.path}: ${err.message}`); }
    }
    const m = url.pathname.match(/^\/api\/flows\/([^/]+)(\/.*)?$/);
    if (!m) throw new HttpError(404, 'Not found');
    const entry = getFlow(decodeURIComponent(m[1]));
    if (req.method === 'POST' && m[2] === '/finish') {
      const result = await entry.finish();
      flows.delete(entry.id);
      checkIdle();
      return result;
    }
    return entry.handle(req.method, m[2] ?? '', body);
  }

  const server = createServer(async (req, res) => {
    const send = (status, obj) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(obj));
    };
    // DNS-rebinding guard: only accept our own loopback origin.
    if (![`127.0.0.1:${port}`, `localhost:${port}`].includes(req.headers.host)) return send(403, { error: 'Bad host' });
    try {
      const result = await route(req, res);
      if (!res.headersSent) send(200, result);
    } catch (err) {
      if (!res.headersSent) send(err.status ?? 500, { error: err.message });
    }
  });

  const first = wantedPort ?? saved.port ?? DEFAULT_PORT;
  try {
    port = await listen(server, first);
  } catch (err) {
    if (err.code !== 'EADDRINUSE' || first === 0) throw err;
    if (await isHubAt({ port: first, token })) return null;
    port = await listen(server, 0);
  }
  writeFileSync(hubFile(), JSON.stringify({ token, port, pid: process.pid }));
  checkIdle();

  return {
    url: `http://127.0.0.1:${port}/?t=${token}`, port, token, addFlow,
    flow: id => flows.get(id),
    close() {
      clearTimeout(idleTimer);
      for (const res of pages) res.end();
      server.close();
      server.closeAllConnections?.();
    },
  };
}

// What the starting Claude Code session gets when Finish is pressed: it runs the CLI as a
// background task, and the task's exit hands it this output.
export const finishReport = (flowPath, runbookPath, markdown) =>
  `STEPFLOW FINISHED: ${flowPath}\nRunbook: ${runbookPath}\nThe user finished this stepflow. Read their answers below (statuses and lessons) and carry on with the work that was waiting on them.\n\n${markdown}`;

// Starts the hub outside this process tree, so it outlives the session that started it
// (the launcher in between exits at once, leaving the hub without a parent to be killed with).
const detach = (args, stdio = 'ignore') =>
  spawn(process.execPath, [SELF, ...args], { detached: true, stdio, windowsHide: true }).unref();

async function connectHub() {
  const deadline = Date.now() + 10000;
  let launched = false;
  for (;;) {
    const hub = readJson(hubFile());
    if (hub?.port && await isHubAt(hub)) return hub;
    if (!launched) { detach(['--launch-hub']); launched = true; }
    if (Date.now() > deadline) throw new Error(`The stepflow server did not start; see ${join(stepflowHome(), 'hub.log')}`);
    await new Promise(r => setTimeout(r, 200));
  }
}

// Adds the flow to the hub, then waits until it is no longer open there and reports how it ended.
async function runFlow(flowPath, { open, write }) {
  let hub = await connectHub();
  let added;
  try {
    added = await hubFetch(hub, 'POST', '/api/flows', { path: flowPath });
  } catch (err) {
    if (err instanceof HttpError) throw err;
    hub = await connectHub(); // the hub stopped in between: start a new one
    added = await hubFetch(hub, 'POST', '/api/flows', { path: flowPath });
  }
  const url = `http://127.0.0.1:${hub.port}/?t=${hub.token}#${encodeURIComponent(added.id)}`;
  if (open && !added.pageOpen) openBrowser(url);
  await write(`Stepflow running: ${url}`);
  for (;;) {
    await new Promise(r => setTimeout(r, 2000));
    const list = await hubFetch(hub, 'GET', '/api/flows').catch(() => null);
    if (list?.flows.some(f => f.id === added.id)) continue;
    const now = readJson(flowPath);
    const runbookPath = join(dirname(flowPath), 'runbook.md');
    return now?.finishedAt ? finishReport(flowPath, runbookPath, readFileSync(runbookPath, 'utf8')) : `Stepflow server stopped without Finish: ${flowPath}`;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === SELF) {
  const [arg, ...flags] = process.argv.slice(2);
  const write = text => new Promise(r => process.stdout.write(`${text}\n`, r));
  if (arg === '--launch-hub') {
    mkdirSync(stepflowHome(), { recursive: true });
    const log = openSync(join(stepflowHome(), 'hub.log'), 'a');
    detach(['--hub'], ['ignore', log, log]);
    process.exit(0);
  } else if (arg === '--hub') {
    const hub = await startHub({ onIdle: () => process.exit(0), onStop: () => process.exit(0) });
    if (!hub) process.exit(0); // another hub got there first
    console.log(`${new Date().toISOString()} hub listening on ${hub.port} (pid ${process.pid})`);
  } else if (arg) {
    await write(await runFlow(resolve(arg), { open: !flags.includes('--no-open'), write }));
    process.exit(0);
  } else {
    console.error('usage: node server.mjs <flow.json> [--no-open]');
    process.exit(2);
  }
}
