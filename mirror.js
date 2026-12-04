'use strict';
/*
 * TGA_MIRROR=hc mirrors agent turns in Core; off uses a detached process.
 * Legacy enable settings are accepted as aliases so upgrades keep mirroring.
 * The mirror is a viewer, never the result pipe.
 */
const hc = require('./hc.js');

const norm = (v) => String(v === undefined ? '' : v).trim().toLowerCase();

function pick() {
  const want = norm(process.env.TGA_MIRROR);
  if (want === 'off' || want === 'none' || want === '0' || want === 'false') return null;
  if (['hc', 'herdr-core', 'herdr'].includes(want)) return hc;
  if (norm(process.env.TGA_HERDR) === '1') return hc;
  if (hc.enabled()) return hc;
  return null;
}

// /panes reads Core even when mirroring is disabled for new turns.
function snapshot() {
  return hc.snapshot();
}

module.exports = { pick, snapshot };
