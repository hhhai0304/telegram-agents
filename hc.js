'use strict';
/*
 * hc.js — mirror agent runs into herdr-core (`hc`) instead of herdr.
 *
 * herdr-core has terminals and machines, not workspaces and tabs: a run gets one
 * terminal, named after the chat, kept after it exits so the transcript stays
 * readable. The pane is a VIEWER, not the result pipe — run.sh (panerun.js) tees
 * stdout to a capture file the bot tails, exactly as on herdr. Cancel = ctrl+c
 * into the terminal; force = `hc kill`.
 *
 * env vars: TGA_MIRROR=hc · TGA_HC_BIN=<hc executable> (default "hc" on PATH)
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile, spawn } = require('child_process');
const { paneCwd, paneName, buildRunScript, runDir, makeChild } = require('./panerun.js');

const enabled = () => /^(1|true|yes|on)$/i.test(process.env.TGA_HC || '');
const BIN = () => process.env.TGA_HC_BIN || 'hc';

function cli(args, timeout = 20000) {
  return new Promise((resolve, reject) => {
    execFile(BIN(), args, { timeout, maxBuffer: 8 << 20 }, (err, stdout, stderr) => {
      if (err) return reject(new Error((String(stderr || '').trim() || err.message)));
      resolve(stdout);
    });
  });
}

const cliJson = async (args) => JSON.parse(await cli(args));

/**
 * One JSON-RPC call over `hc connect` (newline-delimited, one message each way).
 * The CLI has no flag for a terminal's environment, the API does, so a launched
 * turn keeps its env in the request instead of writing it into the run directory.
 */
function rpc(method, params, timeout = 20000) {
  return new Promise((resolve, reject) => {
    const child = spawn(BIN(), ['connect'], { stdio: ['pipe', 'pipe', 'pipe'] });
    let buf = '', done = false;
    const finish = (fn, value) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try { child.stdin.end(); } catch (_) {}
      child.kill();
      fn(value);
    };
    const timer = setTimeout(() => finish(reject, new Error(`hc ${method} timed out`)), timeout);
    child.on('error', (e) => finish(reject, e));
    child.stdout.on('data', (d) => {
      buf += d;
      const nl = buf.indexOf('\n');
      if (nl < 0) return;
      let msg;
      try { msg = JSON.parse(buf.slice(0, nl)); } catch (e) { return finish(reject, new Error(`hc connect: ${e.message}`)); }
      if (msg.error) return finish(reject, new Error(msg.error.message || JSON.stringify(msg.error)));
      finish(resolve, msg.result);
    });
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) + '\n');
  });
}

/**
 * Launch {bin,args} in a new hc terminal. `env` is the FULL env map the process
 * must see; it travels as `--env` pairs (argv, no shell), so no secret lands in
 * the run directory. Resolves to panerun.makeChild's EventEmitter.
 */
async function launch({ bin, args, cwd, env: fullEnv, prompt, stdinPrompt, label }) {
  const h = runDir('tga-hc-', {
    cwd, bin, args,
    name: paneName(label),
    addr: null,
  });
  h.killPane = (signal) => killChild(h, signal);
  if (!stdinPrompt) h.files.stdin = '/dev/null';
  else fs.writeFileSync(h.files.stdin, prompt == null ? '' : String(prompt));
  fs.writeFileSync(path.join(h.dir, 'run.sh'), buildRunScript(h), { mode: 0o700 });

  const envMap = {};
  for (const [k, v] of Object.entries(fullEnv || {})) {
    if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(k)) envMap[k] = String(v);
  }
  const script = path.join(h.dir, 'run.sh');
  try {
    const res = await rpc('terminal.run', {
      argv: ['bash', script],
      name: h.name,
      cwd: paneCwd(cwd),
      env: envMap,
      labels: { tga: '1' },
      no_parent: true,
      no_notify: true,
    });
    h.addr = (res && res.address) || null;
    if (!h.addr) throw new Error('terminal.run returned no address');
  } catch (e) {
    fs.rm(h.dir, { recursive: true, force: true }, () => {});
    throw e;
  }
  return makeChild(h);
}

/**
 * SIGTERM -> ctrl+c into the terminal (the agent and run.sh share a process
 * group, so bash still writes `code`). SIGKILL / a second call -> `hc kill`.
 * No-op once the run finished, so the transcript terminal is left alone.
 */
function killChild(h, signal) {
  if (!h || h.done || !h.addr) return;
  if (signal !== 'SIGKILL' && !h.interrupted) {
    h.interrupted = true;
    cli(['keys', h.addr, 'ctrl+c'], 8000).catch(() => {});
    return;
  }
  cli(['kill', h.addr], 8000).catch(() => {});
}

function kill(child, signal) {
  const h = child && child._pane;
  if (h) killChild(h, signal);
}

/* herdr statuses are working|blocked|idle|unknown; hc says idle, working, done,
 * blocked or error. `error` needs attention, so it sorts with blocked. */
const STATUS = { working: 'working', blocked: 'blocked', error: 'blocked', done: 'idle', idle: 'idle' };

/** `hc ls --json` carries the status as a word, `terminal.get` as a 7501 record. */
function statusOf(t) {
  const s = t && t.status;
  if (typeof s === 'string') return { state: s, app: t.agent };
  if (s && typeof s === 'object') return { state: s.state, app: s.app || t.agent };
  return { state: '', app: t && t.agent };
}

/** Last path component, for a workspace label when a terminal has no labels. */
function dirLabel(cwd) {
  const parts = String(cwd || '').split(/[\\/]+/).filter(Boolean);
  return parts.length ? parts[parts.length - 1] : '';
}

/**
 * `hc ls --json` (plus whatever `terminal.get` added) shaped like herdr's
 * snapshot, which is what panes.js renders: workspaces/tabs/agents joined by id.
 * Live terminals only — a finished one is a transcript, not something running.
 * Kept pure so it is testable.
 */
function toSnapshot(list) {
  const workspaces = new Map(), tabs = new Map(), agents = [];
  for (const t of (list && list.terminals) || []) {
    if (t.state !== 'live') continue;
    const machine = t.address && t.address.includes('/') ? t.address.split('/')[0] : '';
    const dir = (t.labels && (t.labels['ovis.workspace'] || t.labels.workspace)) || dirLabel(t.cwd) || 'hc';
    const ws = machine ? `${machine}: ${dir}` : dir;
    workspaces.set(ws, { workspace_id: ws, label: ws });
    const tab = t.name || t.address || ws;
    tabs.set(tab, { tab_id: tab, label: t.title || tab });
    const st = statusOf(t);
    agents.push({
      agent: st.app || (t.foreground && t.foreground.name) || 'agent',
      agent_status: STATUS[st.state || ''] || 'unknown',
      workspace_id: ws,
      tab_id: tab,
      focused: false,
    });
  }
  return { workspaces: [...workspaces.values()], tabs: [...tabs.values()], agents };
}

/**
 * Live runtime state, read-only: what /panes shows. `ls` names the terminals and
 * says which are live; `terminal.get` adds the title (what the terminal calls
 * itself) and the agent's own status record, which is the useful part on a phone.
 */
async function snapshot() {
  const list = await cliJson(['ls', '--json']);
  const live = ((list && list.terminals) || []).filter((t) => t.state === 'live');
  const details = await Promise.all(live.map((t) => rpc('terminal.get', { terminal: t.address }, 8000)
    .catch(() => null)));
  return toSnapshot({ terminals: live.map((t, i) => ({ ...t, ...(details[i] || {}) })) });
}

module.exports = { enabled, launch, kill, snapshot, toSnapshot, paneName, rpc };
