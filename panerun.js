'use strict';
/*
 * panerun.js — the pane-run protocol every mirror backend shares.
 *
 * A mirrored agent turn is not piped back through the bot. The pane runs a
 * generated run.sh that tees the agent's stdout into a capture file, writes
 * stderr, the exit code and the shell's pid beside it, and the bot tails those
 * files. That is what keeps a turn alive when the pane's client disconnects,
 * and what lets /stop reach the agent through the terminal rather than a pipe.
 *
 * A backend supplies only what differs: how to start a terminal (`launch`), how
 * to interrupt and kill it (`h.killPane`), and the address it ended up with.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');

const POLL_MS = 400;
// If the pane's shell dies without writing `code`, this is how long we still
// wait for the file before declaring the run dead — covers the race where the
// pid check observes the dying shell a tick before bash writes the code.
const CODE_GRACE_MS = 2500;
// A pid file that never appears means the run never reached a shell.
const START_GRACE_MS = 15000;

/** POSIX-safe single-quote. */
const shq = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;

/**
 * Where the pane itself starts. run.sh cds into the job's own cwd, so this only
 * decides what the core saves for a session restore: a terminal saved on a
 * directory that later vanished comes back as a restore error, and every client
 * that reads pane processes then keeps asking for a terminal the server no
 * longer has. A temp workdir is exactly that kind of directory, so it never
 * becomes the pane's cwd — the home directory does instead.
 */
function paneCwd(cwd) {
  const real = (p) => { try { return fs.realpathSync(p); } catch (_) { return null; } };
  const home = os.homedir();
  const dir = cwd ? real(path.resolve(String(cwd))) : null;
  if (!dir) return home;
  const tmp = real(os.tmpdir());
  if (tmp && (dir === tmp || dir.startsWith(tmp + path.sep))) return home;
  return dir;
}

function buildRunScript(h) {
  const cmd = [h.bin, ...h.args].map(shq).join(' ');
  return [
    '#!/bin/bash',
    `echo $$ > ${shq(h.files.pid)}`,
    `cd ${shq(h.cwd)} || exit 125`,
    // tee via process substitution, agent backgrounded + waited: the run's exit
    // code follows the AGENT, never the pipeline. A grandchild still holding the
    // stdout pipe keeps tee (not the turn) waiting — the orphan trap from
    // bot.js's 'close'-vs-'exit' note applies here too.
    `${cmd} < ${shq(h.files.stdin)} 2> ${shq(h.files.err)} > >(tee ${shq(h.files.out)}) &`,
    'apid=$!',
    'wait $apid',
    `printf '%s' "$?" > ${shq(h.files.code)}`,
    '',
  ].join('\n');
}

/** Read the bytes appended to `file` since `off`; returns the new offset. */
function drain(file, off, emit) {
  let st;
  try { st = fs.statSync(file); } catch (_) { return off; }
  if (st.size <= off) return off;
  try {
    const fd = fs.openSync(file, 'r');
    const buf = Buffer.alloc(st.size - off);
    fs.readSync(fd, buf, 0, buf.length, off);
    fs.closeSync(fd);
    emit(buf.toString('utf8'));
  } catch (_) {}
  return st.size;
}

const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (_) { return false; } };

const sizeOf = (file) => { try { return fs.statSync(file).size; } catch (_) { return 0; } };

/** The run directory, its files, and the flag state a backend fills in. */
function runDir(prefix, h) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  h.dir = dir;
  h.files = {
    pid: path.join(dir, 'pid'),
    out: path.join(dir, 'out'),
    err: path.join(dir, 'err'),
    code: path.join(dir, 'code'),
    stdin: path.join(dir, 'prompt.txt'),
  };
  h.done = false;
  h.interrupted = false;
  return h;
}

/**
 * A child_process-shaped EventEmitter for a run living in a terminal: phantom
 * stdin/stdout/stderr streams, 'exit'/'close'/'error', kill() — so runJob's
 * pipeline (parser feed, /stop, timeout) works unchanged. `h.killPane(signal)`
 * is the backend's own interrupt.
 */
function makeChild(h) {
  const child = new EventEmitter();
  child._pane = h;
  child.stdin = new EventEmitter();
  child.stdin.end = () => {};
  child.stdin.write = () => true;
  child.stdout = new EventEmitter();
  child.stdout.setEncoding = () => {};
  child.stderr = new EventEmitter();
  child.stderr.setEncoding = () => {};
  child.killPane = (signal) => { h.killPane(signal); return true; };
  child.kill = (signal) => child.killPane(signal);

  let offOut = 0, offErr = 0, shellPid = null, deadSince = 0;
  const startedAt = Date.now();
  const pump = () => {
    if (h.done) return;
    if (shellPid === null) {
      try { shellPid = parseInt(fs.readFileSync(h.files.pid, 'utf8').trim(), 10) || null; } catch (_) {}
      if (shellPid === null && Date.now() - startedAt > START_GRACE_MS) return finish(-1);
    }
    offOut = drain(h.files.out, offOut, (d) => child.stdout.emit('data', d));
    offErr = drain(h.files.err, offErr, (d) => child.stderr.emit('data', d));

    let codeTxt = null;
    try { codeTxt = fs.readFileSync(h.files.code, 'utf8').trim(); } catch (_) {}
    if (codeTxt !== null && codeTxt !== '') {
      // One more drain on the next line so the tail of the pipe lands first.
      offOut = drain(h.files.out, offOut, (d) => child.stdout.emit('data', d));
      offErr = drain(h.files.err, offErr, (d) => child.stderr.emit('data', d));
      const c = parseInt(codeTxt, 10);
      return finish(Number.isFinite(c) ? c : -1);
    }
    if (shellPid !== null && !alive(shellPid)) {
      if (!deadSince) deadSince = Date.now();
      if (Date.now() - deadSince > CODE_GRACE_MS) return finish(-1);
    }
  };
  const timer = setInterval(pump, POLL_MS);
  function finish(code) {
    if (h.done) return;
    h.done = true;
    clearInterval(timer);
    child.emit('exit', code);
    // 'close' trails 'exit': tee may still be flushing the agent's last bytes,
    // and a program that exits at once can get there first. Keep draining until
    // the files stop growing, then close — and never hold the turn open longer
    // than the cap.
    const cap = Date.now() + 2500;
    let lastSize = -1, stableSince = 0;
    const settle = () => {
      offOut = drain(h.files.out, offOut, (d) => child.stdout.emit('data', d));
      offErr = drain(h.files.err, offErr, (d) => child.stderr.emit('data', d));
      const size = sizeOf(h.files.out) + sizeOf(h.files.err);
      if (size !== lastSize) {
        lastSize = size;
        stableSince = Date.now();
      }
      if (Date.now() - stableSince < 400 && Date.now() < cap) return void setTimeout(settle, 150);
      child.emit('close', code);
      fs.rm(h.dir, { recursive: true, force: true }, () => {});
    };
    setTimeout(settle, 500);
  }
  return child;
}

/** Terminal name both backends accept: 1-32 of a-z 0-9 - _. */
function paneName(label) {
  const clean = String(label || 'tg').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  return (clean.slice(0, 32) || 'tg');
}

module.exports = { POLL_MS, CODE_GRACE_MS, START_GRACE_MS, shq, paneCwd, paneName,
  buildRunScript, drain, alive, runDir, makeChild };
