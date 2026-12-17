import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  normalize, loadFlow, createStore, contextPrompt, statusLine, renderRunbook, learningInput, hasLearnings,
  replaceable, deviated, parseReplan, applyReplan, totalCost,
} from '../scripts/flow.mjs';

const sample = () => ({
  title: 'Install X',
  goal: 'Get X running',
  context: 'Windows 11',
  steps: [
    { title: 'Install module', body: '```pwsh\nInstall-Module X\n```' },
    { title: 'Configure', body: 'Edit config' },
    { title: 'Verify', body: 'Run x --version' },
  ],
});

function tempFlow(flow = sample()) {
  const path = join(mkdtempSync(join(tmpdir(), 'stepflow-')), 'flow.json');
  writeFileSync(path, JSON.stringify(flow));
  return path;
}

test('normalize fills missing fields and is idempotent', () => {
  const flow = sample();
  assert.equal(normalize(flow), true);
  assert.deepEqual(flow.steps.map(s => s.id), ['s1', 's2', 's3']);
  for (const s of flow.steps) {
    assert.equal(s.status, 'pending');
    assert.equal(s.lesson, '');
    assert.deepEqual(s.allowed, []);
    assert.deepEqual(s.messages, []);
  }
  assert.ok(flow.cwd);
  assert.equal(normalize(flow), false);
});

test('normalize drops the token and port flows had before the hub', () => {
  const flow = { ...sample(), token: 'abc', port: 1234 };
  assert.equal(normalize(flow), true);
  assert.equal('token' in flow || 'port' in flow, false);
});

test('normalize keeps existing values', () => {
  const flow = sample();
  flow.steps[0].status = 'done';
  flow.steps[0].id = 'custom';
  flow.cwd = 'C:\\work';
  normalize(flow);
  assert.equal(flow.steps[0].status, 'done');
  assert.equal(flow.steps[0].id, 'custom');
  assert.equal(flow.cwd, 'C:\\work');
});

test('loadFlow saves normalized flow to disk', () => {
  const path = tempFlow();
  const flow = loadFlow(path);
  const onDisk = JSON.parse(readFileSync(path, 'utf8'));
  assert.deepEqual(onDisk.steps.map(s => s.id), flow.steps.map(s => s.id));
});

test('concurrent store updates both apply', async () => {
  const path = tempFlow();
  const store = createStore(path);
  await Promise.all([
    store.update(f => { f.steps[0].messages.push({ role: 'user', text: 'a' }); }),
    store.update(f => { f.steps[0].messages.push({ role: 'user', text: 'b' }); }),
  ]);
  assert.equal(JSON.parse(readFileSync(path, 'utf8')).steps[0].messages.length, 2);
});

test('contextPrompt includes other steps statuses and lessons', () => {
  const flow = sample();
  normalize(flow);
  flow.steps[0].status = 'done';
  flow.steps[0].lesson = 'Needed -Scope CurrentUser';
  const p = contextPrompt(flow, 's2');
  assert.match(p, /Get X running/);
  assert.match(p, /1\. \[done\] Install module/);
  assert.match(p, /Needed -Scope CurrentUser/);
  assert.match(p, /step 2: Configure/);
  assert.match(p, /Edit config/);
});

test('statusLine summarizes statuses', () => {
  const flow = sample();
  normalize(flow);
  flow.steps[0].status = 'done';
  flow.steps[1].status = 'blocked';
  assert.equal(statusLine(flow), 'Statuses now: 1 done, 2 blocked, 3 pending');
});

test('renderRunbook lists steps needing attention', () => {
  const flow = sample();
  normalize(flow);
  flow.steps[0].status = 'done';
  flow.steps[0].lesson = 'Needed -Scope CurrentUser';
  flow.steps[2].status = 'skipped';
  const md = renderRunbook(flow);
  assert.match(md, /^# Install X/);
  assert.match(md, /## 1\. Install module — done/);
  assert.match(md, /> Lesson: Needed -Scope CurrentUser/);
  const attention = md.slice(md.indexOf('Needed attention'));
  assert.match(attention, /Install module/);
  assert.doesNotMatch(attention, /Configure/);
});

test('normalize skips ids already used by hand-written steps', () => {
  const flow = { steps: [{ title: 'A' }, { id: 's1', title: 'B' }] };
  normalize(flow);
  const ids = flow.steps.map(s => s.id);
  assert.equal(new Set(ids).size, 2);
  assert.equal(flow.steps[1].id, 's1');
});

test('normalize rejects duplicate or unsafe hand-written ids', () => {
  assert.throws(() => normalize({ steps: [{ id: 'a', title: 'A' }, { id: 'a', title: 'B' }] }), /duplicate/i);
  assert.throws(() => normalize({ steps: [{ id: 'a"><img src=x>', title: 'A' }] }), /invalid step id/i);
  assert.throws(() => normalize({ steps: [{ id: '../x', title: 'A' }] }), /invalid step id/i);
});

test('normalize resets unknown status to pending', () => {
  const flow = { steps: [{ title: 'A', status: '"><script>' }] };
  assert.equal(normalize(flow), true);
  assert.equal(flow.steps[0].status, 'pending');
});

test('loadFlow accepts a UTF-8 BOM', () => {
  const path = join(mkdtempSync(join(tmpdir(), 'stepflow-')), 'flow.json');
  writeFileSync(path, '﻿' + JSON.stringify(sample()));
  assert.equal(loadFlow(path).steps.length, 3);
});

test('expected result goes into context prompt and runbook', () => {
  const flow = sample();
  flow.steps[1].expected = 'Demo toggle shows **On**';
  normalize(flow);
  assert.match(contextPrompt(flow, 's2'), /Expected result:\n\nDemo toggle shows \*\*On\*\*/);
  assert.match(renderRunbook(flow), /## 2\. Configure — pending\n\nEdit config\n\n\*\*Expected:\*\* Demo toggle shows \*\*On\*\*/);
});

test('learningInput includes statuses, lessons, threads and denials; hasLearnings', () => {
  const flow = sample();
  normalize(flow);
  flow.steps.forEach(s => (s.status = 'done'));
  assert.equal(hasLearnings(flow), false);
  flow.steps[1].status = 'blocked';
  flow.steps[1].lesson = 'Config is in %APPDATA%';
  flow.steps[1].messages.push({ role: 'user', text: 'where is the config?' }, { role: 'assistant', text: 'Look in AppData', denials: [{ rule: 'Bash(dir)' }] });
  assert.equal(hasLearnings(flow), true);
  const input = learningInput(flow);
  assert.match(input, /## Step 2: Configure — blocked/);
  assert.match(input, /Lesson: Config is in %APPDATA%/);
  assert.match(input, /User: where is the config\?/);
  assert.match(input, /Claude: Look in AppData \(blocked: Bash\(dir\)\)/);
  assert.match(renderRunbook(flow, '### What worked\n- Step 1'), /## What we learned\n\n### What worked\n- Step 1\n$/);
});

const started = () => {
  const flow = sample();
  normalize(flow);
  flow.steps[0].status = 'done';
  return flow;
};

test('only untouched pending steps after the trigger can be rewritten', () => {
  const flow = started();
  flow.steps[1].messages.push({ role: 'user', text: 'hm' });
  assert.deepEqual(replaceable(flow, 's1').map(s => s.id), ['s3']);
  assert.equal(deviated(flow.steps[0]), false);
  flow.steps[0].lesson = 'x';
  assert.equal(deviated(flow.steps[0]), true);
});

test('parseReplan accepts a change list and rejects anything else', () => {
  assert.equal(parseReplan('{"changed": false}'), null);
  assert.equal(parseReplan('no json here'), null);
  assert.equal(parseReplan('{"changed": true, "steps": [{"body": "no title"}]}'), null);
  const plan = parseReplan('Sure:\n{"changed": true, "note": "n", "steps": [{"title": "A"}]}');
  assert.deepEqual(plan, { note: 'n', steps: [{ title: 'A' }] });
});

test('applyReplan keeps, edits, adds and drops open steps', () => {
  const flow = started();
  const open = replaceable(flow, 's1');
  const unchanged = flow.steps[2];
  applyReplan(flow, 's1', open, { note: 'Config not needed', steps: [
    { id: 's3', title: 'Verify', body: 'Run x --version' },
    { title: 'Restart', body: 'restart x' },
  ] });
  assert.deepEqual(flow.steps.map(s => s.title), ['Install module', 'Verify', 'Restart']);
  assert.equal(flow.steps[1], unchanged); // same content: same object, not marked revised
  assert.equal(flow.steps[1].revised, undefined);
  assert.equal(flow.steps[2].revised, 'Config not needed');
  assert.equal(flow.steps[2].status, 'pending');
  assert.ok(/^s\d+$/.test(flow.steps[2].id) && !['s1', 's3'].includes(flow.steps[2].id));
  assert.deepEqual(flow.revisions[0].dropped, ['Configure']);
  assert.match(renderRunbook(flow), /## Steps revised during the run\n\n- After step 1: Config not needed \(dropped: Configure\)/);
});

test('total cost adds steps and extra turns', () => {
  const flow = started();
  flow.steps[0].cost = 0.5;
  flow.extraCost = 0.25;
  assert.equal(totalCost(flow), 0.75);
  assert.match(renderRunbook(flow), /Claude cost \(API-equivalent estimate\): \$0\.75/);
});
