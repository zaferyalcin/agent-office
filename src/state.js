'use strict';
// One set of state rules for every tool. Providers report what the log ends with (`end`) and the
// collector turns that plus the time since the last activity into a state. First match wins.
//
//   end: 'final'    the agent gave its final answer (a one-shot task is over)
//        'turn'     an interactive session finished its turn and waits for the person
//        'tool'     a tool call is still running
//        'error'    the last thing logged is an error
//        'canceled' the person stopped it
//        ''         anything else (mid-turn)
//   runner: optional state reported by an external job runner ('done' | 'failed' | 'stalled' | 'running')
//   live:   optional, from a running-process check: 'busy' | 'idle' (the session's process is alive)
//   gone:   optional, true when the tool tracks running processes and this session has none
//   folder_missing: set by the collector when the session's folder no longer exists
const { SEC, MIN, short, firstLine } = require('./util');

const abandonedAfter = () => (Number(process.env.AO_ABANDON_MIN) || 90) * MIN;
const failedTtl = () => {
  const n = Number(process.env.AO_FAILED_TTL_MIN);
  return (n > 0 ? n : 180) * MIN;
};

// Failed sessions older than AO_FAILED_TTL_MIN age out to finished with ended_badly so old failures
// do not keep a workspace red forever.
function ageFailed(s, now) {
  if (s.state !== 'failed') return;
  const age = now - (s.last || s.started || 0);
  if (age <= failedTtl()) return;
  const abandoned = s.end !== 'error' && /abandoned|no final answer|without a final answer/i.test(String(s.state_why || ''));
  s.state = 'done';
  s.state_why = abandoned ? 'ended without a final answer' : 'ended with an error';
  s.ended_badly = true;
}

function deriveState(s, now) {
  const age = now - (s.last || s.started || 0);
  const end = s.end || '';
  let state, why = '';
  delete s.ended_badly;
  if (s.runner === 'failed') { state = 'failed'; why = 'runner reported failed'; }
  else if (s.runner === 'stalled') { state = 'stalled'; why = 'runner reported stalled'; }
  else if (s.runner === 'done') { state = 'done'; why = 'runner reported done'; }
  else if (end === 'canceled') { state = 'done'; why = 'stopped'; }
  else if (end === 'final') { state = 'done'; why = 'final answer'; }
  else if (end === 'turn') {
    if (age <= 10 * MIN) { state = 'idle'; why = 'waiting for input'; }
    else { state = 'done'; why = 'turn finished'; }
  }
  else if (end === 'error' && age > 2 * MIN) { state = 'failed'; why = 'last step is an error'; }
  else if (age <= MIN) state = 'working';
  else if (end === 'tool' && age < 30 * MIN) { state = 'working'; why = 'tool call in progress'; }
  else if (age <= 10 * MIN) { state = 'idle'; why = 'quiet for ' + Math.round(age / SEC) + ' s'; }
  else if (age <= abandonedAfter()) { state = 'stalled'; why = 'quiet for ' + Math.round(age / MIN) + ' min'; }
  else if (s.interactive) { state = 'done'; why = 'inactive'; }
  else { state = 'failed'; why = 'abandoned without a final answer'; }
  // What is really there right now wins over what the log suggests.
  if (!s.runner) {
    if (s.live === 'busy' && state !== 'failed') { state = 'working'; why = 'process is running'; }
    else if (s.live === 'idle' && (state === 'stalled' || state === 'done' || state === 'working') && end !== 'final' && end !== 'canceled') {
      state = 'idle'; why = 'open, waiting for input';
    } else if (s.gone && (state === 'working' || state === 'idle' || state === 'stalled')) {
      state = 'done'; why = 'process closed';
    }
    if (s.folder_missing && state !== 'working' && state !== 'failed') { state = 'done'; why = 'folder no longer exists'; }
  }
  s.state = state; s.state_why = why;
  ageFailed(s, now);
}

// A parent that already answered but still has live children is waiting on them.
function liftParents(byId) {
  for (const s of byId.values()) {
    if (!s.children.length || (s.state !== 'done' && s.state !== 'idle')) continue;
    const live = s.children.map((c) => byId.get(c)).filter((c) => c && (c.state === 'working' || c.state === 'idle'));
    if (!live.length) continue;
    const working = live.some((c) => c.state === 'working');
    if (s.state === 'done' || working) {
      s.state = working ? 'working' : 'idle';
      s.state_why = 'waiting on ' + live.length + ' subagent' + (live.length > 1 ? 's' : '');
    }
  }
}

// Extracts a normalized markdown task file path from task text, or '' if none is present.
function taskFilePath(text) {
  const s = String(text || '');
  let m = /[a-zA-Z]:[\\/][^"'<>|*?\r\n:]*?\.md\b/i.exec(s);
  if (!m) {
    m = /(?:^|[\s"'(`])((?:\.\.?[\\/]|[\\/]|[\w.-]+[\\/])[^\s"'<>|*?\r\n)]*?\.md)\b/i.exec(s);
    if (m) m = [m[1]];
  }
  if (!m) return '';
  return m[0].replace(/\\/g, '/').replace(/\/+/g, '/').trim().toLowerCase();
}

function normLabel(s) {
  const lbl = String(s.label || '').trim().toLowerCase();
  if (!lbl) return '';
  if (!s.task && s.tool && lbl === String(s.tool).trim().toLowerCase()) return '';
  return lbl;
}

// If a newer session in the same workspace with the same label or task file path finished
// successfully later, mark the older failed one done with "replaced by a later run".
function markSuperseded(sessions) {
  const byLabel = new Map();
  const byFile = new Map();
  for (const s of sessions) {
    if (s.state !== 'done' || s.ended_badly) continue;
    if (s.end === 'canceled' || s.state_why === 'stopped' || s.state_why === 'canceled') continue;
    const ws = s.workspace || (s.ws ? s.ws.id : '');
    const ts = s.last || 0;
    if (!ts) continue;
    const lbl = normLabel(s);
    if (ws && lbl) {
      const k = ws + '\0' + lbl;
      if (ts > (byLabel.get(k) || 0)) byLabel.set(k, ts);
    }
    const fp = taskFilePath(s.task);
    if (fp) {
      const k = ws + '\0' + fp;
      if (ts > (byFile.get(k) || 0)) byFile.set(k, ts);
    }
  }
  for (const s of sessions) {
    if (s.state !== 'failed' && !(s.state === 'done' && s.ended_badly)) continue;
    const ws = s.workspace || (s.ws ? s.ws.id : '');
    const ts = s.last || 0;
    const lbl = normLabel(s);
    const fp = taskFilePath(s.task);
    const newerLabel = !!(ws && lbl && (byLabel.get(ws + '\0' + lbl) || 0) > ts);
    const newerFile = !!(fp && (byFile.get(ws + '\0' + fp) || 0) > ts);
    if (newerLabel || newerFile) {
      s.state = 'done';
      s.state_why = 'replaced by a later run';
      s.ended_badly = true;
    }
  }
}

// Plain failure reason from a session trace: "Last step failed: <tool> <short error>", or '' if unavailable.
function traceFailReason(tr) {
  if (!tr || !Array.isArray(tr.rows) || !tr.rows.length) return '';
  let r = null;
  for (let i = tr.rows.length - 1; i >= 0; i--) {
    if (tr.rows[i] && (tr.rows[i].err || tr.rows[i].kind === 'err')) { r = tr.rows[i]; break; }
  }
  if (!r) return '';
  const tool = r.tool && !/^(error|canceled)$/i.test(String(r.tool)) ? String(r.tool).trim() : '';
  const err = short(firstLine(r.res || r.text || ''), 100);
  if (!tool && !err) return '';
  return 'Last step failed: ' + [tool, err].filter(Boolean).join(' ');
}

module.exports = { deriveState, ageFailed, liftParents, markSuperseded, taskFilePath, traceFailReason };
