import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, basename } from 'node:path';
import { request } from 'node:http';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { startHub } from '../scripts/server.mjs';

const fake = fileURLToPath(new URL('./fake-claude.mjs', import.meta.url));
const cli = fileURLToPath(new URL('../scripts/server.mjs', import.meta.url));
let hub, dir, flowPath, id, log;

function writeFlow(folder, title = 'T') {
  const path = join(dir, folder, 'flow.json');
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify({
    title, goal: 'G', cwd: dir,
    steps: [{ title: 'One', body: 'do one' }, { title: 'Two', body: 'do two' }],
  }));
  return path;
}

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'stepflow-'));
  flowPath = writeFlow('2026-01-01-t');
  log = join(dir, 'log.jsonl');
  process.env.STEPFLOW_CLAUDE = `node ${fake}`;
  process.env.STEPFLOW_HOME = join(dir, 'home');
  process.env.FAKE_LOG = log;
  process.env.FAKE_MODE = 'ok';
  process.env.CLAUDE_CONFIG_DIR = join(dir, 'claude-config');
  delete process.env.FAKE_DELAY;
  delete process.env.FAKE_REPLY;
  delete process.env.FAKE_STEP_DELAY;
  hub = await startHub({ port: 0 });
  id = hub.addFlow(flowPath).id;
});
afterEach(() => hub.close());

function call(method, path, body, { headers = {}, auth = true } = {}) {
  const url = new URL(path, hub.url);
  return new Promise((resolve, reject) => {
    const req = request(url, {
      method,
      headers: { 'content-type': 'application/json', ...(auth ? { 'x-stepflow-token': hub.token } : {}), ...headers },
    }, res => {
      let data = '';
      res.on('data', d => (data += d));
      res.on('end', () => resolve({ status: res.statusCode, body: data && res.headers['content-type']?.includes('json') ? JSON.parse(data) : data }));
    });
    req.on('error', reject);
    req.end(body ? JSON.stringify(body) : undefined);
  });
}
// The flow under test: f('POST', '/x') is POST /api/flows/<id>/x.
const f = (method, sub, body, opts) => call(method, `/api/flows/${id}${sub}`, body, opts);
const replanDone = () => hub.flow(id).replanDone();
const calls = () => (existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).length : 0);

test('rejects API calls without token and never runs claude', async () => {
  assert.equal((await call('GET', '/api/flows', null, { auth: false })).status, 403);
  assert.equal((await f('GET', '', null, { auth: false })).status, 403);
  assert.equal((await f('POST', '/steps/s1/chat', { message: 'x' }, { auth: false })).status, 403);
  assert.equal(calls(), 0);
});

test('rejects foreign Host header', async () => {
  const r = await f('GET', '', null, { headers: { host: 'evil.example:80' } });
  assert.equal(r.status, 403);
});

test('flow is returned without a token; page is served', async () => {
  const r = await f('GET', '');
  assert.equal(r.status, 200);
  assert.equal(r.body.token, undefined);
  assert.equal(r.body.id, id);
  assert.equal(r.body.steps.length, 2);
  const page = await call('GET', '/?t=' + hub.token, null, { auth: false });
  assert.equal(page.status, 200);
  assert.match(page.body, /<html/i);
});

test('the page and the flow list carry the same page version, so a page from an older release reloads', async () => {
  const page = await call('GET', '/?t=' + hub.token, null, { auth: false });
  const { page: version } = (await call('GET', '/api/flows')).body;
  assert.match(version, /^[0-9a-f]{12}$/);
  assert.ok(page.body.includes(`const PAGE_VERSION = '${version}'`));
});

test('status and lesson updates persist', async () => {
  assert.equal((await f('POST', '/steps/s1/status', { status: 'done' })).status, 200);
  assert.equal((await f('POST', '/steps/s1/status', { status: 'bogus' })).status, 400);
  assert.equal((await f('POST', '/steps/s9/status', { status: 'done' })).status, 404);
  await f('POST', '/steps/s2/lesson', { lesson: 'needs admin' });
  const flow = JSON.parse(readFileSync(flowPath, 'utf8'));
  assert.equal(flow.steps[0].status, 'done');
  assert.equal(flow.steps[1].lesson, 'needs admin');
});

test('chat appends messages; second turn resumes with status line', async () => {
  const r = await f('POST', '/steps/s1/chat', { message: 'it failed' });
  assert.equal(r.status, 200);
  assert.deepEqual(r.body.messages.map(m => m.role), ['user', 'assistant']);
  assert.equal(r.body.messages[1].text, 'echo: it failed');
  const flow = JSON.parse(readFileSync(flowPath, 'utf8'));
  assert.ok(flow.steps[0].sessionId);
  assert.ok(existsSync(join(dirname(flowPath), 'context-s1.md')));
  await f('POST', '/steps/s1/chat', { message: 'again' });
  const second = JSON.parse(readFileSync(log, 'utf8').trim().split('\n')[1]);
  assert.ok(second.args.includes('--resume'));
  assert.match(second.input, /^Statuses now: /);
  assert.match(second.input, /again$/);
});

test('parallel chats on one step: one 200, one 409', async () => {
  process.env.FAKE_DELAY = '500';
  const results = await Promise.all([
    f('POST', '/steps/s1/chat', { message: 'a' }),
    f('POST', '/steps/s1/chat', { message: 'b' }),
  ]);
  assert.deepEqual(results.map(r => r.status).sort(), [200, 409]);
  assert.equal(calls(), 1);
});

test('flow reports the running turn\'s current tool, and clears it after', async () => {
  process.env.FAKE_STEP_DELAY = '800';
  const chat = f('POST', '/steps/s1/chat', { message: 'x' });
  await new Promise(r => setTimeout(r, 500));
  const during = (await f('GET', '')).body;
  assert.deepEqual(during.busy, ['s1']);
  assert.equal(during.progress.s1.tool, 'Bash');
  assert.equal(during.progress.s1.detail, 'ls -la');
  assert.ok(during.progress.s1.since);
  assert.equal((await call('GET', '/api/flows')).body.flows[0].busy, 1);
  await chat;
  assert.deepEqual((await f('GET', '')).body.progress, {});
});

test('claude error is recorded in thread', async () => {
  process.env.FAKE_MODE = 'fail';
  const r = await f('POST', '/steps/s1/chat', { message: 'x' });
  assert.equal(r.status, 200);
  assert.ok(r.body.messages[1].error);
});

test('allow adds rule and retries with allowedTools', async () => {
  await f('POST', '/steps/s1/chat', { message: 'x' });
  const r = await f('POST', '/steps/s1/allow', { rule: 'Bash(curl x)' });
  assert.equal(r.status, 200);
  const last = JSON.parse(readFileSync(log, 'utf8').trim().split('\n').at(-1));
  assert.equal(last.args[last.args.indexOf('--allowedTools') + 1], 'Bash(curl x)');
  assert.match(last.input, /Approved — retry: Bash\(curl x\)/);
  assert.deepEqual(JSON.parse(readFileSync(flowPath, 'utf8')).steps[0].allowed, ['Bash(curl x)']);
});

test('summarize sets lesson without adding to thread', async () => {
  await f('POST', '/steps/s1/chat', { message: 'x' });
  const r = await f('POST', '/steps/s1/summarize');
  assert.equal(r.status, 200);
  assert.ok(r.body.lesson);
  const step = JSON.parse(readFileSync(flowPath, 'utf8')).steps[0];
  assert.equal(step.lesson, r.body.lesson);
  assert.equal(step.messages.length, 2);
});

test('export writes runbook next to flow and into the runbook library', async () => {
  await f('POST', '/steps/s1/status', { status: 'done' });
  await f('POST', '/steps/s2/status', { status: 'done' });
  const r = await f('POST', '/export');
  assert.equal(r.status, 200);
  assert.match(readFileSync(join(dirname(flowPath), 'runbook.md'), 'utf8'), /^# T/);
  assert.match(r.body.markdown, /Needed attention/);
  assert.doesNotMatch(r.body.markdown, /What we learned/); // all done, no help needed: no claude call
  assert.equal(calls(), 0);
  assert.equal(r.body.libraryPath, join(process.env.CLAUDE_CONFIG_DIR, 'stepflow', 'runbooks', `${basename(dirname(flowPath))}.md`));
  assert.equal(readFileSync(r.body.libraryPath, 'utf8'), r.body.markdown);
});

test('export asks claude for learnings from statuses, lessons and threads', async () => {
  await f('POST', '/steps/s1/chat', { message: 'port 22 timed out' });
  await f('POST', '/steps/s2/status', { status: 'blocked' });
  const r = await f('POST', '/export');
  assert.equal(r.status, 200);
  const learn = JSON.parse(readFileSync(log, 'utf8').trim().split('\n').at(-1));
  assert.ok(learn.args.includes('--session-id'));
  assert.notEqual(learn.args[learn.args.indexOf('--session-id') + 1], JSON.parse(readFileSync(flowPath, 'utf8')).steps[0].sessionId);
  assert.match(learn.input, /User: port 22 timed out/);
  assert.match(learn.input, /Step 2: Two — blocked/);
  assert.match(r.body.markdown, /## What we learned\n\necho: Procedure: T/);
});

test('export still saves when the learning summary fails', async () => {
  await f('POST', '/steps/s1/status', { status: 'blocked' });
  process.env.FAKE_MODE = 'fail';
  const r = await f('POST', '/export');
  assert.equal(r.status, 200);
  assert.match(r.body.markdown, /Could not summarize the learnings/);
  assert.ok(existsSync(r.body.libraryPath));
});

test('spin-off replies record their cost per message and per step', async () => {
  await f('POST', '/steps/s1/chat', { message: 'a' });
  await f('POST', '/steps/s1/chat', { message: 'b' });
  const step = (await f('GET', '')).body.steps[0];
  assert.equal(step.messages[1].cost, 0.0125);
  assert.equal(step.cost, 0.025);
});

test('leaving a step as written does not replan', async () => {
  await f('POST', '/steps/s1/status', { status: 'done' });
  await replanDone();
  assert.equal(calls(), 0);
});

test('leaving a step with a lesson rewrites the untouched steps ahead', async () => {
  process.env.FAKE_REPLY = JSON.stringify({ changed: true, note: 'Port is 8080, not 80', steps: [
    { id: 's2', title: 'Two', body: 'do two on 8080' }, { title: 'Three', body: 'check it' },
  ] });
  await f('POST', '/steps/s1/lesson', { lesson: 'server listens on 8080' });
  const before = (await f('GET', '')).body.version;
  await f('POST', '/steps/s1/status', { status: 'done' });
  await replanDone();
  const flow = (await f('GET', '')).body;
  assert.deepEqual(flow.steps.map(s => [s.id, s.body]), [['s1', 'do one'], ['s2', 'do two on 8080'], ['s3', 'check it']]);
  assert.equal(flow.steps[1].revised, 'Port is 8080, not 80');
  assert.equal(flow.revisions[0].afterStep, 1);
  assert.equal(flow.extraCost, 0.0125);
  assert.ok(flow.version > before);
  assert.match(JSON.parse(readFileSync(log, 'utf8').trim()).input, /TRIGGER: step 1/);
});

test('an unusable replan reply changes nothing', async () => {
  await f('POST', '/steps/s1/lesson', { lesson: 'x' });
  await f('POST', '/steps/s1/status', { status: 'done' });
  await replanDone();
  assert.equal(calls(), 1);
  assert.deepEqual((await f('GET', '')).body.steps.map(s => s.body), ['do one', 'do two']);
});

test('a restarted hub reuses its saved port and secret', async () => {
  const { port, token } = hub;
  hub.close();
  await new Promise(r => setTimeout(r, 100));
  hub = await startHub();
  assert.equal(hub.port, port);
  assert.equal(hub.token, token);
});

test('a second hub on the same home leaves the running one alone', async () => {
  hub.close();
  hub = await startHub(); // on the saved port, which a second hub then finds taken
  assert.equal(await startHub(), null);
  assert.equal(JSON.parse(readFileSync(join(process.env.STEPFLOW_HOME, 'hub.json'), 'utf8')).port, hub.port);
});

test('several flows share the hub; adding one again gives the same tab', async () => {
  const other = writeFlow('2026-01-02-u', 'U');
  const added = hub.addFlow(other);
  assert.equal(added.id, '2026-01-02-u');
  assert.equal(hub.addFlow(flowPath).id, id);
  const same = writeFlow('x/2026-01-01-t'); // same folder name, different flow
  assert.equal(hub.addFlow(same).id, '2026-01-01-t-2');
  const list = (await call('GET', '/api/flows')).body.flows;
  assert.deepEqual(list.map(x => [x.id, x.title, x.done, x.total]), [[id, 'T', 0, 2], ['2026-01-02-u', 'U', 0, 2], ['2026-01-01-t-2', 'T', 0, 2]]);
  await call('POST', `/api/flows/${added.id}/steps/s1/status`, { status: 'done' });
  assert.equal(JSON.parse(readFileSync(other, 'utf8')).steps[0].status, 'done');
  assert.equal(JSON.parse(readFileSync(flowPath, 'utf8')).steps[0].status, 'pending');
});

test('flows are added over the API too', async () => {
  const other = writeFlow('2026-01-02-u', 'U');
  const r = await call('POST', '/api/flows', { path: other });
  assert.deepEqual(r.body, { id: '2026-01-02-u', pageOpen: false });
  assert.equal((await call('POST', '/api/flows', { path: join(dir, 'missing', 'flow.json') })).status, 400);
});

test('finish closes only that flow; the hub and other flows keep running', async () => {
  const other = hub.addFlow(writeFlow('2026-01-02-u', 'U')).id;
  const r = await f('POST', '/finish');
  assert.equal(r.status, 200);
  assert.match(r.body.markdown, /^# T/);
  assert.ok(JSON.parse(readFileSync(flowPath, 'utf8')).finishedAt);
  assert.deepEqual((await call('GET', '/api/flows')).body.flows.map(x => x.id), [other]);
  assert.equal((await f('GET', '')).status, 404);
  assert.equal((await call('GET', `/api/flows/${other}`)).status, 200);
});

test('reopening a finished flow clears finishedAt', async () => {
  await f('POST', '/finish');
  hub.addFlow(flowPath);
  await new Promise(r => setTimeout(r, 50));
  assert.equal(JSON.parse(readFileSync(flowPath, 'utf8')).finishedAt, undefined);
});

test('the event stream needs the secret and tells an open page which flow to show', async () => {
  const base = new URL(hub.url).origin;
  assert.equal((await fetch(`${base}/api/events?t=nope`)).status, 403);
  const ctl = new AbortController();
  const res = await fetch(`${base}/api/events?t=${hub.token}`, { signal: ctl.signal });
  const reader = res.body.getReader();
  await reader.read(); // ': open'
  const added = hub.addFlow(writeFlow('2026-01-02-u', 'U'));
  assert.equal(added.pageOpen, true);
  assert.match(new TextDecoder().decode((await reader.read()).value), /data: \{"focus":"2026-01-02-u"\}/);
  ctl.abort();
});

test('a hub with no open flows calls onIdle', async () => {
  hub.close();
  let idle = false;
  hub = await startHub({ port: 0, idleMs: 50, onIdle: () => { idle = true; } });
  const added = hub.addFlow(flowPath).id;
  await new Promise(r => setTimeout(r, 100));
  assert.equal(idle, false);
  await call('POST', `/api/flows/${added}/finish`);
  await new Promise(r => setTimeout(r, 100));
  assert.equal(idle, true);
});

test('stop needs the secret, replies, then calls onStop', async () => {
  assert.equal((await call('POST', '/api/stop')).status, 404); // a hub without onStop can't be stopped from the page
  hub.close();
  let stopped = false;
  hub = await startHub({ port: 0, onStop: () => { stopped = true; } });
  assert.equal((await call('POST', '/api/stop', null, { auth: false })).status, 403);
  assert.equal(stopped, false);
  const r = await call('POST', '/api/stop');
  assert.equal(r.status, 200);
  await until(() => stopped);
});

test('stop kills a running spin-off before calling onStop', async () => {
  hub.close();
  let stopped = false;
  hub = await startHub({ port: 0, onStop: () => { stopped = true; } });
  id = hub.addFlow(flowPath).id;
  process.env.FAKE_DELAY = '10000';
  const chat = f('POST', '/steps/s1/chat', { message: 'x' });
  await until(() => calls() === 1);
  const start = Date.now();
  await call('POST', '/api/stop');
  await until(() => stopped);
  assert.ok(Date.now() - start < 5000, 'onStop waited for the turn to finish instead of killing it');
  assert.match((await chat).body.messages.at(-1).error, /stopped/i);
});

function runCli(path) {
  const child = spawn(process.execPath, [cli, path, '--no-open']);
  let out = '';
  child.stdout.on('data', d => (out += d));
  const exited = new Promise(r => child.on('exit', r));
  return { out: () => out, exited, child };
}
const until = async cond => { while (!cond()) await new Promise(r => setTimeout(r, 50)); };

test('CLI adds the flow to the running hub and prints the finish report when it is finished', async () => {
  const other = writeFlow('2026-01-02-u', 'U');
  const run = runCli(other);
  await until(() => run.out().includes('running:'));
  assert.ok(run.out().includes(`127.0.0.1:${hub.port}/?t=${hub.token}#2026-01-02-u`));
  await call('POST', '/api/flows/2026-01-02-u/finish');
  assert.equal(await run.exited, 0);
  assert.match(run.out(), /STEPFLOW FINISHED: .*flow\.json\nRunbook: .*runbook\.md\n/);
  assert.match(run.out(), /## 1\. One — pending/);
  assert.equal((await f('GET', '')).status, 200); // the first flow is untouched
});

test('CLI starts a hub that outlives it when none is running', async () => {
  hub.close();
  const run = runCli(flowPath);
  await until(() => run.out().includes('running:'));
  const started = JSON.parse(readFileSync(join(process.env.STEPFLOW_HOME, 'hub.json'), 'utf8'));
  hub = { url: `http://127.0.0.1:${started.port}/`, token: started.token, close() { try { process.kill(started.pid); } catch {} } };
  run.child.kill();
  await run.exited;
  assert.equal((await f('GET', '')).status, 200);
});
