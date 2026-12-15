#!/usr/bin/env node
'use strict';
/*
 * telegram-agents — one Telegram bot, several coding-agent CLIs.
 * https://github.com/hhhai0304/telegram-agents
 *
 *   message  ->  <agent CLI in headless mode>  ->  text + progress back to Telegram
 *
 * Backends live in backends/ (Claude Code, OpenCode, Kiro CLI, Pi,
 * Antigravity).
 * /agent switches between them per chat; every agent keeps its own session,
 * model and effort, so switching back resumes where you left off.
 *
 * Permissions: only Claude Code has a hookable tool gate. There, with the
 * default TGA_GUARD_MODE=bymode, a PreToolUse hook (approve-hook.js) asks for
 * approval through Telegram buttons, following the risk.js classification. Set
 * TGA_GUARD_MODE=none to run off the leash. The other agents have no such hook
 * and always run in their own "auto-approve" mode — see backends/*.js.
 *
 * No npm dependencies. Node >= 18.
 */

const fs = require('fs');
const { execFile } = require('child_process');
const os = require('os');
const dns = require('dns');
const https = require('https');
const http = require('http');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const risk = require('./risk.js');
const backends = require('./backends');
const mirror = require('./mirror.js');
const panes = require('./panes.js');
const { renderMarkdown, chunkHtml } = require('./format.js');
const makeForum = require('./forum.js');
const makeMedia = require('./media.js');
const { keyOf, route, chatIdOf, threadOf, isTopic } = makeForum;

// This box has DNS-visible IPv6 for api.telegram.org but no working IPv6 route:
// undici's Happy Eyeballs kept dying on the v6 address instead of falling back
// to IPv4 (observed 2026-09-14 — getUpdates failing for ~30min while curl -4
// was fine). Preferring IPv4 in resolution order fixes it; a healthy v6 network
// still works because v4 failure falls back the other way.
try { dns.setDefaultResultOrder('ipv4first'); } catch (_) {}
// ...but ordering alone was not enough (still ETIMEDOUT 2026-09-14): with Happy
// Eyeballs on, undici races the dead v6 address. Off = first answer wins, which
// under ipv4first is the v4 one.
try { require('net').setDefaultAutoSelectFamily(false); } catch (_) {}

// ---------------------------------------------------------------- config ---

const HOME = os.homedir();
const APP_DIR = __dirname;
const HOOK_FILE = path.join(APP_DIR, 'approve-hook.js');

function loadEnvFile(file) {
  if (!fs.existsSync(file)) return;
  for (const raw of fs.readFileSync(file, 'utf8').split('\n')) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq < 0) continue;
    const key = line.slice(0, eq).trim();
    let val = line.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) ||
        (val.startsWith("'") && val.endsWith("'"))) val = val.slice(1, -1);
    if (process.env[key] === undefined) process.env[key] = val;
  }
}

loadEnvFile(path.join(APP_DIR, 'config.env'));
loadEnvFile(path.join(HOME, '.config', 'telegram_secrets'));

// ./strings reads TGA_LANG at require time, so it must load after config.env.
const S = require('./strings');

// After config.env, which is where TGA_MIRROR lives: the service environment does
// not carry it. Picked once — a switch that changed mid-conversation would move
// running turns between terminals.
const MIRROR = mirror.pick();
const MIRROR_NAME = MIRROR ? 'hc' : 'off';

/** Optional: path to a money-lookup checkout enabling /tien and /them. */
function runMoney(dir, script, args) {
  return new Promise((resolve) => {
    execFile('python3', [path.join(dir, script), ...args],
      { timeout: 30000, maxBuffer: 1 << 20 },
      (err, stdout, stderr) => {
        const out = (stdout || '').trim();
        if (out) return resolve(out);
        resolve(`Lỗi: ${((stderr || '') || err?.message || '').trim().slice(0, 300)}`);
      });
  });
}

/** Runs <dir>/venv/bin/python commute.py; Waze calls can take a minute. */
function runCommute(dir, direction) {
  return new Promise((resolve) => {
    execFile(path.join(dir, 'venv', 'bin', 'python'), [path.join(dir, 'commute.py'), direction, '--send'],
      { timeout: 180000, maxBuffer: 1 << 20 },
      (err, stdout, stderr) => {
        const errText = ((stderr || '') || '').trim();
        if (err || /error|traceback/i.test(errText)) {
          return resolve(`Lỗi: ${errText.slice(-300) || err?.message || 'unknown'}`);
        }
        resolve((stdout || '').trim());
      });
  });
}

const escHtml = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/** TGA_<name>, falling back to the claude-telegram era CLAUDE_TG_<name>. */
function env(name, def) {
  const v = process.env[`TGA_${name}`];
  if (v !== undefined && v !== '') return v;
  const legacy = process.env[`CLAUDE_TG_${name}`];
  if (legacy !== undefined && legacy !== '') return legacy;
  return def;
}

const TOKEN = process.env.TG_BOT_TOKEN;
// Unset for everyone but the author -- /tien and /them stay hidden without it.
const MONEY_DIR = env('MONEY_DIR', '');
// Same idea for /di and /ve: path to the commute checkout. The script delivers
// the full report (text + camera photos) to TG_CHAT_ID itself; the bot only
// relays its stdout, which stays empty on success.
const COMMUTE_DIR = env('COMMUTE_DIR', '');
const ALLOWED = new Set(
  (env('ALLOWED_CHAT_IDS', '') || process.env.TG_CHAT_ID || '')
    .split(',').map((s) => s.trim()).filter(Boolean)
);
/*
 * A second, optional boundary: WHO may speak, on top of WHERE.
 *
 * In a private chat the two are the same thing (chat.id === from.id), so this
 * is only interesting in a group: the group id is one allowed chat, but you may
 * still want the bot to obey exactly one person in it.
 *
 * Empty (the default) = off, and the chat allowlist is the only gate — which is
 * how this bot always behaved.
 */
const ALLOWED_USERS = new Set(
  env('ALLOWED_USER_IDS', '').split(',').map((s) => s.trim()).filter(Boolean)
);

/**
 * Who sent this update, for the ALLOWED_USERS check.
 *
 * Returns null when the sender is not a user at all: an anonymous group admin
 * posts as `GroupAnonymousBot`, an automatically forwarded channel post as the
 * channel. Both carry `sender_chat`, and neither is a person we can name — so
 * they are refused whenever the filter is on, rather than being let through on
 * a missing field.
 */
function senderId(obj) {
  if (!obj || obj.sender_chat) return null;
  return obj.from && obj.from.id !== undefined ? String(obj.from.id) : null;
}

/** True when this sender may drive the bot. Always true if the filter is off. */
function userAllowed(obj) {
  if (ALLOWED_USERS.size === 0) return true;
  const id = senderId(obj);
  return id !== null && ALLOWED_USERS.has(id);
}

if (!TOKEN) fatal('TG_BOT_TOKEN is missing — copy config.env.example to config.env and fill it in.');
if (ALLOWED.size === 0) fatal('TGA_ALLOWED_CHAT_IDS is missing — put your chat id in config.env.');

// Override for tests or a Bot API proxy; normal use never sets it.
const API = `${env('TELEGRAM_API', 'https://api.telegram.org')}/bot${TOKEN}`;
// Where state.json and the generated claude-settings.json live. Default: next to bot.js.
const DATA_DIR = env('DATA_DIR', APP_DIR);
const STATE_FILE = path.join(DATA_DIR, 'state.json');
const SETTINGS_FILE = path.join(DATA_DIR, 'claude-settings.json');
const DEFAULT_CWD = env('DEFAULT_CWD', HOME);
const DEFAULT_MODE = env('MODE', 'smart');
// batch = buffer everything the agent says, send once when done (default — fewer buzzes)
// live  = send each chunk as it arrives
const DEFAULT_STREAM = env('STREAM', 'batch');
const TASK_TIMEOUT_MS = Number(env('TIMEOUT_SEC', 1800)) * 1000;
const APPROVE_TIMEOUT_SEC = Number(env('APPROVE_TIMEOUT_SEC', 300));
const APPROVE_PORT = Number(env('APPROVE_PORT', 18792));
const AUTO_ALLOW = env('AUTO_ALLOW', 'Read,Glob,Grep,TodoWrite');
// 'bymode' = default: ask -> prompt for everything, smart/auto -> risk.js decides.
// 'none'   = off the leash: the hook allows everything, in every mode. No buttons.
const GUARD_MODE = env('GUARD_MODE', 'bymode');
// Leave empty in config.env -> regenerated on every boot (recommended).
const APPROVE_TOKEN = env('APPROVE_TOKEN', '') || crypto.randomBytes(24).toString('hex');
const MAX_MSG = 3800;
// How many agent processes may run at the same time. One conversation still
// runs strictly in order; this only lets DIFFERENT topics overlap. Each running
// agent is a full CLI process, so keep it in line with the machine's RAM.
const MAX_CONCURRENT = Math.max(1, Number(env('MAX_CONCURRENT', 2)));
// How long to keep waiting for stdio after the agent itself has exited. Only
// matters when something it spawned still holds the pipes open.
const PIPE_GRACE_MS = 2000;

const MODES = ['smart', 'ask', 'auto'];
const STREAMS = ['batch', 'live'];

// --- agents ---
// TGA_AGENTS limits which backends show up in /agent (comma list of ids).
const AGENT_IDS = (env('AGENTS', '') || backends.ALL.map((b) => b.id).join(','))
  .split(',').map((s) => s.trim()).filter((id) => backends.byId[id]);
if (!AGENT_IDS.length) fatal('TGA_AGENTS names no known agent. Known: ' + backends.ALL.map((b) => b.id).join(', '));
const DEFAULT_AGENT = AGENT_IDS.includes(env('AGENT', 'claude')) ? env('AGENT', 'claude') : AGENT_IDS[0];
// Models to label as free on top of the `:free` suffix: exact ids or prefixes.
const FREE_MODELS = env('FREE_MODELS', '').split(',').map((s) => s.trim()).filter(Boolean);

function agentDefaults(id) {
  const b = backends.byId[id];
  // TGA_<ID>_MODEL / TGA_<ID>_EFFORT; the claude ones also read the legacy TGA_MODEL / TGA_EFFORT.
  let model = env(`${id.toUpperCase()}_MODEL`, undefined);
  if (model === undefined && id === 'claude') model = env('MODEL', undefined);
  if (model === undefined) model = b.defaultModel;
  let effort = env(`${id.toUpperCase()}_EFFORT`, undefined);
  if (effort === undefined && id === 'claude') effort = env('EFFORT', undefined);
  if (effort === undefined) effort = b.efforts ? (b.efforts.includes('high') ? 'high' : b.efforts[0]) : '';
  return { model, effort };
}

// ----------------------------------------------------------------- state ---

let state = { offset: 0, chats: {} };
try {
  if (fs.existsSync(STATE_FILE)) {
    state = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
    state.chats = state.chats || {};
  }
} catch (e) { log('warn', `state.json is corrupt (${e.message}), starting fresh.`); }

// v3: per-agent session/model/effort. A state.json copied over from
// claude-telegram has them at the top level; move them under per.claude once.
if (state.v !== 3) {
  for (const c of Object.values(state.chats)) {
    if (c.mode === 'ask' && (state.v || 0) < 2) c.mode = 'smart';
    c.per = c.per || {};
    if ('sessionId' in c || 'model' in c || 'effort' in c) {
      c.per.claude = { sessionId: c.sessionId || null, model: c.model, effort: c.effort, ...(c.per.claude || {}) };
      delete c.sessionId; delete c.model; delete c.effort;
    }
    if (!c.agent) c.agent = 'claude';
  }
  state.v = 3;
}

// v4: forum topics. Conversations are keyed "<chatId>" or "<chatId>:<threadId>";
// old keys are plain chat ids, which are already valid keys, so there is nothing
// to rewrite — only the topic registry is new.
if (state.v !== 4) {
  state.topics = state.topics || {};
  state.v = 4;
}

let saveTimer = null;
function saveState() {
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    try { fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2), { mode: 0o600 }); }
    catch (e) { log('warn', `could not write state: ${e.message}`); }
  }, 300);
}

function chatState(id) {
  const k = String(id);
  const c = state.chats[k] || (state.chats[k] = {});
  if (!c.cwd) c.cwd = DEFAULT_CWD;
  if (!c.mode) c.mode = DEFAULT_MODE;
  if (!c.stream) c.stream = DEFAULT_STREAM;
  if (!c.agent || !AGENT_IDS.includes(c.agent)) c.agent = DEFAULT_AGENT;
  if (!c.per) c.per = {};
  if (typeof c.costUsd !== 'number') c.costUsd = 0;
  if (typeof c.turns !== 'number') c.turns = 0;
  return c;
}

/** Per-agent record of a chat: { sessionId, model, effort }. */
function agentState(cs, id = cs.agent) {
  const a = cs.per[id] || (cs.per[id] = {});
  const d = agentDefaults(id);
  if (a.sessionId === undefined) a.sessionId = null;
  if (a.model === undefined) a.model = d.model;
  if (a.effort === undefined) a.effort = d.effort;
  return a;
}

const backendOf = (cs) => backends.byId[cs.agent];

// ------------------------------------------------------------------ forum ---

const forum = makeForum({ tg: (...a) => tg(...a), state, saveState, log });

// -------------------------------------------------------------- attachments ---

const media = makeMedia({
  tg: (...a) => tg(...a),
  apiBase: env('TELEGRAM_API', 'https://api.telegram.org'),
  token: TOKEN,
  log,
});

/** "Allow for this session" grants: Map(sessionKey -> Set(signature)). In memory only. */
const sessionGrants = new Map();
function grantKey(chatId) {
  const cs = chatState(chatId);
  return `${chatId}:${cs.agent}:${agentState(cs).sessionId || 'new'}`;
}
function grantsFor(chatId) {
  const key = grantKey(chatId);
  if (!sessionGrants.has(key)) sessionGrants.set(key, new Set());
  return sessionGrants.get(key);
}
function clearGrants(chatId) { sessionGrants.delete(grantKey(chatId)); }

// -------------------------------------------------------------- telegram ---

/*
 * https.request instead of undici fetch: undici's connect timeout is a fixed
 * ~10s, which dies whenever this link hits a loss burst (the Telegram route is
 * lossy/high-RTT from here). The kernel stack retries SYNs far longer, which
 * is why curl always got through while fetch timed out (2026-09-14).
 * family:4 because the v6 route is dead outright.
 */
function tgOnce(method, body) {
  const payload = JSON.stringify(body);
  return new Promise((resolve, reject) => {
    // http: is only reachable through TGA_TELEGRAM_API — the fake API the e2e
    // tests point the bot at. Real config always lands on https.
    const req = (API.startsWith('https:') ? https : http).request(`${API}/${method}`, {
      method: 'POST',
      family: 4,
      headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) },
      timeout: 150000, // socket inactivity — must exceed the 50s getUpdates long-poll
    }, (res) => {
      let data = '';
      res.on('data', (c) => { data += c; });
      res.on('end', () => {
        try { resolve(JSON.parse(data)); } catch (e) { reject(new Error(`${method}: bad json`)); }
      });
    });
    req.on('timeout', () => req.destroy(new Error(`${method}: socket timeout`)));
    req.on('error', reject);
    req.end(payload);
  });
}

async function tg(method, body, { retries = 3 } = {}) {
  for (let attempt = 0; ; attempt++) {
    try {
      const json = await tgOnce(method, body);
      if (!json.ok) {
        const after = json.parameters && json.parameters.retry_after;
        if (after && attempt < retries) { await sleep((after + 1) * 1000); continue; }
        throw new Error(`${method}: ${json.description}`);
      }
      return json.result;
    } catch (e) {
      if (attempt >= retries) throw e;
      await sleep(1000 * (attempt + 1));
    }
  }
}

function chunk(text, size = MAX_MSG) {
  const out = [];
  let rest = String(text);
  while (rest.length > size) {
    let cut = rest.lastIndexOf('\n', size);
    if (cut < size * 0.5) cut = size;
    out.push(rest.slice(0, cut));
    rest = rest.slice(cut).replace(/^\n/, '');
  }
  if (rest.length) out.push(rest);
  return out;
}

/**
 * `key` is a conversation key, not a bare chat id — route() turns it back into
 * chat_id plus, for a forum topic, message_thread_id.
 *
 * silent         — deliver without a notification (Telegram: disable_notification)
 * notifyOnlyLast — when a long reply is split, only the last chunk notifies
 */
async function send(key, text, { silent = false, notifyOnlyLast = false, ...extra } = {}) {
  const parts = chunk(text).filter((p) => p.trim());
  let last = null;
  for (let i = 0; i < parts.length; i++) {
    const isLast = i === parts.length - 1;
    last = await tg('sendMessage', {
      ...route(key), text: parts[i], disable_web_page_preview: true,
      disable_notification: silent || (notifyOnlyLast && !isLast),
      ...extra,
    });
  }
  return last;
}

const kb = (rows) => ({ reply_markup: { inline_keyboard: rows } });

/**
 * Send agent prose, with its Markdown rendered as the HTML subset Telegram
 * accepts. Models are not told where their output is going, so they write
 * `**bold**` and ``` fences; plain text shows those as literal punctuation.
 * The bot's own strings keep using send(): they are already final text.
 *
 * Anything Telegram refuses to parse falls back to the raw text -- a reply
 * with visible asterisks beats no reply at all.
 */
async function sendRich(key, text, { silent = false, notifyOnlyLast = false } = {}) {
  const parts = chunkHtml(renderMarkdown(text), MAX_MSG).filter((p) => p.trim());
  if (!parts.length) return send(key, text, { silent, notifyOnlyLast });
  let last = null;
  for (let i = 0; i < parts.length; i++) {
    const isLast = i === parts.length - 1;
    try {
      last = await tg('sendMessage', {
        ...route(key), text: parts[i], parse_mode: 'HTML',
        disable_web_page_preview: true,
        disable_notification: silent || (notifyOnlyLast && !isLast),
      });
    } catch (e) {
      if (i === 0) return send(key, text, { silent, notifyOnlyLast });
      throw e;
    }
  }
  return last;
}

// ---------------------------------------------------------- approval gate ---

let reqCounter = 0;
const pendingApprovals = new Map(); // id -> { resolve, chatId, msgId, timer, sig, label }
const pendingOffpc = new Map();    // chatId -> expiry timestamp (ms)
const offpcChecks = new Map();     // chatId -> active status-check token

/**
 * Signature used to group "allow for this session" grants.
 *
 * In smart mode, group by the RISK REASON rather than by the leading command:
 * real commands often start with `cd`, `for`, `(timeout`, `BK=...`, so granting
 * "Bash:cd" would be both meaningless and far too broad. Grouping by "delete
 * files" at least matches what the person actually approved.
 */
function signature(toolName, input, why) {
  if (why) return `⚠️ ${why}`;
  if (toolName === 'Bash') {
    const cmd = String((input && input.command) || '').trim();
    const first = cmd.split(/\s+/)[0] || '?';
    const second = cmd.split(/\s+/)[1] || '';
    // docker/systemctl/git: group down to the subcommand so it stays narrow
    if (['docker', 'systemctl', 'git', 'npm', 'apt', 'sudo'].includes(first) && second) {
      return `Bash:${first} ${second}`;
    }
    return `Bash:${first}`;
  }
  return toolName;
}

function describe(toolName, input) {
  const i = input || {};
  let d = '';
  if (toolName === 'Bash') d = i.command || '';
  else if (i.file_path) d = i.file_path;
  else if (i.path) d = i.path;
  else if (i.url) d = i.url;
  else if (i.pattern) d = i.pattern;
  else if (i.query) d = i.query;
  else if (i.prompt) d = i.prompt;
  else if (Object.keys(i).length) d = JSON.stringify(i);
  d = String(d);
  if (d.length > 600) d = d.slice(0, 597) + '…';
  return d;
}

async function askApproval(chatId, payload, why) {
  const toolName = payload.tool_name || 'tool';
  const input = payload.tool_input || {};
  const sig = signature(toolName, input, why);

  if (grantsFor(chatId).has(sig)) {
    return { decision: 'allow', reason: `"${sig}" was granted for this session` };
  }

  // Flush whatever the agent has said before asking — otherwise whoever taps the
  // button has no context. Flush silently; let the approval message notify.
  const rt = running.get(chatId);
  if (rt && rt.flushText) {
    await rt.flushText({ silent: true }).catch(() => {});
  }

  const id = String(++reqCounter);
  const detail = describe(toolName, input);
  const text =
    `${S.approvalTitle}\n\n` +
    `${S.approvalTool(toolName)}\n` +
    (why ? `${S.approvalWhy(S.reason(why))}\n` : '') +
    (input.description ? `${S.approvalIntent(input.description)}\n` : '') +
    `\n${detail}\n\n` +
    S.approvalDeadline(APPROVE_TIMEOUT_SEC);

  let msg;
  try {
    msg = await tg('sendMessage', {
      ...route(chatId),
      text: chunk(text)[0],
      disable_web_page_preview: true,
      ...kb([
        [{ text: S.btnAllow, callback_data: `a:${id}` }],
        [{ text: S.btnAllowSession(S.reason(sig)).slice(0, 60), callback_data: `s:${id}` }],
        [{ text: S.btnDeny, callback_data: `d:${id}` }],
      ]),
    });
  } catch (e) {
    return { decision: 'deny', reason: `could not deliver the approval request: ${e.message}` };
  }

  return await new Promise((resolve) => {
    const timer = setTimeout(() => {
      pendingApprovals.delete(id);
      tg('editMessageText', {
        chat_id: chatIdOf(chatId), message_id: msg.message_id,
        text: S.approvalTimedOut(toolName, detail.slice(0, 300)),
      }).catch(() => {});
      resolve({ decision: 'deny', reason: 'the owner did not answer in time' });
    }, APPROVE_TIMEOUT_SEC * 1000);

    pendingApprovals.set(id, {
      resolve, chatId, msgId: msg.message_id, timer, sig,
      label: `${toolName} — ${detail.slice(0, 200)}`,
    });
  });
}

function startApprovalServer() {
  const server = http.createServer((req, res) => {
    if (req.method !== 'POST' || req.url !== '/approve') {
      res.writeHead(404).end('nope');
      return;
    }
    let body = '';
    req.on('data', (d) => {
      body += d;
      if (body.length > 1e6) { req.destroy(); }
    });
    req.on('end', async () => {
      let j;
      try { j = JSON.parse(body); } catch (_) { res.writeHead(400).end('bad json'); return; }
      // Timing-safe comparison
      const ok = typeof j.token === 'string' &&
        j.token.length === APPROVE_TOKEN.length &&
        crypto.timingSafeEqual(Buffer.from(j.token), Buffer.from(APPROVE_TOKEN));
      if (!ok) { res.writeHead(403).end('bad token'); return; }
      if (!ALLOWED.has(chatIdOf(j.chatId))) { res.writeHead(403).end('bad chat'); return; }

      let verdict;
      try { verdict = await askApproval(String(j.chatId), j.payload || {}, j.why); }
      catch (e) { verdict = { decision: 'deny', reason: `approval gate error: ${e.message}` }; }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(verdict));
    });
  });
  server.listen(APPROVE_PORT, '127.0.0.1', () => {
    log('info', `Approval gate: http://127.0.0.1:${APPROVE_PORT} (loopback only)`);
  });
  server.on('error', (e) => fatal(`Could not open approval port ${APPROVE_PORT}: ${e.message}`));
}

function writeClaudeSettings() {
  const settings = {
    hooks: {
      PreToolUse: [{
        matcher: '*',
        hooks: [{
          type: 'command',
          command: `${process.execPath} ${HOOK_FILE}`,
          timeout: APPROVE_TIMEOUT_SEC + 60,
        }],
      }],
    },
  };
  fs.writeFileSync(SETTINGS_FILE, JSON.stringify(settings, null, 2), { mode: 0o600 });
}

// ----------------------------------------------------- session management ---

function ago(ms) {
  const s = Math.round((Date.now() - ms) / 1000);
  if (s < 90) return S.agoSeconds(s);
  if (s < 5400) return S.agoMinutes(Math.round(s / 60));
  if (s < 172800) return S.agoHours(Math.round(s / 3600));
  return S.agoDays(Math.round(s / 86400));
}

function listSessions(cs, limit) {
  const b = backendOf(cs);
  if (!b.sessions) return [];
  try { return b.listSessions(cs.cwd, limit).map((r) => ({ ...r, title: r.title || S.unknownContent })); }
  catch (e) { log('warn', `listSessions(${b.id}) failed: ${e.message}`); return []; }
}

// --------------------------------------------------------------- run job ---

/**
 * Jobs in flight, keyed by conversation key. One key never runs two jobs at
 * once — replies would interleave inside the same topic and the session id
 * would race — but different keys (different forum topics) do overlap, up to
 * MAX_CONCURRENT.
 */
const running = new Map();   // key -> { child, chatId, statusMsgId, killedByUser, flushText, done }
const queue = [];

/** Is this conversation already working? Used only to say "queued". */
const busy = (chatId) =>
  running.has(chatId) || queue.some((j) => j.chatId === chatId);

function enqueue(job) { queue.push(job); pump(); }

function pump() {
  while (running.size < MAX_CONCURRENT) {
    // First job whose conversation is idle — skip the ones whose topic is busy
    // instead of blocking the whole queue behind them.
    const i = queue.findIndex((j) => !running.has(j.chatId));
    if (i < 0) return;
    const job = queue.splice(i, 1)[0];
    // Claim the slot before any await, or two updates arriving together would
    // both pass the findIndex check.
    running.set(job.chatId, { chatId: job.chatId, killedByUser: false, claimed: true });
    runJob(job)
      .catch(async (e) => {
        log('error', `job failed: ${e.stack || e.message}`);
        try { await send(job.chatId, S.internalError(e.message)); } catch (_) {}
      })
      .finally(() => { running.delete(job.chatId); pump(); });
  }
}

/*
 * Kill the agent AND anything it started.
 *
 * The child is spawned detached, so it leads its own process group and a
 * negative pid reaches the whole group. Falls back to the bare child if the
 * group is already gone.
 */
function killTree(child, signal) {
  if (!child) return;
  if (child.killPane) { child.killPane(signal); return; }
  if (!child.pid) return;
  try { process.kill(-child.pid, signal); return; } catch (_) {}
  try { child.kill(signal); } catch (_) {}
}

function toolLabel(name, input) {
  const d = describe(name, input).replace(/\s+/g, ' ').trim();
  return d ? `${name}: ${d.length > 110 ? d.slice(0, 107) + '…' : d}` : name;
}

/** Effective guard for a chat: only Claude Code has a gate; the rest are unleashed. */
/** Label for a model id in a one-line status: the full id, provider included.
 *  Trimming the prefix saved width but hid which bill a turn lands on, and the
 *  menu mixes `deepseek/...` with `openrouter/...`. */
function modelLabel(m) {
  return m || '';
}

/** Free or paid? `:free` is the CLIs' own marker; everything else depends on
 *  the key behind it, not on the name, so TGA_FREE_MODELS declares the rest as
 *  exact ids or prefixes (e.g. `google/` when that provider is a free tier).
 *  An unset model means the CLI picks -- unknown, so it says neither. */
function modelCost(model) {
  if (!model) return '';
  if (/:free$/.test(model) || FREE_MODELS.some((f) => model === f || model.startsWith(f))) return S.costFree;
  return S.costPaid;
}

/** First line of every turn: which CLI, which model, and whether it bills.
 *  With four agents and hundreds of models a turn is otherwise unattributable. */
function turnHeader(b, as) {
  const cost = modelCost(as.model);
  return `${b.name} · ${as.model ? modelLabel(as.model) : S.agentDefault}${cost ? ` · ${cost}` : ''}`;
}

function guardFor(cs, b = backendOf(cs)) {
  if (!b.guard || GUARD_MODE === 'none') return 'none';
  return cs.mode === 'ask' ? 'all' : 'smart';
}

async function runJob(job) {
  const { chatId, prompt } = job;
  const cs = chatState(chatId);
  // The agent is pinned when the message was sent: switching with /agent while
  // a job is queued must not reroute it.
  const b = backends.byId[job.agent] || backendOf(cs);
  const as = agentState(cs, b.id);

  if (!fs.existsSync(cs.cwd)) {
    await send(chatId, S.missingDirectory(cs.cwd));
    return;
  }
  if (!backends.isInstalled(b)) {
    await send(chatId, S.agentNotInstalled(b.name, backends.binFor(b)));
    return;
  }

  const guard = guardFor(cs, b);
  const { args, env: extraEnv } = b.buildArgs({
    prompt, model: as.model, effort: as.effort, sessionId: as.sessionId,
    guardMode: GUARD_MODE, mode: cs.mode, settingsFile: SETTINGS_FILE, chatId,
    hookEnv: {
      TGA_APPROVE_URL: `http://127.0.0.1:${APPROVE_PORT}/approve`,
      TGA_APPROVE_TOKEN: APPROVE_TOKEN,
      TGA_APPROVE_TIMEOUT_SEC: String(APPROVE_TIMEOUT_SEC),
      TGA_AUTO_ALLOW: AUTO_ALLOW,
      TGA_GUARD: guard,
      TGA_CHAT: String(chatId),
    },
  });

  // Tag showing whether this turn CONTINUES an old session or STARTS a new one.
  // Shown in the "working" message so nobody has to run /status to guess.
  const resumedFrom = as.sessionId;
  const sessionTag = (resumedFrom ? S.tagResumed(b.sessionLabel(resumedFrom)) : S.tagNew) + ` · ${turnHeader(b, as)}`;

  log('info', `[${chatId}] agent=${b.id} cwd=${cs.cwd} mode=${cs.mode} guard=${guard} model=${as.model || '-'} effort=${as.effort || '-'} resume=${as.sessionId || '-'}`);

  // detached puts the agent in its own process group. An agent that starts a
  // daemon (a language server, mega-cmd-server, a dev server) leaves it running
  // when it dies; killing the group takes the whole tree with it.
  const bin = backends.binFor(b);
  const runEnv = { ...process.env, ...(extraEnv || {}) };
  let child = null;
  if (MIRROR) {
    try {
      child = await MIRROR.launch({
        bin, args, cwd: cs.cwd, env: runEnv, prompt,
        stdinPrompt: b.stdinPrompt, label: `tg:${b.id}:${chatId}`,
      });
    } catch (e) {
      log('warn', `[${chatId}] mirror unavailable (${e.message}); direct spawn.`);
    }
  }
  if (!child) {
    child = spawn(bin, args, {
      cwd: cs.cwd, env: runEnv,
      stdio: ['pipe', 'pipe', 'pipe'],
      detached: true,
    });
  }

  const status = await tg('sendMessage', {
    ...route(chatId), text: S.working(sessionTag), disable_notification: true,
  }).catch(() => null);
  const started = Date.now();
  // pump() already claimed this key; fill the slot in with the live process so
  // /stop and the approval gate can find it.
  const rt = running.get(chatId) || { chatId, killedByUser: false };
  rt.child = child;
  rt.statusMsgId = status ? status.message_id : null;
  running.set(chatId, rt);

  let lastStatusText = '', lastEdit = 0, toolCount = 0, currentTool = '';
  let sentAnything = false, stderr = '', finalResult = null;
  // Has anything NOTIFIED this turn yet? If not, the closing summary must be the
  // one that notifies, otherwise the job finishes in total silence.
  let notified = false;

  const refreshStatus = async () => {
    if (rt.done || !rt.statusMsgId) return;
    const secs = Math.round((Date.now() - started) / 1000);
    const text = S.progress(sessionTag, secs, toolCount, currentTool);
    if (Date.now() - lastEdit < 3000 || text === lastStatusText) return;
    lastEdit = Date.now(); lastStatusText = text;
    try {
      await tg('editMessageText', { chat_id: chatIdOf(chatId), message_id: rt.statusMsgId, text }, { retries: 0 });
    } catch (_) {}
  };
  const ticker = setInterval(() => { refreshStatus().catch(() => {}); }, 3000);

  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    log('warn', `[${chatId}] timed out after ${TASK_TIMEOUT_MS / 1000}s, killing.`);
    killTree(child, 'SIGTERM');
    setTimeout(() => killTree(child, 'SIGKILL'), 5000);
  }, TASK_TIMEOUT_MS);

  // --- buffering the agent's text ------------------------------------------
  // A single turn usually produces several chunks of text interleaved with tool
  // calls. Sending each one immediately buzzes the phone constantly. Batch mode
  // holds them and flushes only when (a) the turn is done, or (b) an approval is
  // about to be asked — at which point the person tapping needs the context.
  const buffer = [];
  const audit = [];
  let sendChain = Promise.resolve();

  const flushText = ({ silent = false } = {}) => {
    if (!buffer.length) return sendChain;
    const text = buffer.join('\n\n').trim();
    buffer.length = 0;
    if (!text) return sendChain;
    sentAnything = true;
    if (!silent) notified = true;
    sendChain = sendChain.then(() =>
      sendRich(chatId, text, { silent, notifyOnlyLast: !silent })
        .catch((e) => log('warn', `send failed: ${e.message}`)));
    return sendChain;
  };
  rt.flushText = flushText;

  const sendOrdered = (text) => {
    notified = true;
    sendChain = sendChain.then(() =>
      sendRich(chatId, text).catch((e) => log('warn', `send failed: ${e.message}`)));
    return sendChain;
  };

  // Normalized events from the backend parser (see backends/index.js).
  const handleEvent = (evt) => {
    switch (evt.type) {
      case 'session':
        if (evt.id && evt.id !== as.sessionId) { as.sessionId = evt.id; saveState(); }
        break;
      case 'text':
        if (cs.stream === 'live') { sentAnything = true; sendOrdered(evt.text); }
        else buffer.push(evt.text);
        break;
      case 'tool':
        toolCount++;
        currentTool = toolLabel(evt.name, evt.input);
        try { if (risk.mutates(evt.name, evt.input)) audit.push(currentTool); } catch (_) {}
        refreshStatus().catch(() => {});
        break;
      case 'result':
        finalResult = evt;
        break;
      case 'noise':
        log('warn', `[${b.id}] unparsed line: ${String(evt.text).slice(0, 160)}`);
        break;
      default:
        break;
    }
  };

  const parser = b.createParser(handleEvent, { chatId });
  child.stdin.on('error', () => {});
  child.stdin.end(b.stdinPrompt ? prompt : '');
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (d) => { try { parser.feed(d); } catch (e) { log('warn', `parser: ${e.message}`); } });
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (d) => { stderr += d; if (stderr.length > 8000) stderr = stderr.slice(-8000); });

  /*
   * 'close' fires when the process is gone AND every stdio pipe is closed. A
   * grandchild that outlives the agent inherits those pipes and holds them open
   * for as long as it lives, so waiting on 'close' alone can wait forever: the
   * turn never ends, the key stays in `running`, and every later message in that
   * conversation queues behind a job that is already dead. Measured on
   * 2026-08-20 — a turn sat at 10771s with its agent long since killed.
   *
   * 'exit' means the agent itself is gone. Give the pipes a moment to deliver
   * whatever is still buffered, then finish the turn regardless.
   */
  const code = await new Promise((resolve) => {
    let settled = false;
    const finish = (c) => { if (!settled) { settled = true; resolve(c); } };
    child.on('close', finish);
    child.on('exit', (c) => setTimeout(() => finish(c === null ? -1 : c), PIPE_GRACE_MS));
    child.on('error', (e) => { stderr += `\nspawn: ${e.message}`; finish(-1); });
  });
  try { parser.end(); } catch (e) { log('warn', `parser end: ${e.message}`); }

  // Whatever is left of the tree goes now: the agent is gone, and anything it
  // started has no one left to talk to.
  killTree(child, 'SIGKILL');
  const killedByUser = rt.killedByUser;
  clearInterval(ticker); clearTimeout(timer);
  rt.done = true;
  await flushText().catch(() => {});   // flush the buffer — this one may notify
  await sendChain.catch(() => {});

  const secs = Math.round((Date.now() - started) / 1000);
  cs.turns++;
  if (finalResult && typeof finalResult.costUsd === 'number') cs.costUsd += finalResult.costUsd;
  saveState();

  if (b.isSessionGone(stderr, code)) { as.sessionId = null; saveState(); }

  // Session id AFTER the run: for a new session this is the first time we know it.
  const endTag = as.sessionId
    ? S.sessionEnded(resumedFrom ? '↩️' : '🆕', b.sessionLabel(as.sessionId))
    : S.sessionUnknown;

  let footer = S.footerDone(secs, toolCount, endTag);
  if (timedOut) footer = S.footerTimedOut(Math.round(TASK_TIMEOUT_MS / 60000), endTag);
  else if (killedByUser) footer = S.footerStopped(secs, toolCount, endTag);
  else if (code !== 0 || (finalResult && finalResult.isError)) footer = S.footerFailed(secs, endTag);

  const denials = (finalResult && finalResult.denials) || [];
  if (denials.length) footer += S.footerDenied([...new Set(denials)].join(', '));

  // Smart mode / unleashed agents run a lot without asking -> recap what was touched.
  if (audit.length) {
    const shown = audit.slice(0, 10).map((a) => `• ${a}`);
    if (audit.length > 10) shown.push(S.auditMore(audit.length - 10));
    footer += S.auditHeader(shown.join('\n'));
  }

  // No text at all -> push the raw result FIRST, so we know if a ping is still owed.
  if (!sentAnything) {
    const fallback = (finalResult && finalResult.text) ||
      (stderr.trim() ? `stderr:\n${stderr.trim().slice(-1500)}` : S.noOutput);
    notified = true;
    await sendRich(chatId, fallback, { notifyOnlyLast: true }).catch(() => {});
  } else if (code !== 0 && stderr.trim() && !killedByUser) {
    // Text came out but the process still failed: append the tail of stderr, silently.
    await send(chatId, `stderr:\n${stderr.trim().slice(-1500)}`, { silent: true }).catch(() => {});
  }

  footer = chunk(footer)[0];
  if (notified) {
    // The reply already notified -> edit the summary in place, silently.
    if (status) {
      try { await tg('editMessageText', { chat_id: chatIdOf(chatId), message_id: status.message_id, text: footer }); }
      catch (_) { await send(chatId, footer, { silent: true }).catch(() => {}); }
    } else { await send(chatId, footer, { silent: true }).catch(() => {}); }
  } else {
    // Nothing notified all turn (the text was flushed early for an approval) ->
    // the summary is the "done" message and must notify. Drop the "⏳" bubble.
    if (status) await tg('deleteMessage', { chat_id: chatIdOf(chatId), message_id: status.message_id }).catch(() => {});
    await send(chatId, footer).catch(() => {});
  }
}

// -------------------------------------------------------------- commands ---

const MONEY_MENU = MONEY_DIR ? [
  ['tien', 'Tra cứu chi tiêu: /tien <từ khoá>'],
  ['them', 'Ghi giao dịch: /them <số tiền> <ghi chú> | <nhóm>'],
] : [];

const COMMUTE_MENU = COMMUTE_DIR ? [
  ['di', 'Tuyến đi làm: nhà → công ty'],
  ['ve', 'Tuyến về: công ty → nhà'],
] : [];

// TGA_WAKE_DEVICES: "Name=AA:BB:CC:DD:EE:FF@192.168.50.x;Name2=..." — keep in
// sync with UpSnap (~/upsnap), whose PocketBase db is root-owned and unreadable
// by this service.
const WAKE_DEVICES = (env('WAKE_DEVICES', '') || '')
  .split(';')
  .map((entry) => entry.trim())
  .filter(Boolean)
  .map((entry) => {
    const [name, rest] = entry.split('=').map((s) => s.trim());
    const [mac, ip] = (rest || '').split('@').map((s) => s.trim());
    return name && mac ? { name, mac: mac.replace(/-/g, ':'), ip } : null;
  })
  .filter(Boolean);
const WAKE_MENU = WAKE_DEVICES.length ? [['wake', `Wake máy: ${WAKE_DEVICES.map((d) => d.name).join(', ')}`]] : [];

// TGA_MONITOR_SSH: ssh host alias of the PC (used by /boot_windows//boot_linux).
const MONITOR_SSH = env('MONITOR_SSH', '');
// Ping target used to verify /offpc actually powered the PC off. Reuse the
// wake device's LAN address (the same host /wake reaches) unless overridden.
const OFFPC_HOST = env('OFFPC_HOST', '')
  || ((WAKE_DEVICES.find((d) => d.ip) || {}).ip)
  || '';
// The two monitor plugs live in Home Assistant, and the PC's virtual display
// follows their state there, so the screen commands are HA script calls and not
// another ssh path: one source of truth for "the desk is remote".
// TGA_HA_URL + TGA_HA_TOKEN empty = /screen_* stays hidden.
const HA_URL = env('HA_URL', '').replace(/\/+$/, '');
const HA_TOKEN = env('HA_TOKEN', '');
const SCREEN_CMD = Boolean(HA_URL && HA_TOKEN);
const MONITOR_MENU = [
  ...(SCREEN_CMD ? [
    ['screen_on', 'Bật 2 màn hình (về desk)'],
    ['screen_off', 'Tắt 2 màn hình + bật màn hình ảo'],
  ] : []),
  ...(MONITOR_SSH ? [
    ['offpc', 'Tắt PC: /offpc rồi nhắn "ok"'],
    ['boot_windows', 'Reboot PC một lần vào Windows'],
    ['boot_linux', 'Reboot PC một lần vào Linux'],
  ] : []),
];

const HELP = S.help(GUARD_MODE === 'none', AGENT_IDS.map((id) => backends.byId[id].name))
  + (MONEY_DIR ? [
    '', '',
    '💰 Chi tiêu',
    '/tien <từ khoá> — tra cứu (không cần dấu, sai chính tả vẫn ra)',
    '/them <số tiền> <ghi chú> | <nhóm> — ghi (500k, 1tr, không dấu = chi)',
  ].join('\n') : '')
  + (COMMUTE_DIR ? [
    '', '',
    '🛵 Đi lại',
    '/di — so sánh tuyến nhà → công ty (traffic + mưa + ảnh camera)',
    '/ve — chiều về công ty → nhà',
  ].join('\n') : '')
  + (WAKE_DEVICES.length ? [
    '', '',
    '⚡ Wake máy',
    '/wake — danh sách máy, bấm nút để wake (chỉ 1 máy thì wake luôn)',
    '/wake <tên> — wake máy theo tên',
  ].join('\n') : '')
  + (MONITOR_MENU.length ? [
    '', '',
    '🖥️ Màn hình PC',
    ...(SCREEN_CMD ? [
      '/screen_off — tắt 2 màn hình (cắt 2 ổ Tuya), bật màn hình ảo cho remote',
      '/screen_on — bật lại 2 màn hình, tắt màn hình ảo',
    ] : []),
    ...(MONITOR_SSH ? [
      '/offpc — tắt PC (hỏi xác nhận, nhắn "ok" mới tắt)',
      '/boot_windows — reboot PC một lần vào Windows',
      '/boot_linux — reboot PC một lần vào Linux',
    ] : []),
  ].join('\n') : '');

function agentKeyboard(cs) {
  return kb(AGENT_IDS.map((id) => {
    const b = backends.byId[id];
    const inst = backends.isInstalled(b);
    const label = `${id === cs.agent ? '● ' : ''}${b.name}${inst ? '' : ' ✗'}`;
    return [{ text: label, callback_data: `A:${id}` }];
  }));
}

function agentSummary(cs, id = cs.agent) {
  const b = backends.byId[id];
  const as = agentState(cs, id);
  return S.agentLine({
    name: b.name, installed: backends.isInstalled(b),
    session: as.sessionId ? b.sessionLabel(as.sessionId) : '',
    model: as.model || S.agentDefault, guard: b.guard,
  });
}

function modelKeyboard(b, current) {
  if (!b.models.length) return {};
  // Every button carries its full id, provider prefix included: the menu can mix
  // providers (`deepseek/...` next to `openrouter/...`), and two buttons reading
  // "deepseek-v4-pro" is how you tap the wrong one. Short ids (Claude: sonnet,
  // opus) still fit on one row; a provider-qualified id gets a row of its own.
  const buttons = b.models.map((m) => ({
    text: (m === current ? '● ' : '') + m,
    callback_data: `m:${m}`,
  }));
  const wide = b.models.some((m) => m.length > 12);
  return kb(wide ? buttons.map((x) => [x]) : [buttons]);
}

// ------------------------------------------------------------ topic hub ---

const TOPIC_ICON = { open: '🟢', closed: '🔒', gone: '🗑' };

/** Move a conversation's whole state from one key to another (restore). */
function moveConversation(fromKey, toKey) {
  const from = state.chats[String(fromKey)];
  if (!from) return false;
  state.chats[String(toKey)] = from;
  delete state.chats[String(fromKey)];
  saveState();
  return true;
}

/**
 * Open a new topic and seed it from the hub's settings, so a fresh session
 * starts in the same directory with the same agent unless told otherwise.
 */
async function openTopic(hubKey, name) {
  const chatId = chatIdOf(hubKey);
  const topic = await forum.create(chatId, name);
  const key = keyOf(chatId, topic.message_thread_id);
  const hub = chatState(hubKey);
  const cs = chatState(key);
  cs.cwd = hub.cwd;
  cs.mode = hub.mode;
  cs.stream = hub.stream;
  cs.agent = hub.agent;
  // Inherit the hub's model and effort per agent, but never its session: a new
  // topic starts a NEW conversation with the same settings. Once you change
  // something inside the topic it is on its own — nothing is copied back.
  cs.per = {};
  for (const [id, a] of Object.entries(hub.per || {})) {
    cs.per[id] = { sessionId: null, model: a.model, effort: a.effort };
  }
  saveState();
  const nb = backendOf(cs);
  await send(key, S.topicWelcome(topic.name, cs.cwd, nb.name, modelLabel(agentState(cs).model)));
  return { topic, key };
}

/** The hub listing: every topic this group has, with what to do about it. */
async function sendTopicList(hubKey) {
  const chatId = chatIdOf(hubKey);
  const rows = forum.list(chatId);
  if (!rows.length) { await send(hubKey, S.topicsNone); return; }

  // Telegram caps a message at ~4096 characters and an inline keyboard at a
  // hundred-odd buttons, so a long list has to be cut somewhere. Cut it here,
  // deliberately, and say so — a silently truncated list reads as "that's all
  // of them" when it is not.
  const MAX_SHOWN = 20;
  const shown = rows.slice(0, MAX_SHOWN);
  const hidden = rows.length - shown.length;

  const lines = [S.topicsHeader(rows.length)], buttons = [];
  for (const t of shown) {
    const cs = state.chats[keyOf(chatId, t.threadId)] || {};
    const per = (cs.per && cs.per[cs.agent || DEFAULT_AGENT]) || {};
    const b = backends.byId[cs.agent] || backends.byId[DEFAULT_AGENT];
    lines.push(S.topicLine({
      icon: TOPIC_ICON[t.status] || '•',
      name: t.name,
      agent: b ? b.name : cs.agent || '-',
      session: per.sessionId ? b.sessionLabel(per.sessionId) : S.statusNewSession,
      cwd: cs.cwd || '-',
      when: ago(t.lastAt || t.createdAt || Date.now()),
      live: running.has(keyOf(chatId, t.threadId)),
    }));
    const row = [];
    if (t.status === 'open') row.push({ text: S.btnTopicClose(t.name), callback_data: `T:c:${t.threadId}` });
    if (t.status === 'closed') row.push({ text: S.btnTopicReopen(t.name), callback_data: `T:o:${t.threadId}` });
    if (t.status === 'gone') row.push({ text: S.btnTopicRestore(t.name), callback_data: `T:r:${t.threadId}` });
    row.push({ text: S.btnTopicForget, callback_data: `T:x:${t.threadId}` });
    buttons.push(row);
  }
  if (hidden > 0) lines.push('', S.topicsTruncated(hidden, MAX_SHOWN));
  lines.push('', S.topicsHint);
  await tg('sendMessage', {
    ...route(hubKey), text: chunk(lines.join('\n'))[0],
    disable_web_page_preview: true, ...kb(buttons),
  });
}

async function sendSessionList(chatId) {
  const cs = chatState(chatId);
  const b = backendOf(cs);
  const as = agentState(cs);
  if (!b.sessions) {
    await send(chatId, S.sessionsUnsupported(b.name, !!as.sessionId));
    return;
  }
  const rows = listSessions(cs);
  if (!rows.length) {
    await send(chatId, S.noSessions(cs.cwd, b.name));
    return;
  }
  const lines = [S.sessionsHeader(cs.cwd, b.name), ''];
  const buttons = [];
  rows.forEach((r, i) => {
    const cur = r.id === as.sessionId ? S.sessionCurrent : '';
    lines.push(`${i + 1}. ${r.title}\n   ${ago(r.mtime)} · ${b.sessionLabel(r.id)}${cur}`);
    buttons.push([{ text: `${i + 1}. ${r.title}`.slice(0, 60), callback_data: `r:${r.id}` }]);
  });
  buttons.push([{ text: S.btnNewSession, callback_data: 'r:NEW' }]);
  await tg('sendMessage', {
    ...route(chatId), text: chunk(lines.join('\n'))[0],
    disable_web_page_preview: true, ...kb(buttons),
  });
}

/** Ping the device, then either report it is up or send the magic packet. */
async function wakeDevice(key, d) {
  const online = await new Promise((resolve) => {
    if (!d.ip) return resolve(false);
    execFile('ping', ['-c', '1', '-W', '1', d.ip], { timeout: 5000 }, (err) => resolve(!err));
  });
  if (online) { await send(key, S.wakeAlready(d.name)); return; }
  execFile('wakeonlan', [d.mac], { timeout: 10000 }, (err) => {
    if (err) send(key, S.wakeFailed(d.name, err.message)).catch(() => {});
    else send(key, S.wakeSent(d.name, d.mac)).catch(() => {});
  });
}

function sshMonitor(remoteCmd) {
  if (!MONITOR_SSH) return Promise.resolve({ ok: false, out: '', err: 'TGA_MONITOR_SSH is not set' });
  return new Promise((resolve) => {
    execFile('ssh', [MONITOR_SSH, remoteCmd], { timeout: 30000, maxBuffer: 1 << 20 },
      (err, stdout, stderr) => resolve({
        ok: !err,
        out: (stdout || '').trim(),
        err: (((stderr || '') || '') + (err ? `\n${err.message}` : '')).trim(),
      }));
  });
}

// The PC is Windows 11 again (since 2026-10-19): its OS-switch script lives in
// C:\Tools and is reached over SSH with PowerShell. Git Bash is NOT usable in
// an sshd session (HOME arrives mangled as "C:Usershhhai").
const PC_PS = (script, args = '') => `powershell -NoProfile -ExecutionPolicy Bypass -File C:/Tools/${script}${args}`;

/** HA REST call with a hard timeout (the screen scripts can block ~40 s). */
async function haCall(path, body) {
  const res = await fetch(`${HA_URL}${path}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${HA_TOKEN}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body || {}),
    signal: AbortSignal.timeout(150000),
  });
  return { ok: res.ok, status: res.status, text: (await res.text()).slice(0, 300) };
}

async function haState(entityId) {
  try {
    const res = await fetch(`${HA_URL}/api/states/${entityId}`, {
      headers: { Authorization: `Bearer ${HA_TOKEN}` },
      signal: AbortSignal.timeout(10000),
    });
    return res.ok ? (await res.json()).state : null;
  } catch { return null; }
}

/**
 * "Screens off/on" is one HA script pair: it flips the two Tuya plugs and an
 * HA automation drives the PC's virtual display from that state (VDD on when
 * both panels are off, desk layout back + VDD off when one returns).
 */
async function screenMode(key, on) {
  if (!SCREEN_CMD) { await send(key, S.screenNone); return; }
  try {
    const r = await haCall('/api/services/script/turn_on', {
      entity_id: on ? 'script.screen_on' : 'script.screen_off',
    });
    if (!r.ok) { await send(key, S.screenFailed(`${r.status} ${r.text}`)); return; }
  } catch (e) {
    await send(key, S.screenFailed(e.message));
    return;
  }
  // The plugs acknowledge in ~1 s; the VDD switch follows a few seconds later.
  await new Promise((r) => setTimeout(r, 4000));
  const [main, side] = await Promise.all([
    haState('switch.man_hinh_chinh'),
    haState('switch.man_hinh_phu'),
  ]);
  await send(key, S.screenDone(on, main, side));
}

const OFFPC_CONFIRM_TTL_MS = 60 * 1000;
const OFFPC_POLL_MS = Math.max(50, Number(env('OFFPC_POLL_MS', '2000')) || 2000);
const OFFPC_TIMEOUT_MS = Math.max(500, Number(env('OFFPC_TIMEOUT_MS', '180000')) || 180000);

function pingOnce(host) {
  return new Promise((resolve) => {
    execFile('ping', ['-c', '1', '-W', '1', host], { timeout: 3000 }, (err) => resolve(!err));
  });
}

/** Poll until the PC stops answering ping, then report the real outcome. */
async function verifyPcOff(key) {
  if (!OFFPC_HOST) { await send(key, S.offpcUnknown); return; }
  const token = Symbol();
  offpcChecks.set(key, token);
  const started = Date.now();
  let misses = 0;
  while (offpcChecks.get(key) === token && Date.now() - started < OFFPC_TIMEOUT_MS) {
    await sleep(OFFPC_POLL_MS);
    if (await pingOnce(OFFPC_HOST)) { misses = 0; continue; }
    if (++misses >= 2) {
      offpcChecks.delete(key);
      await send(key, S.offpcOff(Math.max(1, Math.round((Date.now() - started) / 1000))));
      return;
    }
  }
  if (offpcChecks.get(key) !== token) return;
  offpcChecks.delete(key);
  await send(key, S.offpcStillOn(Math.round((Date.now() - started) / 1000)));
}

/**
 * Force a Windows shutdown over SSH. /f closes apps that would otherwise hold
 * up shutdown ("this app is preventing shutdown"); /t 5 lets the SSH command
 * return cleanly while leaving little time for anything to abort it.
 */
async function shutdownPc(key) {
  if (!MONITOR_SSH) { await send(key, S.offpcNone); return; }
  const run = await sshMonitor('C:/Windows/System32/shutdown.exe /s /f /t 5');
  if (!run.ok) { await send(key, S.offpcFailed(run.err || run.out || 'ssh')); return; }
  await send(key, S.offpcDone);
  verifyPcOff(key).catch((e) => log('warn', `offpc status check failed: ${e.message || e}`));
}

// One-shot OS switch on the dual-boot PC. Linux runs ~/bin/boot-windows.sh
// (efibootmgr BootNext); Windows runs C:\Tools\Boot-ToLinux.ps1 (bcdedit
// bootsequence). Both defer the actual reboot by a few seconds so the SSH
// channel closes cleanly before the machine goes down.
async function bootSwitch(key, toWindows) {
  if (toWindows) {
    await send(key, '💻 PC dang chay Windows (mac dinh) - khong can doi.');
    return;
  }
  const remoteCmd = PC_PS('Boot-ToLinux.ps1');
  const run = await sshMonitor(remoteCmd);
  const os = toWindows ? 'Windows' : 'Linux';
  await send(key, run.ok
    ? `🔁 PC đang reboot vào ${os} (boot kế tiếp vẫn về OS mặc định)`
    : `❌ ${os} boot switch failed: ${run.err || run.out || 'ssh'}`);
}

async function handleCommand(chatId, text) {
  const cs = chatState(chatId);
  const b = backendOf(cs);
  const as = agentState(cs);
  const [cmdRaw, ...rest] = text.trim().split(/\s+/);
  const cmd = cmdRaw.split('@')[0].toLowerCase();
  const arg = rest.join(' ').trim();

  switch (cmd) {
    case '/start': case '/help':
      await send(chatId, HELP); return true;

    case '/tien': case '/tra': {
      if (!MONEY_DIR) { await send(chatId, 'Chưa bật tra cứu chi tiêu (TGA_MONEY_DIR).'); return true; }
      if (!arg) { await send(chatId, 'Cách dùng: /tien <từ khoá>\nVí dụ: /tien sinh nhat bi'); return true; }
      const out = await runMoney(MONEY_DIR, 'lookup.py', arg.split(/\s+/));
      await send(chatId, `<pre>${escHtml(out)}</pre>`, { parse_mode: 'HTML' });
      return true;
    }

    case '/them': {
      if (!MONEY_DIR) { await send(chatId, 'Chưa bật tra cứu chi tiêu (TGA_MONEY_DIR).'); return true; }
      // "/them -500k Sinh nhật Bi | Lì xì" -- text after "|" is the category.
      const [body, category] = arg.split('|').map((s) => s.trim());
      const words = (body || '').split(/\s+/).filter(Boolean);
      if (words.length < 2) {
        await send(chatId, 'Cách dùng: /them <số tiền> <ghi chú> | <nhóm>\nVí dụ: /them -500k Sinh nhật Bi 2026 | Lì xì');
        return true;
      }
      const argv = [...words];
      if (category) argv.push('-c', category);
      const out = await runMoney(MONEY_DIR, 'add.py', argv);
      await send(chatId, `<pre>${escHtml(out)}</pre>`, { parse_mode: 'HTML' });
      return true;
    }

    case '/di': case '/ve': {
      if (!COMMUTE_DIR) { await send(chatId, 'Chưa bật gợi ý tuyến đường (TGA_COMMUTE_DIR).'); return true; }
      await send(chatId, '🛵 Đang đo traffic + chụp camera…');
      const out = await runCommute(COMMUTE_DIR, cmd === '/di' ? 'go' : 'back');
      // Success = the script already pushed the report itself; only failures
      // come back as text worth relaying.
      if (out) await send(chatId, `<pre>${escHtml(out)}</pre>`, { parse_mode: 'HTML' });
      return true;
    }

    case '/agent': case '/agents': {
      if (arg) {
        const id = arg.toLowerCase();
        if (!AGENT_IDS.includes(id)) { await send(chatId, S.agentUnknown(arg, AGENT_IDS)); return true; }
        cs.agent = id; saveState();
        await send(chatId, S.agentSwitched(agentSummary(cs)));
        return true;
      }
      const lines = [S.agentCurrent(b.name), ''];
      for (const id of AGENT_IDS) lines.push(agentSummary(cs, id));
      lines.push('', S.agentHint);
      await tg('sendMessage', { ...route(chatId), text: lines.join('\n'), ...agentKeyboard(cs) });
      return true;
    }

    case '/new': case '/clear': {
      // In a forum's General topic, "new session" means a new topic — that is
      // the whole point of the hub. /clear always keeps the old meaning, so
      // there is still a way to reset the hub's own session.
      if (cmd === '/new' && !isTopic(chatId) && await forum.isForum(chatId)) {
        try {
          const { topic } = await openTopic(chatId, arg || S.topicDefaultName(new Date().toISOString().slice(5, 16).replace('T', ' ')));
          await send(chatId, S.topicOpened(topic.name), { silent: true });
        } catch (e) {
          await send(chatId, S.topicFailed(e.message));
        }
        return true;
      }
      clearGrants(chatId);
      as.sessionId = null; saveState();
      await send(chatId, S.newSession);
      return true;
    }

    case '/topics': {
      if (!await forum.isForum(chatId)) { await send(chatId, S.topicsNotForum); return true; }
      await sendTopicList(chatId);
      return true;
    }

    case '/close': case '/drop': {
      if (!isTopic(chatId)) { await send(chatId, S.topicOnlyInTopic); return true; }
      const raw = chatIdOf(chatId), thread = threadOf(chatId);
      // Whatever is running here dies with the topic — otherwise its output
      // would be posted into a thread nobody can read any more.
      const rt = running.get(chatId);
      if (rt && rt.child) { rt.killedByUser = true; killTree(rt.child, 'SIGTERM'); }
      for (let i = queue.length - 1; i >= 0; i--) if (queue[i].chatId === chatId) queue.splice(i, 1);
      const name = (forum.get(raw, thread) || {}).name || String(thread);
      try {
        if (cmd === '/drop') {
          // The topic and its messages disappear, so the receipt goes to the hub.
          await forum.drop(raw, thread);
          await send(raw, S.topicDropped(name));
        } else {
          await send(chatId, S.topicClosing);
          await forum.close(raw, thread);
        }
      } catch (e) {
        await send(chatId, S.topicFailed(e.message));
      }
      return true;
    }

    case '/rename': {
      if (!isTopic(chatId)) { await send(chatId, S.topicOnlyInTopic); return true; }
      if (!arg) { await send(chatId, S.topicRenameUsage); return true; }
      try {
        await forum.rename(chatIdOf(chatId), threadOf(chatId), arg);
        await send(chatId, S.topicRenamed(arg), { silent: true });
      } catch (e) { await send(chatId, S.topicFailed(e.message)); }
      return true;
    }

    case '/sessions':
      await sendSessionList(chatId); return true;

    case '/resume': {
      if (!arg) { await sendSessionList(chatId); return true; }
      if (!b.sessions) { await send(chatId, S.sessionsUnsupported(b.name, !!as.sessionId)); return true; }
      const rows = listSessions(cs, 50);
      const hit = rows.find((r) => r.id === arg || r.id.startsWith(arg) || b.sessionLabel(r.id) === arg);
      if (!hit) { await send(chatId, S.sessionNotFound(arg, cs.cwd)); return true; }
      clearGrants(chatId);
      as.sessionId = hit.id; saveState();
      await send(chatId, `↩️ Resume: ${hit.title}\n${hit.id}`);
      return true;
    }

    case '/pwd':
      await send(chatId, `📁 ${cs.cwd}`); return true;

    case '/cd': {
      if (!arg) { await send(chatId, S.cdUsage); return true; }
      const target = arg.startsWith('~') ? path.join(HOME, arg.slice(1)) : path.resolve(cs.cwd, arg);
      if (!fs.existsSync(target) || !fs.statSync(target).isDirectory()) {
        await send(chatId, S.notADirectory(target)); return true;
      }
      clearGrants(chatId);
      cs.cwd = target;
      // Sessions belong to a directory: reset every agent's, not just the current one.
      for (const id of Object.keys(cs.per)) cs.per[id].sessionId = null;
      saveState();
      await send(chatId, S.cdDone(target));
      return true;
    }

    case '/model': {
      if (arg) {
        if (b.models.length && !b.modelsOpen && !b.models.includes(arg)) { await send(chatId, S.ackUnknownModel + `: ${b.models.join(' / ')}`); return true; }
        as.model = arg === '-' ? '' : arg; saveState();
        await send(chatId, `🤖 ${b.name} · model: ${as.model || S.agentDefault}`);
        return true;
      }
      // Which provider the pinned ids live on. The buttons show the short id
      // (a phone row cannot hold `deepseek/deepseek-v4.1-flash`), so the
      // provider has to be stated once in the text or the menu is unreadable.
      const providers = [];
      for (const m of b.models) {
        const i = m.indexOf('/');
        if (i > 0) { const p = m.slice(0, i); if (!providers.includes(p)) providers.push(p); }
      }
      await tg('sendMessage', {
        ...route(chatId),
        text: S.modelCurrent(as.model || S.agentDefault, b.name, providers) + (b.models.length && !b.modelsOpen ? '' : `\n${S.modelFreeText}`),
        ...modelKeyboard(b, as.model),
      });
      return true;
    }

    case '/effort':
      if (!b.efforts) { await send(chatId, S.effortUnsupported(b.name)); return true; }
      if (arg) {
        if (!b.efforts.includes(arg)) { await send(chatId, S.ackUnknownEffort + `: ${b.efforts.join(' / ')}`); return true; }
        as.effort = arg; saveState();
        await send(chatId, `🎚 Effort: ${arg}`);
        return true;
      }
      await tg('sendMessage', {
        ...route(chatId),
        text: S.effortCurrent(as.effort),
        ...kb([b.efforts.map((e) => ({ text: e === as.effort ? `● ${e}` : e, callback_data: `e:${e}` }))]),
      });
      return true;

    case '/mode':
      await tg('sendMessage', {
        ...route(chatId),
        text: (!b.guard ? S.agentNoGuard(b.name) : GUARD_MODE === 'none' ? S.unleashedNotice : '') +
              S.modeCurrent(cs.mode, AUTO_ALLOW),
        ...kb([MODES.map((m) => ({
          text: m === cs.mode ? `● ${m}` : m, callback_data: `k:${m}`,
        }))]),
      });
      return true;

    case '/stream':
      await tg('sendMessage', {
        ...route(chatId),
        text: S.streamCurrent(cs.stream),
        ...kb([STREAMS.map((s) => ({
          text: s === cs.stream ? `● ${s}` : s, callback_data: `t:${s}`,
        }))]),
      });
      return true;

    case '/approvals': {
      const g = [...grantsFor(chatId)];
      if (!g.length) { await send(chatId, S.grantsNone); return true; }
      await tg('sendMessage', {
        ...route(chatId),
        text: S.grantsList(g.map((x) => S.reason(x))),
        ...kb([[{ text: S.btnRevokeAll, callback_data: 'g:clear' }]]),
      });
      return true;
    }

    case '/status': {
      const q = queue.filter((j) => j.chatId === chatId).length;
      await send(chatId, S.status({
        agent: b.name,
        cwd: cs.cwd,
        session: as.sessionId ? b.sessionLabel(as.sessionId) + '…' : S.statusNewSession,
        model: as.model || S.agentDefault, effort: as.effort || '-',
        guard: guardFor(cs) === 'none' ? 'none' : GUARD_MODE, mode: cs.mode, stream: cs.stream,
        grants: grantsFor(chatId).size, turns: cs.turns, cost: cs.costUsd.toFixed(3),
        active: running.size, queued: q,
      }));
      return true;
    }

    case '/panes': {
      let snap = null, err = null;
      try { snap = await mirror.snapshot(); } catch (e) { err = e.message || String(e); }
      await send(chatId, err ? S.panesUnavailable(err) : panes.render(snap, S));
      return true;
    }

    case '/stop': {
      const rt = running.get(chatId);
      if (rt && rt.child) {
        rt.killedByUser = true;
        killTree(rt.child, 'SIGTERM');
        setTimeout(() => killTree(rt.child, 'SIGKILL'), 5000);
        await send(chatId, S.stopping);
      } else {
        const before = queue.length;
        for (let i = queue.length - 1; i >= 0; i--) if (queue[i].chatId === chatId) queue.splice(i, 1);
        await send(chatId, before > queue.length ? S.queueCleared : S.nothingRunning);
      }
      return true;
    }

    case '/wake': {
      if (!WAKE_DEVICES.length) { await send(chatId, S.wakeNone); return true; }
      if (!arg) {
        if (WAKE_DEVICES.length === 1) { await wakeDevice(chatId, WAKE_DEVICES[0]); return true; }
        await tg('sendMessage', {
          ...route(chatId),
          text: S.wakePick,
          ...kb(WAKE_DEVICES.map((d) => [{ text: d.name, callback_data: `w:${d.name}` }])),
        });
        return true;
      }
      const lower = arg.toLowerCase();
      const d = WAKE_DEVICES.find((x) => x.name.toLowerCase().includes(lower))
        || (WAKE_DEVICES.length === 1 ? WAKE_DEVICES[0] : null);
      if (!d) { await send(chatId, S.wakeUnknown(arg, WAKE_DEVICES.map((x) => x.name))); return true; }
      await wakeDevice(chatId, d);
      return true;
    }

    // Telegram command names may only contain [a-z0-9_]; the hyphen spellings
    // still work when typed, they just cannot be registered in the bot menu.
    case '/screen-on': case '/screen_on':
    case '/screen-off': case '/screen_off': {
      await screenMode(chatId, cmd.endsWith('on'));
      return true;
    }

    case '/offpc': {
      if (!MONITOR_SSH) { await send(chatId, S.offpcNone); return true; }
      pendingOffpc.set(chatId, Date.now() + OFFPC_CONFIRM_TTL_MS);
      await send(chatId, S.offpcConfirm(MONITOR_SSH));
      return true;
    }

    case '/boot-windows': case '/boot_windows':
    case '/boot-linux': case '/boot_linux': {
      if (!MONITOR_SSH) { await send(chatId, S.monitorNone); return true; }
      await bootSwitch(chatId, cmd.endsWith('windows'));
      return true;
    }

    default:
      return false;
  }
}

// --------------------------------------------------------- callback query ---

async function handleCallback(q) {
  // Buttons act on the conversation they were posted in, so a keyboard in one
  // topic can never change another topic's model or session.
  const chatId = keyOf(q.message.chat.id, q.message.message_thread_id);
  const data = String(q.data || '');
  const cs = chatState(chatId);
  const b = backendOf(cs);
  const as = agentState(cs);
  const ack = (text) => tg('answerCallbackQuery', { callback_query_id: q.id, text }).catch(() => {});
  const edit = (text, extra = {}) => tg('editMessageText', {
    chat_id: chatIdOf(chatId), message_id: q.message.message_id, text, ...extra,
  }).catch(() => {});

  // Approval decision
  if (/^[asd]:/.test(data)) {
    const [kind, id] = [data[0], data.slice(2)];
    const pend = pendingApprovals.get(id);
    if (!pend) { await ack(S.ackExpired); return; }
    pendingApprovals.delete(id);
    clearTimeout(pend.timer);

    let verdict, note;
    if (kind === 'a') { verdict = { decision: 'allow', reason: 'approved by the owner' }; note = S.noteAllowed; }
    else if (kind === 's') {
      grantsFor(chatId).add(pend.sig);
      verdict = { decision: 'allow', reason: `approved, and "${pend.sig}" granted for this session` };
      note = S.noteAllowedSession(S.reason(pend.sig));
    } else { verdict = { decision: 'deny', reason: 'denied by the owner' }; note = S.noteDenied; }

    pend.resolve(verdict);
    await ack(note);
    await edit(`${note}\n\n${pend.label}`);
    return;
  }

  // Wake decision
  if (data.startsWith('w:')) {
    const name = data.slice(2);
    const d = WAKE_DEVICES.find((x) => x.name === name);
    if (!d) { await ack(S.wakeNone); return; }
    await ack('…');
    await wakeDevice(chatId, d);
    return;
  }

  if (data.startsWith('A:')) {
    const id = data.slice(2);
    if (!AGENT_IDS.includes(id)) { await ack(S.ackUnknownAgent); return; }
    const nb = backends.byId[id];
    if (!backends.isInstalled(nb)) { await ack(S.ackAgentNotInstalled(nb.name)); return; }
    cs.agent = id; saveState();
    await ack(`Agent: ${nb.name}`);
    await edit(S.agentSwitched(agentSummary(cs)), agentKeyboard(cs));
    return;
  }

  if (data.startsWith('m:')) {
    const m = data.slice(2);
    if (b.models.length && !b.modelsOpen && !b.models.includes(m)) { await ack(S.ackUnknownModel); return; }
    as.model = m; saveState();
    await ack(`Model: ${m}`);
    await edit(`🤖 ${b.name} · model: ${m}`, modelKeyboard(b, m));
    return;
  }

  if (data.startsWith('e:')) {
    const e = data.slice(2);
    if (!b.efforts || !b.efforts.includes(e)) { await ack(S.ackUnknownEffort); return; }
    as.effort = e; saveState();
    await ack(`Effort: ${e}`);
    await edit(`🎚 Effort: ${e}`,
      kb([b.efforts.map((x) => ({ text: x === e ? `● ${x}` : x, callback_data: `e:${x}` }))]));
    return;
  }

  if (data.startsWith('k:')) {
    const m = data.slice(2);
    if (!MODES.includes(m)) { await ack(S.ackUnknownMode); return; }
    cs.mode = m; saveState();
    await ack(S.ackMode(m));
    await edit(S.modeExplain[m]);
    return;
  }

  if (data.startsWith('t:')) {
    const s = data.slice(2);
    if (!STREAMS.includes(s)) { await ack(S.ackUnknownStream); return; }
    cs.stream = s; saveState();
    await ack(S.ackStream(s));
    await edit(S.streamExplain[s]);
    return;
  }

  if (data.startsWith('r:')) {
    const id = data.slice(2);
    clearGrants(chatId);
    if (id === 'NEW') {
      as.sessionId = null; saveState();
      await ack(S.ackNewSession);
      await edit(S.newSessionShort);
      return;
    }
    as.sessionId = id; saveState();
    await ack(S.ackResumed);
    await edit(S.resumedInto(b.sessionLabel(id)));
    return;
  }

  // Topic hub: close / reopen / restore / forget
  if (data.startsWith('T:')) {
    const [, kind, threadRaw] = data.split(':');
    const thread = Number(threadRaw);
    const raw = chatIdOf(chatId);
    const rec = forum.get(raw, thread);
    if (!rec) { await ack(S.ackTopicGone); return; }
    const key = keyOf(raw, thread);
    try {
      if (kind === 'c') {
        const rt = running.get(key);
        if (rt && rt.child) { rt.killedByUser = true; killTree(rt.child, 'SIGTERM'); }
        await forum.close(raw, thread);
        await ack(S.ackTopicClosed);
      } else if (kind === 'o') {
        await forum.reopen(raw, thread);
        await ack(S.ackTopicReopened);
      } else if (kind === 'r') {
        // A deleted thread id is gone for good, so restoring means a NEW topic
        // wearing the old one's state — including its session id, which is what
        // makes the agent pick the conversation back up.
        const moved = await forum.restore(raw, thread);
        if (!moved) { await ack(S.ackTopicGone); return; }
        moveConversation(moved.fromKey, moved.toKey);
        const cs = chatState(moved.toKey);
        const nb = backendOf(cs);
        const sid = agentState(cs).sessionId;
        await send(moved.toKey, S.topicRestored(moved.topic.name, cs.cwd, nb.name,
          sid ? nb.sessionLabel(sid) : S.statusNewSession));
        await ack(S.ackTopicRestored);
      } else if (kind === 'x') {
        forum.forget(raw, thread);
        delete state.chats[key];
        saveState();
        await ack(S.ackTopicForgotten);
      }
    } catch (e) {
      await ack(e.message.slice(0, 190));
      return;
    }
    await sendTopicList(chatId);
    return;
  }

  if (data === 'g:clear') {
    clearGrants(chatId);
    await ack(S.ackRevoked);
    await edit(S.revokedAll);
    return;
  }

  await ack('');
}

// ------------------------------------------------------------- long poll ---

async function poll() {
  let conflicts = 0;
  for (;;) {
    let updates;
    try {
      updates = await tg('getUpdates', {
        offset: state.offset, timeout: 50,
        // edited_message matters: fixing a typo in a question you already sent
        // is the most natural thing in the world, and dropping it looks like the
        // bot ignoring you.
        allowed_updates: ['message', 'edited_message', 'callback_query'],
      }, { retries: 0 });
      conflicts = 0;
    } catch (e) {
      if (/terminated by other getUpdates/i.test(e.message)) {
        conflicts++;
        const wait = Math.min(5000 * conflicts, 30000);
        log('warn', `getUpdates conflict (#${conflicts}) — another process on the same bot? Waiting ${wait / 1000}s.`);
        await sleep(wait); continue;
      }
      log('warn', `getUpdates failed: ${e.message}`);
      await sleep(5000); continue;
    }

    for (const u of updates) {
      state.offset = u.update_id + 1;
      saveState();
      try {
        if (u.callback_query) {
          const from = String(u.callback_query.from && u.callback_query.from.id);
          const chat = String(u.callback_query.message && u.callback_query.message.chat.id);
          // Two gates: the chat must be allowed, and — if TGA_ALLOWED_USER_IDS
          // is set — the person tapping must be too. In a private chat these
          // are the same check, since there chat.id === from.id.
          if (!ALLOWED.has(chat) || !userAllowed(u.callback_query)) {
            log('warn', `Blocked callback from ${from} in ${chat}`);
            await tg('answerCallbackQuery', { callback_query_id: u.callback_query.id, text: S.ackNotAllowed }).catch(() => {});
            continue;
          }
          await handleCallback(u.callback_query);
          continue;
        }

        // An edit is just the message again, with better wording. Treat it as
        // a fresh turn rather than dropping it — silence after someone fixes a
        // typo reads as the bot ignoring them.
        const msg = u.message || u.edited_message;
        if (!msg) continue;
        const rawChat = String(msg.chat.id);
        if (!ALLOWED.has(rawChat)) {
          log('warn', `Blocked unknown chat ${rawChat}: ${String(msg.text || '').slice(0, 80)}`);
          continue;
        }
        // Dropped in silence, before anything else looks at the message: a
        // stranger must not be able to register a topic or nudge its timestamp,
        // let alone run a prompt. No reply either — nothing to probe.
        if (!userAllowed(msg)) {
          log('warn', `Blocked user ${senderId(msg) || '(not a user)'} in ${rawChat}: ${String(msg.text || '').slice(0, 80)}`);
          continue;
        }
        // A topic created by hand in the group is registered the moment
        // Telegram announces it, so /topics lists it with its real name.
        if (msg.forum_topic_created && msg.message_thread_id) {
          forum.register(rawChat, msg.message_thread_id, msg.forum_topic_created.name);
        }
        if (msg.forum_topic_closed && msg.message_thread_id) {
          const rec = forum.get(rawChat, msg.message_thread_id);
          if (rec) { rec.status = 'closed'; saveState(); }
        }
        if (msg.forum_topic_reopened && msg.message_thread_id) {
          const rec = forum.get(rawChat, msg.message_thread_id);
          if (rec) { rec.status = 'open'; saveState(); }
        }
        // Text, a caption, or nothing but attachments — all three are real
        // messages. Only a message with neither text nor anything to fetch is
        // noise (a service message, a poll, a location).
        const caption = (msg.text || msg.caption || '').trim();
        if (!caption && !media.hasMedia(msg)) continue;

        // An album arrives as several updates sharing a media_group_id. Hold
        // them briefly and deliver one prompt, or every photo starts its own
        // turn.
        if (msg.media_group_id) {
          media.collect(msg, (msgs) => {
            handleMessage(rawChat, msgs).catch((e) =>
              log('error', `album failed: ${e.stack || e.message}`));
          });
          continue;
        }
        await handleMessage(rawChat, [msg]);
      } catch (e) {
        log('error', `failed to handle update: ${e.stack || e.message}`);
      }
    }
  }
}

/**
 * One incoming message, or one album delivered together.
 *
 * Attachments are fetched before the prompt is built, so the agent is handed
 * real paths on disk rather than Telegram file ids it cannot do anything with.
 */
async function handleMessage(rawChat, msgs) {
  const msg = msgs[0];
  const chatId = keyOf(rawChat, msg.message_thread_id);
  if (isTopic(chatId) && !forum.get(rawChat, threadOf(chatId))) {
    // First message in a topic the bot never saw created — adopt it.
    forum.register(rawChat, threadOf(chatId), msg.reply_to_message
      && msg.reply_to_message.forum_topic_created
      && msg.reply_to_message.forum_topic_created.name);
  }
  // Telegram lets an admin keep posting in a closed topic, so a closed
  // one can quietly come back to life. Follow that instead of leaving a
  // 🔒 next to a topic that is plainly in use.
  const rec = isTopic(chatId) ? forum.get(rawChat, threadOf(chatId)) : null;
  if (rec && rec.status === 'closed') {
    rec.status = 'open';
    forum.reopen(rawChat, threadOf(chatId)).catch(() => {});
  }
  forum.touch(rawChat, threadOf(chatId));

  // Telegram puts an album's caption on exactly one of its messages.
  const said = msgs.map((m) => (m.text || m.caption || '').trim()).filter(Boolean).join('\n').trim();

  if (said.startsWith('/') && await handleCommand(chatId, said)) return;

  // /offpc only executes after the owner answers "ok" inside the TTL.
  if (said.toLowerCase() === 'ok' && pendingOffpc.has(chatId)) {
    const expiresAt = pendingOffpc.get(chatId);
    pendingOffpc.delete(chatId);
    if (Date.now() > expiresAt) { await send(chatId, S.offpcExpired); return; }
    await shutdownPc(chatId);
    return;
  }

  // Fetch every attachment before running anything: a half-downloaded
  // album would send the agent looking at files that are not there yet.
  const files = [];
  let attempted = 0;
  for (const m of msgs) {
    if (!media.hasMedia(m)) continue;
    attempted++;
    try {
      const f = await media.fetchOne(m);
      if (f) files.push(f);
    } catch (e) {
      await send(chatId, S.mediaFailed(media.describe(m).kind, e.message));
    }
  }
  // Every attachment failed: the caption on its own ("look at this") would send
  // the agent off to answer a question about nothing. The failure message has
  // already been delivered, so stop here.
  if (attempted && !files.length) return;

  let prompt = said;
  if (files.length) {
    const lines = files.map((f) => S.mediaLine(f.kind, f.name, f.path));
    prompt = [said || S.mediaNoCaption(files.length), '', ...lines].join('\n');
    await send(chatId, S.mediaSaved(files.length), { silent: true });
  }
  if (!prompt) return;

  const wasBusy = busy(chatId);
  enqueue({ chatId, prompt, agent: chatState(chatId).agent });
  if (wasBusy) {
    const ahead = queue.filter((j) => j.chatId === chatId).length;
    await send(chatId, S.queued(ahead), { silent: true });
  }
}

/** Publish the slash-command menu so Telegram's autocomplete matches this bot. */
async function registerCommands() {
  const commands = [...S.menuCommands, ...MONEY_MENU, ...COMMUTE_MENU, ...WAKE_MENU, ...MONITOR_MENU]
    .map(([command, description]) => ({ command, description }));
  // The default scope covers private chats and groups that have no set of their
  // own, but a client that already cached the menu for a narrower scope keeps
  // showing the old list until that scope itself is written — which is how a
  // freshly added command "works but is not suggested". Write all three.
  const scopes = [null, { type: 'all_private_chats' }, { type: 'all_group_chats' }];
  // ...and once per chat, because a per-chat scope is the only one a client is
  // guaranteed to consult: a forum supergroup can keep showing a stale menu
  // under the broad scopes for as long as it likes.
  for (const chatId of ALLOWED) scopes.push({ type: 'chat', chat_id: Number(chatId) });
  for (const scope of scopes) {
    const name = scope ? (scope.type === 'chat' ? `chat ${scope.chat_id}` : scope.type) : 'default';
    try {
      await tg('setMyCommands', scope ? { commands, scope } : { commands });
      log('info', `Commands registered (${name}): ${commands.length}`);
    } catch (e) {
      log('warn', `setMyCommands (${name}) failed: ${(e && e.message) || e}`);
    }
  }
}

// ----------------------------------------------------------------- utils ---

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }
function log(level, msg) { console.log(`[${new Date().toISOString()}] ${level.toUpperCase()} ${msg}`); }
function fatal(msg) { console.error(`FATAL ${msg}`); process.exit(1); }

process.on('SIGTERM', () => {
  for (const rt of running.values()) killTree(rt.child, 'SIGTERM');
  process.exit(0);
});
process.on('unhandledRejection', (e) => log('error', `unhandledRejection: ${(e && e.stack) || e}`));

writeClaudeSettings();
startApprovalServer();
saveState();
const inventory = AGENT_IDS.map((id) => `${id}${backends.isInstalled(backends.byId[id]) ? '' : '(missing)'}`).join(', ');
log('info', `Started. Chats: ${[...ALLOWED].join(', ')} · users: ${ALLOWED_USERS.size ? [...ALLOWED_USERS].join(', ') : 'any in those chats'} · agents: ${inventory} · default: ${DEFAULT_AGENT} · cwd: ${DEFAULT_CWD} · mode: ${DEFAULT_MODE} · guard: ${GUARD_MODE} · stream: ${DEFAULT_STREAM} · mirror: ${MIRROR_NAME} · lang: ${S.lang}`);
registerCommands();
poll();
