'use strict';
// Tests for failure ageing (AO_FAILED_TTL_MIN), superseded runs, fresh failures, and plain trace failure reasons.
const test = require('node:test');
const assert = require('node:assert');
const { MIN, Samples } = require('../src/util');
const { deriveState, ageFailed, markSuperseded, taskFilePath, traceFailReason } = require('../src/state');
const { Collector } = require('../src/collector');

const NOW = new Date(2026, 11, 6, 14, 0, 0).getTime();

function withEnv(overrides, fn) {
  const prev = {};
  for (const k of Object.keys(overrides)) {
    prev[k] = Object.prototype.hasOwnProperty.call(process.env, k) ? process.env[k] : undefined;
    if (overrides[k] === undefined) delete process.env[k];
    else process.env[k] = overrides[k];
  }
  try {
    return fn();
  } finally {
    for (const k of Object.keys(prev)) {
      if (prev[k] === undefined) delete process.env[k];
      else process.env[k] = prev[k];
    }
  }
}

function makeSession(overrides) {
  return {
    id: 'fake:1',
    provider: 'fake',
    tool: 'FakeTool',
    kind: 'session',
    parent: null,
    name: 'FakeTool',
    role: '',
    task: 'Do work',
    cwd: '/work/proj-a',
    ws: { id: '/work/proj-a', name: 'proj-a', path: '/work/proj-a', top: '/work/proj-a', branch: 'main', git: true },
    branch: 'main',
    client: 'cli',
    user: 'Dev',
    account: '',
    started: NOW - 60 * MIN,
    last: NOW - 10 * MIN,
    steps: 2,
    model: 'claude-sonnet-5-5',
    models: {},
    tokens: { in: 100, cache: 0, out: 50 },
    end: '',
    interactive: false,
    last_action: '',
    samples: new Samples(),
    ...overrides,
  };
}

function makeCollectorWith(sessions, traces) {
  const col = new Collector({
    providers: {
      'claude-code': { enabled: false },
      antigravity: { enabled: false },
      codex: { enabled: false },
      'gemini-cli': { enabled: false },
      'claude-remote': { enabled: false },
    },
  });
  col.providers.push({
    id: 'fake',
    label: 'FakeTool',
    available: () => true,
    scan: () => sessions.map((s) => ({ ...s, samples: s.samples || new Samples() })),
    quotas: () => [],
    trace: (id) => (traces && traces[id]) || null,
  });
  return col;
}

test('fresh failure stays failed within AO_FAILED_TTL_MIN', () => {
  withEnv({ AO_FAILED_TTL_MIN: undefined, AO_ABANDON_MIN: undefined }, () => {
    const errSession = { end: 'error', last: NOW - 15 * MIN, started: NOW - 30 * MIN, interactive: false };
    deriveState(errSession, NOW);
    assert.strictEqual(errSession.state, 'failed');
    assert.strictEqual(errSession.state_why, 'last step is an error');
    assert.strictEqual(errSession.ended_badly, undefined);

    // At the exact 180 min boundary, still failed (older than TTL ages out)
    const boundary = { end: 'error', last: NOW - 180 * MIN, started: NOW - 200 * MIN, interactive: false };
    deriveState(boundary, NOW);
    assert.strictEqual(boundary.state, 'failed');
    assert.strictEqual(boundary.ended_badly, undefined);

    // Abandoned for 120 min (> 90 min abandon, <= 180 min TTL) stays failed
    const abandoned = { end: '', last: NOW - 120 * MIN, started: NOW - 140 * MIN, interactive: false };
    deriveState(abandoned, NOW);
    assert.strictEqual(abandoned.state, 'failed');
    assert.strictEqual(abandoned.state_why, 'abandoned without a final answer');
    assert.strictEqual(abandoned.ended_badly, undefined);
  });
});

test('old failed sessions age out to done with ended_badly after AO_FAILED_TTL_MIN', () => {
  withEnv({ AO_FAILED_TTL_MIN: undefined, AO_ABANDON_MIN: undefined }, () => {
    const oldErr = { end: 'error', last: NOW - 181 * MIN, started: NOW - 220 * MIN, interactive: false };
    deriveState(oldErr, NOW);
    assert.strictEqual(oldErr.state, 'done');
    assert.strictEqual(oldErr.state_why, 'ended with an error');
    assert.strictEqual(oldErr.ended_badly, true);

    const oldAbandoned = { end: '', last: NOW - 240 * MIN, started: NOW - 260 * MIN, interactive: false };
    deriveState(oldAbandoned, NOW);
    assert.strictEqual(oldAbandoned.state, 'done');
    assert.strictEqual(oldAbandoned.state_why, 'ended without a final answer');
    assert.strictEqual(oldAbandoned.ended_badly, true);

    const oldRunner = { runner: 'failed', last: NOW - 300 * MIN, started: NOW - 320 * MIN };
    deriveState(oldRunner, NOW);
    assert.strictEqual(oldRunner.state, 'done');
    assert.strictEqual(oldRunner.state_why, 'ended with an error');
    assert.strictEqual(oldRunner.ended_badly, true);
  });

  // Custom AO_FAILED_TTL_MIN is evaluated lazily
  withEnv({ AO_FAILED_TTL_MIN: '30', AO_ABANDON_MIN: undefined }, () => {
    const aged = { end: 'error', last: NOW - 35 * MIN, started: NOW - 50 * MIN };
    deriveState(aged, NOW);
    assert.strictEqual(aged.state, 'done');
    assert.strictEqual(aged.state_why, 'ended with an error');
    assert.strictEqual(aged.ended_badly, true);

    const fresh = { end: 'error', last: NOW - 20 * MIN, started: NOW - 30 * MIN };
    deriveState(fresh, NOW);
    assert.strictEqual(fresh.state, 'failed');
    assert.strictEqual(fresh.ended_badly, undefined);
  });
});

test('pre-derived failed sessions (e.g. Antigravity) age out via ageFailed and Collector', () => {
  withEnv({ AO_FAILED_TTL_MIN: undefined }, () => {
    const preAbandoned = { state: 'failed', state_why: 'abandoned: no final answer', last: NOW - 200 * MIN, started: NOW - 220 * MIN };
    ageFailed(preAbandoned, NOW);
    assert.strictEqual(preAbandoned.state, 'done');
    assert.strictEqual(preAbandoned.state_why, 'ended without a final answer');
    assert.strictEqual(preAbandoned.ended_badly, true);

    const col = makeCollectorWith([
      makeSession({ id: 'fake:old-ag', state: 'failed', state_why: 'abandoned: no final answer', last: NOW - 600 * MIN, started: NOW - 620 * MIN }),
      makeSession({ id: 'fake:fresh-ag', state: 'failed', state_why: 'last step is an error', last: NOW - 10 * MIN, started: NOW - 20 * MIN }),
    ]);
    const state = col.collect(NOW);
    const byId = new Map(state.sessions.map((s) => [s.id, s]));
    assert.strictEqual(byId.get('fake:old-ag').state, 'done');
    assert.strictEqual(byId.get('fake:old-ag').state_why, 'ended without a final answer');
    assert.strictEqual(byId.get('fake:old-ag').ended_badly, true);
    assert.strictEqual(byId.get('fake:fresh-ag').state, 'failed');
    assert.strictEqual(state.workspaces[0].failed, 1);
  });
});

test('superseded runs mark older failed session done when a newer run in the same workspace succeeded', () => {
  withEnv({ AO_FAILED_TTL_MIN: undefined }, () => {
    const wsA = { id: '/work/proj-a', name: 'proj-a', path: '/work/proj-a', top: '/work/proj-a', branch: 'main', git: true };
    const wsB = { id: '/work/proj-b', name: 'proj-b', path: '/work/proj-b', top: '/work/proj-b', branch: 'main', git: true };

    const col = makeCollectorWith([
      // Same workspace + same label -> superseded immediately even though fresh
      makeSession({ id: 'fake:old-lbl', ws: wsA, label: 'gem-coder', end: 'error', last: NOW - 25 * MIN, started: NOW - 35 * MIN }),
      makeSession({ id: 'fake:new-lbl', ws: wsA, label: 'gem-coder', end: 'final', last: NOW - 5 * MIN, started: NOW - 15 * MIN }),
      // Same workspace + different label, but same task file path -> superseded
      makeSession({ id: 'fake:old-file', ws: wsA, label: 'attempt-1', task: 'Read C:\\Work\\agy-out\\ui-fix\\TASK.md and run it', end: 'error', last: NOW - 30 * MIN, started: NOW - 40 * MIN }),
      makeSession({ id: 'fake:new-file', ws: wsA, label: 'attempt-2', task: 'Carry out C:/Work/agy-out/ui-fix/task.md', end: 'final', last: NOW - 10 * MIN, started: NOW - 20 * MIN }),
      // Different workspace with same label -> NOT superseded
      makeSession({ id: 'fake:other-ws', ws: wsB, label: 'gem-coder', end: 'error', last: NOW - 25 * MIN, started: NOW - 35 * MIN }),
      // Newer failure after an older success -> NOT superseded
      makeSession({ id: 'fake:prev-ok', ws: wsA, label: 'nightly', end: 'final', last: NOW - 50 * MIN, started: NOW - 60 * MIN }),
      makeSession({ id: 'fake:later-fail', ws: wsA, label: 'nightly', end: 'error', last: NOW - 12 * MIN, started: NOW - 20 * MIN }),
      // Newer run was canceled or ended badly -> NOT a successful replacement
      makeSession({ id: 'fake:fail-vs-cancel', ws: wsA, label: 'retry-job', end: 'error', last: NOW - 20 * MIN, started: NOW - 30 * MIN }),
      makeSession({ id: 'fake:canceled', ws: wsA, label: 'retry-job', end: 'canceled', last: NOW - 5 * MIN, started: NOW - 10 * MIN }),
    ]);

    const state = col.collect(NOW);
    const byId = new Map(state.sessions.map((s) => [s.id, s]));

    assert.strictEqual(byId.get('fake:old-lbl').state, 'done');
    assert.strictEqual(byId.get('fake:old-lbl').state_why, 'replaced by a later run');
    assert.strictEqual(byId.get('fake:old-lbl').ended_badly, true);

    assert.strictEqual(byId.get('fake:old-file').state, 'done');
    assert.strictEqual(byId.get('fake:old-file').state_why, 'replaced by a later run');
    assert.strictEqual(byId.get('fake:old-file').ended_badly, true);

    assert.strictEqual(byId.get('fake:other-ws').state, 'failed');
    assert.strictEqual(byId.get('fake:later-fail').state, 'failed');
    assert.strictEqual(byId.get('fake:fail-vs-cancel').state, 'failed');

    const projA = state.workspaces.find((w) => w.id === '/work/proj-a');
    const projB = state.workspaces.find((w) => w.id === '/work/proj-b');
    assert.strictEqual(projA.failed, 2); // later-fail + fail-vs-cancel
    assert.strictEqual(projB.failed, 1); // other-ws
  });
});

test('an aged-out ended_badly session does not count as a successful replacement for an earlier failure', () => {
  const sessions = [
    { id: 'a', workspace: '/p', label: 'job', state: 'failed', state_why: 'last step is an error', last: NOW - 50 * MIN },
    { id: 'b', workspace: '/p', label: 'job', state: 'done', state_why: 'ended with an error', ended_badly: true, last: NOW - 10 * MIN },
  ];
  markSuperseded(sessions);
  assert.strictEqual(sessions[0].state, 'failed');
});

test('taskFilePath extracts normalized Windows and POSIX markdown paths', () => {
  assert.strictEqual(
    taskFilePath('Your task is in C:\\Game Development\\agy-out\\foo\\task.md. Read it.'),
    'c:/game development/agy-out/foo/task.md'
  );
  assert.strictEqual(
    taskFilePath('Read /work/proj/tasks/TASK-UI.md and finish it'),
    '/work/proj/tasks/task-ui.md'
  );
  assert.strictEqual(taskFilePath('Fix bug in src/app.js'), '');
});

test('plain failed reason uses trace error when available and falls back otherwise', () => {
  assert.strictEqual(
    traceFailReason({
      rows: [
        { kind: 'tool', tool: 'Read', arg: 'a.js', res: 'ok' },
        { kind: 'tool', tool: 'Bash', arg: 'npm test', err: 1, res: 'AssertionError: expected 1 to equal 2\n  at line 9' },
      ],
    }),
    'Last step failed: Bash AssertionError: expected 1 to equal 2'
  );
  assert.strictEqual(traceFailReason({ rows: [{ kind: 'tool', tool: 'Read', res: 'ok' }] }), '');

  withEnv({ AO_FAILED_TTL_MIN: undefined }, () => {
    const col = makeCollectorWith(
      [
        makeSession({ id: 'fake:with-tr', label: 'has-trace', end: 'error', last: NOW - 10 * MIN, started: NOW - 20 * MIN }),
        makeSession({ id: 'fake:no-tr', label: 'no-trace', end: 'error', last: NOW - 10 * MIN, started: NOW - 20 * MIN }),
      ],
      {
        'fake:with-tr': {
          rows: [{ kind: 'tool', tool: 'run_command', err: 1, res: 'Command exited with code 1' }],
        },
        'fake:no-tr': { rows: [{ kind: 'tool', tool: 'read_file', res: 'ok' }] },
      }
    );
    const state = col.collect(NOW);
    const byId = new Map(state.sessions.map((s) => [s.id, s]));
    assert.strictEqual(byId.get('fake:with-tr').state, 'failed');
    assert.strictEqual(byId.get('fake:with-tr').state_why, 'Last step failed: run_command Command exited with code 1');
    assert.strictEqual(byId.get('fake:no-tr').state, 'failed');
    assert.strictEqual(byId.get('fake:no-tr').state_why, 'last step is an error');
  });
});
