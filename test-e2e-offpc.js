#!/usr/bin/env node
'use strict';
/*
 * End-to-end test for /offpc: the bot must ask first, touch nothing until the
 * owner answers "ok", then force a Windows shutdown over SSH (shutdown.exe /s /f).
 *
 * Run: node test-e2e-offpc.js
 */

const http = require('http');
const os = require('os');
const fs = require('fs');
const path = require('path');
const assert = require('assert');
const { spawn } = require('child_process');

const CHAT = '424242';
let updateId = 1, msgId = 100;
const sent = [];
let done;
const finished = new Promise((r) => { done = r; });
let sshAtConfirm = null;

const msg = (text) => ({
  update_id: updateId++,
  message: {
    message_id: msgId++, chat: { id: Number(CHAT) },
    from: { id: Number(CHAT) }, text,
  },
});
const anyText = (re) => sent.some((m) => re.test(m.text || ''));

let step = 0;
let sshLog = '';

function steps() {
  return [
    { when: () => true, updates: () => [msg('/offpc')] },
    {
      when: () => anyText(/Turn off|Shut down|off PC|tắt PC/i),
      updates: () => {
        sshAtConfirm = sshLog;
        return [msg('ok')];
      },
    },
    {
      when: () => anyText(/Shutting down|Đang tắt|PC will shut|PC sẽ tắt|shutdown/i),
      updates: () => [msg('ok')],
    },
    {
      when: () => anyText(/PC is off|PC đã tắt|Đã tắt PC/i),
      updates: () => [],
    },
  ];
}

const api = http.createServer((req, res) => {
  let body = '';
  req.on('data', (d) => { body += d; });
  req.on('end', () => {
    const method = req.url.split('/').pop();
    let j = {}; try { j = JSON.parse(body || '{}'); } catch (_) {}
    const reply = (result) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, result }));
    };
    if (method === 'getUpdates') {
      const st = steps();
      if (step < st.length && st[step].when()) return reply(st[step++].updates());
      if (step < st.length) return setTimeout(() => reply([]), 50);
      if (!finished.settled) { finished.settled = true; setTimeout(done, 800); }
      return setTimeout(() => reply([]), 100);
    }
    if (method === 'sendMessage') {
      sent.push(j);
      return reply({ message_id: msgId++, chat: { id: Number(CHAT) } });
    }
    if (method === 'editMessageText' || method === 'deleteMessage' ||
        method === 'answerCallbackQuery') return reply(true);
    reply(true);
  });
});

(async () => {
  await new Promise((r) => api.listen(0, '127.0.0.1', r));
  const port = api.address().port;
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tga-offpc-'));
  const fakebin = fs.mkdtempSync(path.join(os.tmpdir(), 'tga-offpc-bin-'));
  const logPath = path.join(dataDir, 'ssh.log');
  const pingLogPath = path.join(dataDir, 'ping.log');
  const fakeSsh = path.join(fakebin, 'ssh');
  fs.writeFileSync(fakeSsh, '#!/usr/bin/env node\n' +
    "const fs=require('fs');\n" +
    "fs.appendFileSync(process.env.FAKE_SSH_LOG, JSON.stringify(process.argv.slice(2))+'\\n');\n");
  fs.chmodSync(fakeSsh, 0o755);
  const fakePing = path.join(fakebin, 'ping');
  fs.writeFileSync(fakePing, '#!/usr/bin/env node\n' +
    "const fs=require('fs');\n" +
    "fs.appendFileSync(process.env.FAKE_PING_LOG, JSON.stringify(process.argv.slice(2))+'\\n');\n" +
    'process.exit(Number(process.env.FAKE_PING_EXIT || 1));\n');
  fs.chmodSync(fakePing, 0o755);

  const bot = spawn(process.execPath, [path.join(__dirname, 'bot.js')], {
    env: {
      ...process.env,
      PATH: `${fakebin}:${process.env.PATH}`,
      TG_BOT_TOKEN: 'fake:token',
      TGA_MIRROR: 'off',
      TGA_ALLOWED_CHAT_IDS: CHAT,
      TGA_ALLOWED_USER_IDS: '',
      TGA_TELEGRAM_API: `http://127.0.0.1:${port}`,
      TGA_DATA_DIR: dataDir,
      TGA_APPROVE_PORT: String(20000 + Math.floor(Math.random() * 20000)),
      TGA_DEFAULT_CWD: dataDir,
      TGA_LANG: 'en',
      TGA_AGENTS: 'pi', TGA_AGENT: 'pi',
      TGA_PI_BIN: '/nonexistent/pi',
      TGA_MONITOR_SSH: 'pc',
      TGA_WAKE_DEVICES: 'Hai Desktop=AA:BB:CC:DD:EE:FF@192.168.50.100',
      TGA_OFFPC_POLL_MS: '50',
      TGA_OFFPC_TIMEOUT_MS: '2000',
      FAKE_SSH_LOG: logPath,
      FAKE_PING_LOG: pingLogPath,
      FAKE_PING_EXIT: '1',
      CLAUDE_TG_ALLOWED_CHAT_IDS: '', CLAUDE_TG_GUARD_MODE: '',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let botLog = '';
  bot.stdout.on('data', (d) => { botLog += d; });
  bot.stderr.on('data', (d) => { botLog += d; });

  const bail = setTimeout(() => { done(); }, 8000);
  await finished;
  clearTimeout(bail);
  bot.kill('SIGTERM');
  await new Promise((r) => setTimeout(r, 200));
  api.close();

  sshLog = fs.existsSync(logPath) ? fs.readFileSync(logPath, 'utf8').trim() : '';
  const calls = sshLog ? sshLog.split('\n').map((l) => JSON.parse(l)) : [];
  const pingLog = fs.existsSync(pingLogPath) ? fs.readFileSync(pingLogPath, 'utf8').trim() : '';
  const pings = pingLog ? pingLog.split('\n').map((l) => JSON.parse(l)) : [];

  let n = 0;
  const test = (name, fn) => {
    n++;
    try { fn(); console.log(`ok ${n} - ${name}`); }
    catch (e) { process.exitCode = 1; console.log(`not ok ${n} - ${name}\n  ${e.message}`); }
  };

  test('/offpc asks for confirmation and does not touch SSH yet', () => {
    assert.ok(anyText(/Turn off|Shut down|tắt PC/i), sent.map((m) => m.text).join('\n'));
    assert.strictEqual(sshAtConfirm, '', `SSH called before confirmation: ${sshAtConfirm}`);
  });
  test('"ok" runs a forced shutdown over SSH exactly once', () => {
    assert.strictEqual(calls.length, 1, `ssh calls: ${sshLog}`);
    assert.strictEqual(calls[0][0], 'pc');
    const cmd = calls[0][1];
    assert.ok(/shutdown(\.exe)?/i.test(cmd), cmd);
    assert.ok(/(^|\s)\/s(\s|$)/.test(cmd), cmd);
    assert.ok(/(^|\s)\/f(\s|$)/.test(cmd), cmd);
  });
  test('a second "ok" does not shut down again', () => {
    assert.strictEqual(calls.length, 1, `duplicate shutdown: ${sshLog}`);
  });
  test('after the shutdown it polls the PC and reports that it is off', () => {
    assert.ok(pings.length >= 2, `expected >= 2 pings, got ${pings.length}`);
    assert.ok(pings[0].includes('192.168.50.100'), `pinged wrong host: ${pings[0]}`);
    assert.ok(anyText(/PC is off|PC đã tắt|Đã tắt PC/i), sent.map((m) => m.text).join('\n'));
  });

  console.log(`1..${n}`);
  if (process.exitCode) {
    console.log('--- bot log ---\n' + botLog);
    console.log('--- messages ---\n' + sent.map((m) => m.text).join('\n---\n'));
  }
  fs.rmSync(dataDir, { recursive: true, force: true });
  fs.rmSync(fakebin, { recursive: true, force: true });
  process.exit(process.exitCode || 0);
})();
