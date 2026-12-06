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
const { SEC, MIN } = require('./util');

const abandonedAfter = () => (Number(process.env.AO_ABANDON_MIN) || 90) * MIN;

function deriveState(s, now) {
  const age = now - (s.last || s.started || 0);
  const end = s.end || '';
  let state, why = '';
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
  s.state = state; s.state_why = why;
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

module.exports = { deriveState, liftParents };
