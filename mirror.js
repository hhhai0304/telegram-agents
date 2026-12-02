'use strict';
/*
 * mirror.js — which terminal core mirrors agent runs (TGA_MIRROR).
 *
 *   TGA_MIRROR=hc      herdr-core (`hc`): one named terminal per turn
 *   TGA_MIRROR=herdr   herdr: a pane in the "telegram" workspace
 *   TGA_MIRROR=off     no mirror; runs stay detached child processes
 *
 * Unset keeps the old switch: TGA_HERDR=1 -> herdr, TGA_HC=1 -> hc, else off.
 * The mirror is a viewer, never the result pipe, so a backend that is down
 * only costs the view: bot.js falls back to the detached spawn.
 *
 * The terminal names differ between the two, but the arguments a client passes
 * (bin, args, cwd, env, prompt, label) are the same, so bot.js needs no branch of
 * its own.
 */
const herdr = require('./herdr.js');
const hc = require('./hc.js');

const norm = (v) => String(v === undefined ? '' : v).trim().toLowerCase();

function pick() {
  const want = norm(process.env.TGA_MIRROR);
  if (want === 'off' || want === 'none' || want === '0' || want === 'false') return null;
  if (want === 'hc' || want === 'herdr-core') return hc;
  if (want === 'herdr') return herdr;
  if (herdr.enabled()) return herdr;
  if (hc.enabled()) return hc;
  return null;
}

/**
 * /panes: the picked backend, else hc (the default now), falling back to herdr so
 * a machine still on the TUI keeps answering. Read-only either way.
 */
async function snapshot() {
  const first = pick() || hc;
  try {
    return await first.snapshot();
  } catch (e) {
    if (first === herdr) throw e;
    return herdr.snapshot();
  }
}

module.exports = { pick, snapshot, herdr, hc };
