#!/usr/bin/env node
'use strict';
/* Unit tests for the mirror layer: which backend is picked, how hc's runtime
 * state becomes a panes snapshot, and the run script's quoting.
 * No network, no CLIs needed. Run: node test-mirror.js */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { paneName, buildRunScript, shq } = require('./panerun.js');
const { toSnapshot } = require('./hc.js');

let n = 0;
function test(name, fn) {
  n++;
  try { fn(); console.log(`ok ${n} - ${name}`); } catch (e) { console.log(`not ok ${n} - ${name}\n  ${e.message}`); process.exitCode = 1; }
}

/** pick() reads the environment at call time, so each case sets it fresh. */
function pickWith(env) {
  const saved = { ...process.env };
  for (const k of ['TGA_MIRROR', 'TGA_HERDR', 'TGA_HC']) delete process.env[k];
  Object.assign(process.env, env);
  try {
    delete require.cache[require.resolve('./mirror.js')];
    return require('./mirror.js').pick();
  } finally {
    for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
    Object.assign(process.env, saved);
    delete require.cache[require.resolve('./mirror.js')];
  }
}

test('TGA_MIRROR picks the backend by name', () => {
  assert.strictEqual(pickWith({ TGA_MIRROR: 'hc' }).constructor.name.length > 0, true);
  assert.strictEqual(pickWith({ TGA_MIRROR: 'herdr-core' }), pickWith({ TGA_MIRROR: 'hc' }));
  assert.strictEqual(pickWith({ TGA_MIRROR: 'herdr' }), pickWith({ TGA_MIRROR: 'herdr' }));
  assert.strictEqual(pickWith({ TGA_MIRROR: 'herdr' }) === pickWith({ TGA_MIRROR: 'hc' }), false);
});
test('TGA_MIRROR=off is no mirror, whatever the legacy switches say', () => {
  assert.strictEqual(pickWith({ TGA_MIRROR: 'off', TGA_HERDR: '1', TGA_HC: '1' }), null);
  assert.strictEqual(pickWith({ TGA_MIRROR: '0', TGA_HC: '1' }), null);
});
test('unset keeps the old switches, herdr first', () => {
  assert.strictEqual(pickWith({}), null);
  assert.strictEqual(pickWith({ TGA_HERDR: '1' }) === pickWith({ TGA_MIRROR: 'herdr' }), true);
  assert.strictEqual(pickWith({ TGA_HC: '1' }) === pickWith({ TGA_MIRROR: 'hc' }), true);
  assert.strictEqual(pickWith({ TGA_HERDR: '1', TGA_HC: '1' }) === pickWith({ TGA_MIRROR: 'herdr' }), true);
});

test('a terminal name fits what hc accepts', () => {
  const name = paneName('tg:pi:-1002345678901_x');
  assert.ok(/^[a-z0-9_-]{1,32}$/.test(name), name);
  assert.strictEqual(paneName(''), 'tg');
  assert.strictEqual(paneName('MiXeD Case!'), 'mixed-case');
  assert.strictEqual(paneName('x'.repeat(80)).length, 32);
});

test('the run script quotes every path it writes', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tga run'"));
  const h = {
    bin: '/usr/bin/pi', args: ['-p', "it's"], cwd: dir,
    files: { pid: `${dir}/pid`, out: `${dir}/out`, err: `${dir}/err`, code: `${dir}/code`, stdin: `${dir}/prompt.txt` },
  };
  const script = buildRunScript(h);
  assert.ok(script.includes(`echo $$ > ${shq(h.files.pid)}`), 'paths survive a quote in the directory name');
  assert.ok(script.includes(`'it'\\''s'`), 'a quote in an argument is escaped, not passed through');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('hc live terminals become a panes snapshot', () => {
  const snap = toSnapshot({
    terminals: [
      { address: 't6', state: 'live', name: null, title: 'π - a', cwd: '/home/x/dev/app',
        status: { app: 'pi', state: 'working' }, labels: {} },
      { address: 'pc/t7', state: 'live', agent: 'pwsh', cwd: 'C:\\Users\\h', labels: { 'ovis.workspace': '~' } },
      { address: 't8', state: 'finished', cwd: '/home/x' },
      { address: 't9', state: 'live', cwd: '/home/x', status: { app: 'pi', state: 'error' } },
    ],
  });
  assert.strictEqual(snap.agents.length, 3, 'finished terminals are transcripts, not running agents');
  assert.deepStrictEqual(snap.agents.map((a) => a.agent_status), ['working', 'unknown', 'blocked']);
  assert.deepStrictEqual(snap.agents.map((a) => a.workspace_id), ['app', 'pc: ~', 'x']);
  assert.strictEqual(snap.agents[0].agent, 'pi');
  assert.strictEqual(snap.agents[1].agent, 'pwsh');
  assert.ok(snap.tabs.some((t) => t.label === 'π - a'));
});

test('an empty or missing list is an empty snapshot, not a crash', () => {
  assert.deepStrictEqual(toSnapshot({ terminals: [] }), { workspaces: [], tabs: [], agents: [] });
  assert.deepStrictEqual(toSnapshot(null), { workspaces: [], tabs: [], agents: [] });
});

console.log(`\n${n} tests${process.exitCode ? ' — FAILED' : ', all passed'}`);
