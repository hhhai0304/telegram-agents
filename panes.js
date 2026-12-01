'use strict';
/*
 * panes.js — /panes: what herdr is running right now, across every workspace.
 *
 * Read-only. The snapshot is `herdr api snapshot` (agents carry their pane, tab
 * and workspace ids; the labels live in sibling arrays), so this module only
 * joins the three lists and orders them for a phone screen: the focused agent
 * first, then the ones that need attention, then idle ones.
 *
 * A remote herdr that is down or too old to expose `api snapshot` throws; the
 * caller turns that into the "herdr unavailable" line instead of a silent
 * empty list, because "nothing is running" and "could not look" are different
 * answers and only one of them is reassuring.
 */
const MAX = 20;

/* Working first (it is the answer to "is it busy"), then blocked (it is the
 * answer to "is it waiting for me"), then idle. Unknown sorts last: it is what
 * herdr reports for a pane it has no agent detection for. */
const RANK = { working: 0, blocked: 1, idle: 2 };

const byAttention = (a, b) =>
  (b.focused === true) - (a.focused === true) ||
  ((RANK[a.agent_status] ?? 9) - (RANK[b.agent_status] ?? 9));

function render(snap, S) {
  if (!snap) return S.panesUnavailable('');
  const workspaces = new Map((snap.workspaces || []).map((w) => [w.workspace_id, w.label]));
  const tabs = new Map((snap.tabs || []).map((t) => [t.tab_id, t.label]));
  const agents = (snap.agents || []).slice().sort(byAttention);
  if (!agents.length) return S.panesEmpty;

  const lines = agents.slice(0, MAX).map((a) => S.paneLine({
    focused: a.focused === true,
    status: a.agent_status || 'unknown',
    agent: a.agent || 'agent',
    workspace: workspaces.get(a.workspace_id) || a.workspace_id || '?',
    tab: tabs.get(a.tab_id) || a.tab_id || '?',
  }));
  if (agents.length > MAX) lines.push(S.panesMore(agents.length - MAX));
  return [S.panesHeader(agents.length), ...lines].join('\n');
}

module.exports = { render, MAX };
