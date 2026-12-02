'use strict';
/*
 * herdr.js — mirror agent runs into herdr (the TUI with panes and plugins).
 *
 * Instead of an invisible detached spawn, each turn runs inside a pane of the
 * "telegram" herdr workspace (TGA_HERDR_WS overrides the label), so it shows
 * up in the herdr TUI — and in any client attached to it — while it works.
 * hc.js does the same on herdr-core; panerun.js holds the protocol they share.
 *
 * The pane is a VIEWER, not the result pipe: run.sh tees stdout to a capture
 * file the bot tails and feeds to the same backend parser; stderr and the exit
 * code land in sibling files. Cancel = ctrl+c into the pane; force = pane close.
 * Any launch failure falls back to the normal spawn in bot.js.
 *
 * env vars: TGA_HERDR=1 · TGA_HERDR_WS=<workspace label or id> ·
 *           TGA_HERDR_BIN=<herdr executable> (default "herdr" on PATH)
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');
const { shq, paneCwd, paneName, buildRunScript, runDir, makeChild } = require('./panerun.js');

function env(name, def) {
  const v = process.env[`TGA_${name}`];
  if (v !== undefined && v !== '') return v;
  const legacy = process.env[`CLAUDE_TG_${name}`];
  if (legacy !== undefined && legacy !== '') return legacy;
  return def;
}

const enabled = () => /^(1|true|yes|on)$/i.test(env('HERDR', ''));
const BIN = () => env('HERDR_BIN', 'herdr');
const WS_NAME = () => env('HERDR_WS', 'telegram');

function cli(args, timeout = 15000) {
  return new Promise((resolve, reject) => {
    execFile(BIN(), args, { timeout, maxBuffer: 4 << 20 }, (err, stdout, stderr) => {
      if (err) return reject(new Error((String(stderr || '').trim() || err.message)));
      resolve(stdout);
    });
  });
}

const cliJson = async (args) => JSON.parse(await cli(args));

/** Workspace id for TGA_HERDR_WS, creating the workspace on first use. */
let wsPromise = null;
function workspaceId() {
  if (!wsPromise) {
    wsPromise = (async () => {
      const want = WS_NAME();
      const list = await cliJson(['workspace', 'list']);
      const hit = ((list.result || {}).workspaces || [])
        .find((w) => w.label === want || w.workspace_id === want);
      if (hit) return hit.workspace_id;
      const made = await cliJson(['workspace', 'create', '--cwd', os.homedir(), '--label', want, '--no-focus']);
      return made.result.workspace.workspace_id;
    })().catch((e) => { wsPromise = null; throw e; });
  }
  return wsPromise;
}

/**
 * Launch {bin,args} inside a new herdr tab in `cwd`. `env` is the FULL env map
 * the process must see (same map spawn() would get) — it reaches the pane via
 * `tab create --env`, so nothing secret is written into the run directory.
 * `prompt` is used only when `stdinPrompt` is set (fed via a file redirect).
 *
 * Resolves to the child_process-shaped EventEmitter panerun.makeChild builds.
 */
async function launch({ bin, args, cwd, env: fullEnv, prompt, stdinPrompt, label }) {
  const ws = await workspaceId();
  const h = runDir('tga-herdr-', {
    cwd, bin, args,
    tabId: null,
    paneId: null,
    label: String(label || 'tg').replace(/[^\w:.-]+/g, '_').slice(0, 48),
  });
  h.killPane = (signal) => killChild(h, signal);
  if (!stdinPrompt) h.files.stdin = '/dev/null';
  else fs.writeFileSync(h.files.stdin, prompt == null ? '' : String(prompt));
  fs.writeFileSync(path.join(h.dir, 'run.sh'), buildRunScript(h), { mode: 0o700 });

  const envArgs = [];
  for (const [k, v] of Object.entries(fullEnv || {})) {
    if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(k)) envArgs.push('--env', `${k}=${v}`);
  }
  const t = await cliJson(['tab', 'create', '--workspace', ws, '--cwd', paneCwd(cwd),
    '--label', h.label, '--no-focus', ...envArgs]);
  h.tabId = t.result.tab.tab_id;
  h.paneId = t.result.root_pane.pane_id;
  try {
    await cli(['pane', 'run', h.paneId, `bash ${shq(path.join(h.dir, 'run.sh'))}`]);
  } catch (e) {
    cli(['tab', 'close', h.tabId]).catch(() => {});
    fs.rm(h.dir, { recursive: true, force: true }, () => {});
    throw e;
  }
  return makeChild(h);
}

/**
 * SIGTERM -> ctrl+c into the pane (the agent and run.sh share a process group,
 * so bash still writes `code` and the turn ends through the normal path).
 * SIGKILL / a second call -> pane close. No-op once the run finished, so the
 * post-exit cleanup in runJob leaves the transcript tab alone.
 */
function killChild(h, signal) {
  if (!h || h.done || !h.paneId) return;
  if (signal !== 'SIGKILL' && !h.interrupted) {
    h.interrupted = true;
    cli(['pane', 'send-keys', h.paneId, 'ctrl+c'], 8000).catch(() => {});
    return;
  }
  cli(['pane', 'close', h.paneId], 8000).catch(() => {});
}

function kill(child, signal) {
  const h = child && child._pane;
  if (!h) return;
  killChild(h, signal);
}

/**
 * Live runtime state, read-only: agents (with their pane/tab/workspace ids),
 * and the label lists those ids point into. Used by /panes, which must work
 * with the mirror off — it only reads, it never launches anything.
 */
async function snapshot() {
  return (await cliJson(['api', 'snapshot'])).result.snapshot || null;
}

module.exports = { enabled, launch, kill, paneCwd, snapshot, paneName };
