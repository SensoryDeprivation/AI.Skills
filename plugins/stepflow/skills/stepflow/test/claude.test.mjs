import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, delimiter } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runClaude } from '../scripts/claude.mjs';

const fake = fileURLToPath(new URL('./fake-claude.mjs', import.meta.url));
let log;
beforeEach(() => {
  log = join(mkdtempSync(join(tmpdir(), 'stepflow-')), 'log.jsonl');
  process.env.STEPFLOW_CLAUDE = `node ${fake}`;
  process.env.FAKE_LOG = log;
  process.env.FAKE_MODE = 'ok';
});
const lastCall = () => JSON.parse(readFileSync(log, 'utf8').trim().split('\n').at(-1));
const base = { message: 'hi', cwd: tmpdir(), sessionId: '11111111-1111-1111-1111-111111111111' };

test('first turn starts session with context file', async () => {
  const r = await runClaude({ ...base, isFirst: true, contextFile: 'ctx.md', allowed: [] });
  const { args, input } = lastCall();
  assert.ok(args.includes('-p'));
  assert.deepEqual(args.slice(args.indexOf('--output-format'), args.indexOf('--output-format') + 2), ['--output-format', 'stream-json']);
  assert.ok(args.includes('--verbose'));
  assert.deepEqual(args.slice(args.indexOf('--permission-mode'), args.indexOf('--permission-mode') + 2), ['--permission-mode', 'dontAsk']);
  assert.equal(args[args.indexOf('--session-id') + 1], base.sessionId);
  assert.equal(args[args.indexOf('--append-system-prompt-file') + 1], 'ctx.md');
  assert.ok(!args.includes('--resume'));
  assert.ok(!args.includes('--allowedTools'));
  assert.equal(input, 'hi');
  assert.equal(r.text, 'echo: hi');
  assert.equal(r.sessionId, base.sessionId);
  assert.equal(r.error, undefined);
});

test('later turn resumes and passes allowed tools', async () => {
  await runClaude({ ...base, isFirst: false, allowed: ['Bash(curl x)'] });
  const { args } = lastCall();
  assert.equal(args[args.indexOf('--resume') + 1], base.sessionId);
  assert.ok(!args.includes('--session-id'));
  assert.ok(!args.includes('--append-system-prompt-file'));
  assert.equal(args[args.indexOf('--allowedTools') + 1], 'Bash(curl x)');
});

test('tool calls are reported as progress, first line only', async () => {
  const seen = [];
  await runClaude({ ...base, isFirst: false, onProgress: p => seen.push(p) });
  assert.deepEqual(seen, [{ tool: 'Bash', detail: 'ls -la' }]);
});

test('denials map to allow rules', async () => {
  process.env.FAKE_MODE = 'deny';
  const r = await runClaude({ ...base, isFirst: false, allowed: [] });
  assert.deepEqual(r.denials, [{ tool: 'Bash', input: { command: 'curl x' }, rule: 'Bash(curl x)' }]);
});

test('malformed denials are ignored, reply kept', async () => {
  process.env.FAKE_MODE = 'baddenials';
  const r = await runClaude({ ...base, isFirst: false, allowed: [] });
  assert.equal(r.text, 'x');
  assert.deepEqual(r.denials, []);
});

for (const mode of ['bad', 'fail', 'null']) {
  test(`${mode} output resolves with error`, async () => {
    process.env.FAKE_MODE = mode;
    const r = await runClaude({ ...base, isFirst: false, allowed: [] });
    assert.ok(r.error);
  });
}

test('missing binary resolves with error', async () => {
  process.env.STEPFLOW_CLAUDE = 'definitely-not-a-real-binary-xyz';
  const r = await runClaude({ ...base, isFirst: false, allowed: [] });
  assert.ok(r.error);
});

test('timeout kills and resolves with error', async () => {
  process.env.FAKE_DELAY = '3000';
  const r = await runClaude({ ...base, isFirst: false, allowed: [], timeoutMs: 300 });
  delete process.env.FAKE_DELAY;
  assert.match(r.error, /timed out/i);
});

test('timeout kills the whole process tree', async () => {
  const mark = join(mkdtempSync(join(tmpdir(), 'stepflow-')), 'mark');
  process.env.FAKE_MODE = 'grandchild';
  process.env.FAKE_MARK = mark;
  const r = await runClaude({ ...base, isFirst: false, allowed: [], timeoutMs: 500 });
  assert.match(r.error, /timed out/i);
  await new Promise(res => setTimeout(res, 2000));
  assert.equal(existsSync(mark), false, 'grandchild survived the timeout');
});

test('stopAll kills running turns, tool subprocesses too, and waits for them', async () => {
  const { stopAll } = await import('../scripts/claude.mjs');
  const mark = join(mkdtempSync(join(tmpdir(), 'stepflow-')), 'mark');
  process.env.FAKE_MODE = 'grandchild';
  process.env.FAKE_MARK = mark;
  const turn = runClaude({ ...base, isFirst: false, allowed: [] });
  await new Promise(res => setTimeout(res, 500));
  await stopAll();
  assert.match((await turn).error, /stopped/i);
  await new Promise(res => setTimeout(res, 2000));
  assert.equal(existsSync(mark), false, 'grandchild survived stopAll');
});

test('windows: resolves the real binary behind npm\'s claude.cmd shim', async () => {
  const { resolveClaude } = await import('../scripts/claude.mjs');
  const { writeFileSync, mkdirSync } = await import('node:fs');
  const npmLayout = bin => {
    const dir = mkdtempSync(join(tmpdir(), 'stepflow-npm-'));
    const pkg = join(dir, 'node_modules', '@anthropic-ai', 'claude-code');
    mkdirSync(join(pkg, 'bin'), { recursive: true });
    writeFileSync(join(dir, 'claude.cmd'), '@echo off');
    writeFileSync(join(pkg, 'package.json'), JSON.stringify({ bin }));
    writeFileSync(join(pkg, typeof bin === 'string' ? bin : bin.claude), '');
    return { dir, pkg };
  };
  const exe = npmLayout({ claude: 'bin/claude.exe' });
  assert.deepEqual(resolveClaude(exe.dir, 'win32'), [join(exe.pkg, 'bin', 'claude.exe'), []]);
  const js = npmLayout({ claude: 'cli.js' });
  assert.deepEqual(resolveClaude(js.dir, 'win32'), [process.execPath, [join(js.pkg, 'cli.js')]]);
  const native = mkdtempSync(join(tmpdir(), 'stepflow-native-'));
  writeFileSync(join(native, 'claude.exe'), '');
  assert.deepEqual(resolveClaude([native, exe.dir].join(delimiter), 'win32'), [join(native, 'claude.exe'), []]);
  assert.deepEqual(resolveClaude(exe.dir, 'linux'), ['claude', []]);
});

test('windows: a cli.js-backed npm install actually runs', { skip: process.platform !== 'win32' }, async () => {
  const { writeFileSync, mkdirSync, copyFileSync } = await import('node:fs');
  const dir = mkdtempSync(join(tmpdir(), 'stepflow-npm-'));
  const pkg = join(dir, 'node_modules', '@anthropic-ai', 'claude-code');
  mkdirSync(pkg, { recursive: true });
  writeFileSync(join(dir, 'claude.cmd'), '@echo off');
  writeFileSync(join(pkg, 'package.json'), JSON.stringify({ bin: { claude: 'cli.mjs' } }));
  copyFileSync(fake, join(pkg, 'cli.mjs'));
  delete process.env.STEPFLOW_CLAUDE;
  const path = process.env.PATH;
  process.env.PATH = dir;
  try {
    const r = await runClaude({ ...base, isFirst: true, contextFile: 'ctx.md' });
    assert.equal(r.error, undefined);
    assert.equal(r.text, 'echo: hi');
  } finally { process.env.PATH = path; }
});
