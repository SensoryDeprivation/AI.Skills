// Flow file: load/normalize/save, serialized atomic updates, prompts and runbook.
import { readFileSync, writeFileSync, renameSync } from 'node:fs';
import { homedir } from 'node:os';

export const STATUSES = ['pending', 'done', 'blocked', 'skipped'];

export function normalize(flow) {
  let changed = false;
  const fill = (obj, key, value) => {
    if (obj[key] === undefined) { obj[key] = value; changed = true; }
  };
  // Flows used to run their own server; the hub now owns the address and the secret.
  for (const key of ['token', 'port']) if (key in flow) { delete flow[key]; changed = true; }
  fill(flow, 'cwd', homedir());
  fill(flow, 'steps', []);
  // Ids end up in HTML attributes and file names, so only allow a safe charset.
  const used = new Set();
  for (const step of flow.steps) {
    if (step.id === undefined) continue;
    if (typeof step.id !== 'string' || !/^[\w-]+$/.test(step.id)) throw new Error(`Invalid step id: ${JSON.stringify(step.id)}`);
    if (used.has(step.id)) throw new Error(`Duplicate step id: ${step.id}`);
    used.add(step.id);
  }
  let next = 1;
  flow.steps.forEach(step => {
    if (step.id === undefined) {
      while (used.has(`s${next}`)) next++;
      step.id = `s${next}`;
      used.add(step.id);
      changed = true;
    }
    if (!STATUSES.includes(step.status)) { step.status = 'pending'; changed = true; }
    fill(step, 'lesson', '');
    fill(step, 'allowed', []);
    fill(step, 'messages', []);
  });
  return changed;
}

function save(path, flow) {
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, JSON.stringify(flow, null, 2));
  renameSync(tmp, path);
}

export function loadFlow(path) {
  const flow = JSON.parse(readFileSync(path, 'utf8').replace(/^﻿/, ''));
  if (normalize(flow)) save(path, flow);
  return flow;
}

// `version` goes up on every save, so the page can tell when to re-render.
export function createStore(path) {
  const flow = loadFlow(path);
  let queue = Promise.resolve();
  const store = {
    flow,
    version: 0,
    update(fn) {
      const run = queue.then(async () => {
        const result = await fn(flow);
        save(path, flow);
        store.version++;
        return result;
      });
      queue = run.catch(() => {});
      return run;
    },
  };
  return store;
}

const stepLine = (step, i) =>
  `${i + 1}. [${step.status}] ${step.title}` + (step.lesson ? `\n   Lesson: ${step.lesson}` : '');

export function contextPrompt(flow, stepId) {
  const index = flow.steps.findIndex(s => s.id === stepId);
  const step = flow.steps[index];
  return [
    'You are helping the user troubleshoot one step of a multi-step procedure (a "stepflow").',
    'The user runs the steps themselves; keep answers focused on getting this step working.',
    `Goal: ${flow.goal ?? ''}`,
    flow.context ? `Context: ${flow.context}` : '',
    'All steps:',
    flow.steps.map(stepLine).join('\n'),
    `You are helping the user with step ${index + 1}: ${step.title}`,
    'Step instructions:',
    step.body ?? '',
    step.expected ? 'Expected result:' : '',
    step.expected ?? '',
  ].filter(Boolean).join('\n\n');
}

export function statusLine(flow) {
  return 'Statuses now: ' + flow.steps.map((s, i) => `${i + 1} ${s.status}`).join(', ');
}

export const LEARN_PROMPT = [
  'You are given the record of a finished (or abandoned) multi-step procedure: each step with its status, its lesson, and the troubleshooting chat the user had about it.',
  'Write what should be learned from this run, so the next run of the same procedure goes smoothly. Use exactly these markdown sections, as bullet lists, and name the step number in each bullet:',
  '### What worked', '### What did not work (and the fix, if one was found)', '### What was confusing or unclear', '### Change for next time',
  'Only use facts from the record; write "- Nothing noted." under a section with nothing to say. Do not run tools. Reply with only the markdown.',
].join('\n\n');

const clip = (text, max = 3000) => (text.length > max ? `${text.slice(0, max)}…` : text);

// The run as plain text for the learning summary.
export function learningInput(flow) {
  const parts = [`Procedure: ${flow.title ?? ''}`, `Goal: ${flow.goal ?? ''}`];
  if (flow.context) parts.push(`Context: ${flow.context}`);
  flow.steps.forEach((s, i) => {
    parts.push(`## Step ${i + 1}: ${s.title} — ${s.status}`, s.body ?? '');
    if (s.expected) parts.push(`Expected: ${s.expected}`);
    if (s.lesson) parts.push(`Lesson: ${s.lesson}`);
    for (const m of s.messages) {
      const extra = [m.error && `(error: ${m.error})`, ...(m.denials ?? []).map(d => `(blocked: ${d.rule})`)].filter(Boolean).join(' ');
      parts.push(`${m.role === 'user' ? 'User' : 'Claude'}: ${clip(m.text ?? '')}${extra ? ' ' + extra : ''}`);
    }
  });
  return parts.join('\n\n');
}

// Nothing to learn when every step was done as written and nobody needed help.
export const hasLearnings = flow => flow.steps.some(s => s.status !== 'done' || s.lesson || s.messages.length);

export function renderRunbook(flow, learned) {
  const parts = [`# ${flow.title ?? 'Stepflow'}`, `**Goal:** ${flow.goal ?? ''}`];
  if (flow.context) parts.push(`**Context:** ${flow.context}`);
  flow.steps.forEach((s, i) => {
    parts.push(`## ${i + 1}. ${s.title} — ${s.status}`, s.body ?? '');
    if (s.expected) parts.push(`**Expected:** ${s.expected}`);
    if (s.lesson) parts.push(`> Lesson: ${s.lesson}`);
  });
  const cost = totalCost(flow);
  if (cost) parts.push(`_Claude cost (API-equivalent estimate): $${cost.toFixed(2)}_`);
  const attention = flow.steps
    .map((s, i) => ({ s, n: i + 1 }))
    .filter(({ s }) => s.status === 'blocked' || s.lesson);
  parts.push('## Needed attention');
  parts.push(attention.length
    ? attention.map(({ s, n }) => `- Step ${n} (${s.title}) — ${s.status}${s.lesson ? `: ${s.lesson}` : ''}`).join('\n')
    : '- Nothing; every step worked as written.');
  if (flow.revisions?.length) {
    parts.push('## Steps revised during the run', flow.revisions.map(r =>
      `- After step ${r.afterStep}: ${r.note || 'revised'}${r.dropped?.length ? ` (dropped: ${r.dropped.join('; ')})` : ''}`).join('\n'));
  }
  if (learned) parts.push('## What we learned', learned.trim());
  return parts.join('\n\n') + '\n';
}

// --- Dynamic steps: after the user leaves a step with a note, Claude may rewrite the steps still ahead. ---

// Only pending steps after the trigger that the user hasn't touched may be rewritten.
export const replaceable = (flow, triggerId) => {
  const i = flow.steps.findIndex(s => s.id === triggerId);
  return flow.steps.slice(i + 1).filter(s => s.status === 'pending' && !s.lesson && !s.messages.length);
};

// Worth asking Claude only when the step didn't go exactly as written.
export const deviated = step => step.status === 'skipped' || !!step.lesson || step.messages.length > 0;

export const REPLAN_PROMPT = [
  'You are given a multi-step procedure the user is working through, with each step\'s status, the user\'s notes (lessons) and troubleshooting chats.',
  'The user just finished one step (the TRIGGER). Decide whether what happened there changes the OPEN steps listed at the end: a step that is now unnecessary, a command or expectation that must change, or a step that must be added.',
  'Change nothing unless the record clearly requires it. Do not run tools.',
  'Reply with only JSON, no code fence. If nothing needs to change: {"changed": false}',
  'Otherwise: {"changed": true, "note": "<one sentence: what changed and why>", "steps": [{"id": "<id of an OPEN step you keep or edit; omit for a new step>", "title": "...", "body": "<markdown>", "expected": "<markdown>"}]}',
  '"steps" is the complete new list that replaces the OPEN steps, in order. An OPEN step you leave out is dropped.',
].join('\n\n');

export function replanInput(flow, triggerId, open) {
  const n = flow.steps.findIndex(s => s.id === triggerId) + 1;
  return [
    learningInput(flow),
    `TRIGGER: step ${n} (${flow.steps[n - 1].title}).`,
    'OPEN steps (JSON):',
    JSON.stringify(open.map(({ id, title, body, expected }) => ({ id, title, body, expected })), null, 2),
  ].join('\n\n');
}

// Returns null for "no change" or an unusable reply.
export function parseReplan(text) {
  const m = String(text ?? '').match(/\{[\s\S]*\}/);
  if (!m) return null;
  let plan;
  try { plan = JSON.parse(m[0]); } catch { return null; }
  if (!plan?.changed || !Array.isArray(plan.steps)) return null;
  const steps = plan.steps.filter(s => s && typeof s.title === 'string' && s.title.trim());
  if (steps.length !== plan.steps.length) return null;
  return { note: typeof plan.note === 'string' ? plan.note : '', steps };
}

// Swaps the open steps for the plan's. `open` must be what Claude was shown; the caller checks it is still current.
export function applyReplan(flow, triggerId, open, plan) {
  const openIds = new Set(open.map(s => s.id));
  const byId = new Map(open.map(s => [s.id, s]));
  const at = flow.steps.findIndex(s => openIds.has(s.id));
  const kept = new Set();
  const fresh = plan.steps.map(p => {
    const old = typeof p.id === 'string' && !kept.has(p.id) ? byId.get(p.id) : undefined;
    const step = { title: p.title, body: p.body ?? '', expected: p.expected ?? '' };
    if (old) {
      kept.add(old.id);
      Object.assign(step, { id: old.id });
      if (old.title === step.title && (old.body ?? '') === step.body && (old.expected ?? '') === step.expected) return old;
    }
    return { ...step, revised: plan.note || 'Revised' };
  });
  const rest = flow.steps.filter(s => !openIds.has(s.id));
  rest.splice(at, 0, ...fresh);
  flow.steps = rest;
  normalize(flow);
  const n = flow.steps.findIndex(s => s.id === triggerId) + 1;
  (flow.revisions ??= []).push({ afterStep: n, note: plan.note, dropped: open.filter(s => !kept.has(s.id)).map(s => s.title), at: new Date().toISOString() });
}

export const totalCost = flow => flow.steps.reduce((sum, s) => sum + (s.cost ?? 0), flow.extraCost ?? 0);
