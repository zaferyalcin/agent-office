'use strict';
// Demo provider: generates a live, deterministic fictional engineering afternoon at "Ledgerline Bank".
// Pure in-memory computation from `now` — never touches the filesystem, home folder, network or external commands.
const { SEC, MIN, HOUR, DAY, cut, Samples } = require('../util');
const { quotaWindowKey, quotaWindowLabel } = require('../history');

const ROOT = '/work/ledgerline';
const TOOL_META = [
  { id: 'claude-code', label: 'Claude Code' },
  { id: 'antigravity', label: 'Antigravity' },
  { id: 'codex', label: 'Codex' },
  { id: 'gemini-cli', label: 'Gemini CLI' },
  { id: 'claude-remote', label: 'Claude (cloud)' },
];
const DEMO_PREFIXES = ['cc:', 'ag:', 'cx:', 'gc:', 'cr:'];

const PEOPLE = {
  maya: { user: 'Maya Chen', account: 'maya.chen@ledgerline.example' },
  daniel: { user: 'Daniel Okafor', account: 'daniel.okafor@ledgerline.example' },
  sofia: { user: 'Sofia Romero', account: 'sofia.romero@ledgerline.example' },
  ken: { user: 'Ken Tanaka', account: 'ken.tanaka@ledgerline.example' },
  aylin: { user: 'Aylin Demir', account: 'aylin.demir@ledgerline.example' },
};

const WORKSPACES = {
  payments: { id: ROOT + '/payments-api', name: 'payments-api', path: ROOT + '/payments-api', top: ROOT + '/payments-api', branch: 'main', git: true },
  mobile: { id: ROOT + '/mobile-app', name: 'mobile-app', path: ROOT + '/mobile-app', top: ROOT + '/mobile-app', branch: 'main', git: true },
  risk: { id: ROOT + '/risk-models', name: 'risk-models', path: ROOT + '/risk-models', top: ROOT + '/risk-models', branch: 'main', git: true },
  ledger: { id: ROOT + '/core-ledger', name: 'core-ledger', path: ROOT + '/core-ledger', top: ROOT + '/core-ledger', branch: 'main', git: true },
  infra: { id: ROOT + '/infra', name: 'infra', path: ROOT + '/infra', top: ROOT + '/infra', branch: 'main', git: true },
  compliance: { id: ROOT + '/compliance-reports', name: 'compliance-reports', path: ROOT + '/compliance-reports', top: ROOT + '/compliance-reports', branch: '', git: false },
  statements: { id: ROOT + '/old-statements', name: 'old-statements', path: ROOT + '/old-statements', top: ROOT + '/old-statements', branch: '', git: false },
};

const PAY_WAVES = [
  {
    name: 'api-docs', role: 'OpenAPI docs', model: 'claude-haiku-5-5',
    task: 'Update OpenAPI 3.1 schema for /v2/settlements/batches and refund error codes',
    files: [{ path: 'docs/openapi/settlements.yaml', op: 'edited' }, { path: 'docs/openapi/refunds.yaml', op: 'edited' }],
    actions: [
      { tool: 'Read', arg: 'docs/openapi/settlements.yaml', res: 'Loaded 418 lines of OpenAPI 3.1 specification.' },
      { tool: 'Edit', arg: 'docs/openapi/settlements.yaml', res: 'Added Idempotency-Key header and 409 conflict schema.' },
      { tool: 'Edit', arg: 'docs/openapi/refunds.yaml', res: 'Documented partial_capture_expired error code.' },
      { tool: 'Bash', arg: 'npx spectral lint docs/openapi/*.yaml', res: '0 errors, 0 warnings across 2 documents.' },
    ],
    result: 'Updated OpenAPI 3.1 specifications for settlement batches and refund errors; Spectral lint passed with 0 warnings.',
  },
  {
    name: 'openapi-diff', role: 'contract check', model: 'claude-haiku-5-5',
    task: 'Verify backward compatibility of /v2/settlements response payloads against partner SDKs',
    files: [{ path: 'docs/openapi/settlements.yaml', op: 'edited' }, { path: 'tests/contract/partner-v2.test.ts', op: 'created' }],
    actions: [
      { tool: 'Bash', arg: 'npx oasdiff breaking origin/main docs/openapi/settlements.yaml', res: 'No breaking changes detected.' },
      { tool: 'Write', arg: 'tests/contract/partner-v2.test.ts', res: 'Created 14 contract assertions.' },
      { tool: 'Bash', arg: 'npm test -- contract/partner-v2', res: '14 passed (0.8s).' },
    ],
    result: 'Confirmed zero breaking OpenAPI changes and added 14 partner contract assertions.',
  },
  {
    name: 'webhook-fuzz', role: 'retry fuzzing', model: 'claude-sonnet-5-5',
    task: 'Fuzz out-of-order ACH settlement webhook deliveries and duplicate callback bursts',
    files: [{ path: 'tests/settlement/webhook-order.test.ts', op: 'created' }],
    actions: [
      { tool: 'Read', arg: 'src/settlement/webhooks.ts', res: 'Inspected state transition guard for settled -> reversed.' },
      { tool: 'Write', arg: 'tests/settlement/webhook-order.test.ts', res: 'Added 200 randomized delivery order permutations.' },
      { tool: 'Bash', arg: 'npm test -- webhook-order', res: '200/200 permutations converged to identical ledger state.' },
    ],
    result: 'Verified webhook idempotency across 200 out-of-order delivery permutations.',
  },
  {
    name: 'audit-trail', role: 'compliance log', model: 'claude-haiku-5-5',
    task: 'Ensure structured audit events record correlation_id and operator actor on manual retries',
    files: [{ path: 'src/settlement/audit.ts', op: 'edited' }],
    actions: [
      { tool: 'Grep', arg: 'emitAuditEvent src/settlement/', res: 'Found 6 call sites across batch.ts and retry.ts.' },
      { tool: 'Edit', arg: 'src/settlement/audit.ts', res: 'Included correlation_id and retry_attempt fields.' },
      { tool: 'Bash', arg: 'npm test -- settlement/audit', res: '11 passed (0.5s).' },
    ],
    result: 'Added correlation_id and retry_attempt fields to all settlement audit events.',
  },
];

const MOB_WAVES = [
  {
    name: 'a11y-audit', role: 'accessibility', model: 'gemini-4-flash',
    task: 'Audit VoiceOver focus order and dynamic type scaling on TransferConfirm screen',
    files: [{ path: 'src/screens/TransferConfirm.tsx', op: 'edited' }],
    actions: [
      { tool: 'read_file', arg: 'src/screens/TransferConfirm.tsx', res: 'Checked accessibilityLabel and role props on 9 controls.' },
      { tool: 'edit_file', arg: 'src/screens/TransferConfirm.tsx', res: 'Grouped amount + currency into single accessible summary.' },
      { tool: 'run_command', arg: 'npm test -- TransferConfirm.a11y', res: 'All 12 accessibility assertions passed.' },
    ],
    result: 'Fixed VoiceOver focus order and dynamic font wrapping on TransferConfirm.',
  },
  {
    name: 'perf-profile', role: 'render budget', model: 'gemini-4-flash',
    task: 'Check React Native re-render counts during biometric sheet open animation',
    files: [{ path: 'src/components/BiometricSheet.tsx', op: 'edited' }],
    actions: [
      { tool: 'read_file', arg: 'src/components/BiometricSheet.tsx', res: 'Found inline style object triggering 4 extra renders.' },
      { tool: 'edit_file', arg: 'src/components/BiometricSheet.tsx', res: 'Memoized sheet styles and callback refs.' },
      { tool: 'run_command', arg: 'npm test -- BiometricSheet.perf', res: 'Frame budget steady at 60 fps (1 commit on open).' },
    ],
    result: 'Eliminated redundant re-renders in BiometricSheet; 60 fps verified.',
  },
  {
    name: 'snapshot-sync', role: 'UI snapshots', model: 'gemini-4-flash',
    task: 'Refresh dark and light theme Jest snapshots for high-value transfer sheets',
    files: [{ path: 'src/screens/__snapshots__/TransferConfirm.test.tsx.snap', op: 'edited' }],
    actions: [
      { tool: 'run_command', arg: 'npx jest -u src/screens/TransferConfirm.test.tsx', res: 'Updated 4 snapshots (iOS/Android x light/dark).' },
      { tool: 'read_file', arg: 'src/screens/__snapshots__/TransferConfirm.test.tsx.snap', res: 'Verified expected biometric prompt copy and badge layout.' },
    ],
    result: 'Updated and verified 4 platform/theme snapshots for TransferConfirm.',
  },
];

// Deterministic pseudo-variation in [0.78, 1.24] with zero randomness.
function waveFactor(seed, step) {
  const x = Math.sin(seed * 12.9898 + step * 78.233) * 43758.5453;
  return 0.78 + (x - Math.floor(x)) * 0.46;
}

function hashId(str) {
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) h = Math.imul(h ^ str.charCodeAt(i), 16777619);
  return (h >>> 0) % 10000;
}

function nextReset(anchorTs, windowMs, now) {
  if (anchorTs > now) return anchorTs;
  const steps = Math.floor((now - anchorTs) / windowMs) + 1;
  return anchorTs + steps * windowMs;
}

// Builds a monotonically growing Samples list and matching totals without floating bucket jitter.
// Pre-origin activity uses fixed coarse steps; post-origin activity uses exact `stepMs` steps,
// rolling completed minutes older than 10 min into 1-min aggregates whose sums match bit-for-bit.
function buildTimeline(seed, model, started, last, origin, stepMs, tokPerStep, now) {
  const samples = new Samples();
  const totals = { in: 0, cache: 0, out: 0 };
  const add = (ts, tin, tc, tout) => {
    totals.in += tin; totals.cache += tc; totals.out += tout;
    samples.add(ts, model, tin, tc, tout);
  };
  const stepTokens = (idx) => {
    const f = waveFactor(seed, idx);
    return [
      Math.round(tokPerStep.in * f),
      Math.round(tokPerStep.cache * f),
      Math.round(tokPerStep.out * f),
    ];
  };
  if (last < started) return { samples, totals, steps: 0 };

  const preEnd = Math.min(last, origin);
  let steps = 0;
  if (preEnd >= started) {
    const preDur = preEnd - started;
    const coarseMs = preDur > 2 * HOUR ? 5 * MIN : preDur > 35 * MIN ? 2 * MIN : MIN;
    const mult = Math.max(1, Math.round(coarseMs / stepMs));
    let idx = 0;
    for (let ts = started; ts <= preEnd; ts += coarseMs) {
      const [tin, tc, tout] = stepTokens(idx);
      const count = ts + coarseMs > preEnd ? Math.max(1, Math.round((preEnd - ts) / stepMs) || 1) : mult;
      add(ts, tin * count, tc * count, tout * count);
      steps += count;
      idx++;
    }
  }

  if (last > origin) {
    const liveStart = Math.max(origin + stepMs, started);
    const totalLiveSteps = Math.max(0, Math.floor((last - liveStart) / stepMs) + 1);
    const fineCutoff = Math.max(liveStart, Math.floor((now - 10 * MIN) / MIN) * MIN);
    let aggMin = -1, aIn = 0, aCache = 0, aOut = 0, aTs = 0;
    const flush = () => {
      if (aggMin >= 0) { add(aTs, aIn, aCache, aOut); aggMin = -1; aIn = 0; aCache = 0; aOut = 0; }
    };
    for (let k = 0; k < totalLiveSteps; k++) {
      const ts = liveStart + k * stepMs;
      const [tin, tc, tout] = stepTokens(10000 + k);
      steps++;
      if (ts < fineCutoff) {
        const m = Math.floor(ts / MIN);
        if (m !== aggMin) { flush(); aggMin = m; aTs = ts; }
        aIn += tin; aCache += tc; aOut += tout;
      } else {
        flush();
        add(ts, tin, tc, tout);
      }
    }
    flush();
  }

  return { samples, totals, steps };
}

// Static blueprint definitions for the Ledgerline Bank afternoon scenario.
function staticBlueprints() {
  return [
    // ================================================================ live checks and cloud sessions
    // Claude cloud sessions (project threads, Cowork) run their commands here but keep no transcript:
    // only the folder and command count are known, no model or tokens.
    {
      id: 'cr:compliance-thread', provider: 'claude-remote', tool: 'Claude (cloud)', kind: 'session', parent: null,
      name: 'Claude', role: '', ws: WORKSPACES.compliance, branch: '', client: 'cloud', cloud: true,
      person: PEOPLE.sofia, model: null, mode: 'working', stepSec: 9, ageMin: 22,
      tok: { in: 0, cache: 0, out: 0 },
      label: 'Cloud session working in compliance-reports',
      task: 'Cloud session working in compliance-reports',
      files: [],
      actions: [{ tool: 'Bash', arg: 'command run on this computer', res: '' }],
    },
    {
      id: 'cr:infra-cowork', provider: 'claude-remote', tool: 'Claude (cloud)', kind: 'session', parent: null,
      name: 'Claude', role: '', ws: WORKSPACES.infra, branch: '', client: 'cloud', cloud: true,
      person: PEOPLE.ken, model: null, mode: 'idle', stepSec: 12, ageMin: 40,
      tok: { in: 0, cache: 0, out: 0 },
      label: 'Cloud session working in infra',
      task: 'Cloud session working in infra',
      files: [],
      actions: [{ tool: 'Bash', arg: 'command run on this computer', res: '' }],
    },
    // its log ended mid-step, but the process is gone: the live check shows it as done
    {
      id: 'cc:ledger-closed', provider: 'claude-code', tool: 'Claude Code', kind: 'session', parent: null,
      name: 'Claude Code', role: '', ws: WORKSPACES.ledger, branch: 'fix/fx-rounding', client: 'cli',
      person: PEOPLE.daniel, model: 'claude-sonnet-5-5', mode: 'closed', stepSec: 5, ageMin: 25,
      tok: { in: 900, cache: 6400, out: 380 },
      label: 'FX rounding fix',
      task: 'Fix FX rounding drift in multi-currency journal entries',
      files: [{ path: 'src/fx/round.ts', op: 'edited' }],
      actions: [
        { tool: 'Read', arg: 'src/fx/round.ts', res: 'Found half-up rounding applied before conversion.' },
        { tool: 'Edit', arg: 'src/fx/round.ts', res: 'Moved rounding after conversion, in minor units.' },
      ],
    },
    // still open in a terminal and waiting for its person, long after its last turn
    {
      id: 'cc:risk-open', provider: 'claude-code', tool: 'Claude Code', kind: 'session', parent: null,
      name: 'Claude Code', role: '', ws: WORKSPACES.risk, branch: 'docs/model-card', client: 'cli',
      person: PEOPLE.aylin, model: 'claude-opus-5-5', mode: 'open', stepSec: 6, ageMin: 70,
      tok: { in: 700, cache: 5200, out: 340 },
      label: 'PD model card review',
      task: 'Review the PD v4 model card before the risk committee',
      files: [{ path: 'docs/model-card-pd-v4.md', op: 'edited' }],
      actions: [{ tool: 'Edit', arg: 'docs/model-card-pd-v4.md', res: 'Added calibration and fairness sections.' }],
    },
    // its folder was deleted after it ran
    {
      id: 'cc:statements-moved', provider: 'claude-code', tool: 'Claude Code', kind: 'session', parent: null,
      name: 'Claude Code', role: '', ws: WORKSPACES.statements, branch: '', client: 'cli',
      person: PEOPLE.maya, model: 'claude-haiku-5-5', mode: 'folder-gone', stepSec: 5, ageMin: 30,
      tok: { in: 400, cache: 2600, out: 160 },
      label: 'Statement PDF cleanup',
      task: 'Remove duplicate monthly statement PDFs',
      files: [],
      actions: [{ tool: 'Bash', arg: 'node scripts/dedupe-statements.js', res: 'Removed 212 duplicates.' }],
    },
    // ================================================================ payments-api (Node)
    {
      id: 'cc:pay-lead', provider: 'claude-code', tool: 'Claude Code', kind: 'session', parent: null,
      name: 'Claude Code', role: '', ws: WORKSPACES.payments, branch: 'feat/ach-batch-retry', client: 'cli',
      person: PEOPLE.maya, model: 'claude-opus-5-5', mode: 'working', stepSec: 4, ageMin: 46,
      tok: { in: 1450, cache: 11200, out: 620 },
      label: 'ACH batch settlement retry',
      task: 'Add idempotency keys and exponential backoff to nightly ACH settlement batches',
      files: [
        { path: 'src/settlement/batch.ts', op: 'edited' },
        { path: 'src/settlement/idempotency.ts', op: 'created' },
        { path: 'src/settlement/retry-policy.ts', op: 'edited' },
      ],
      subCalls: [
        { tool: 'Agent', arg: 'test-runner: Run refund and partial-capture edge case tests', child: 'cc:pay-lead/agent-tests' },
        { tool: 'Agent', arg: 'migration-check: Verify zero-downtime Postgres idempotency index', child: 'cc:pay-lead/agent-migration' },
        { tool: 'Agent', arg: 'code-reviewer: Audit settlement retry handler for duplicate debits', child: 'cc:pay-lead/agent-review' },
      ],
      actions: [
        { tool: 'Read', arg: 'src/settlement/batch.ts', res: 'Read 312 lines; batch loop lacks per-item idempotency guard.' },
        { tool: 'Write', arg: 'src/settlement/idempotency.ts', res: 'Created Postgres advisory lock + idempotency key store.' },
        { tool: 'Edit', arg: 'src/settlement/batch.ts', res: 'Wrapped ACH debit dispatch with exponential backoff + jitter.' },
        { tool: 'Bash', arg: 'npm test -- settlement/batch', res: '38 passed, 0 failed (2.4s).' },
        { tool: 'Edit', arg: 'src/settlement/retry-policy.ts', res: 'Capped retry window at 45 min with dead-letter escalation.' },
      ],
    },
    {
      id: 'cc:pay-lead/agent-tests', provider: 'claude-code', tool: 'Claude Code', kind: 'subagent', parent: 'cc:pay-lead',
      name: 'test-runner', role: 'unit tests', ws: WORKSPACES.payments, branch: 'feat/ach-batch-retry', client: 'cli',
      person: PEOPLE.maya, model: 'claude-sonnet-5-5', mode: 'working', stepSec: 4, ageMin: 31,
      tok: { in: 920, cache: 7800, out: 410 },
      label: 'test-runner',
      task: 'Run refund and partial-capture edge case tests for settlement batches',
      files: [{ path: 'tests/settlement/refunds.test.ts', op: 'edited' }],
      actions: [
        { tool: 'Read', arg: 'tests/settlement/refunds.test.ts', res: 'Loaded 18 refund test suites.' },
        { tool: 'Edit', arg: 'tests/settlement/refunds.test.ts', res: 'Added split-capture idempotency replay cases.' },
        { tool: 'Bash', arg: 'npm test -- refunds', res: '44 passed, 0 failed (3.1s).' },
        { tool: 'Bash', arg: 'npm test -- settlement/partial-capture', res: '19 passed, 0 failed (1.6s).' },
      ],
    },
    {
      id: 'cc:pay-lead/agent-migration', provider: 'claude-code', tool: 'Claude Code', kind: 'subagent', parent: 'cc:pay-lead',
      name: 'migration-check', role: 'db migration', ws: WORKSPACES.payments, branch: 'feat/ach-batch-retry', client: 'cli',
      person: PEOPLE.maya, model: 'claude-sonnet-5-5', mode: 'working', stepSec: 5, ageMin: 27,
      tok: { in: 860, cache: 6400, out: 350 },
      label: 'migration-check',
      task: 'Verify zero-downtime Postgres migration for idempotency_keys concurrent index',
      files: [{ path: 'db/migrations/20261206_idempotency_idx.sql', op: 'created' }],
      actions: [
        { tool: 'Read', arg: 'db/migrations/20261206_idempotency_idx.sql', res: 'Verified CREATE INDEX CONCURRENTLY without table lock.' },
        { tool: 'Bash', arg: 'npm run db:lint -- db/migrations/20261206_idempotency_idx.sql', res: 'squawk: 0 lock-safety violations.' },
        { tool: 'Edit', arg: 'db/migrations/20261206_idempotency_idx.sql', res: 'Added rollback DROP INDEX CONCURRENTLY IF EXISTS.' },
      ],
    },
    {
      id: 'cc:pay-lead/agent-review', provider: 'claude-code', tool: 'Claude Code', kind: 'subagent', parent: 'cc:pay-lead',
      name: 'code-reviewer', role: 'security review', ws: WORKSPACES.payments, branch: 'feat/ach-batch-retry', client: 'cli',
      person: PEOPLE.maya, model: 'claude-haiku-5-5', mode: 'working', stepSec: 5, ageMin: 22,
      tok: { in: 740, cache: 5200, out: 290 },
      label: 'code-reviewer',
      task: 'Audit settlement retry handler for duplicate debit race conditions and PII leaks',
      files: [{ path: 'src/settlement/batch.ts', op: 'edited' }],
      actions: [
        { tool: 'Grep', arg: 'acquireSettlementLock src/settlement/', res: '3 lock acquisitions checked; all release in finally.' },
        { tool: 'Read', arg: 'src/settlement/idempotency.ts', res: 'Verified SHA-256 hashing of routing + account tokens.' },
        { tool: 'Grep', arg: 'logger.info src/settlement/', res: 'Confirmed IBAN and account numbers are masked.' },
      ],
    },
    {
      id: 'cx:pay-fraud', provider: 'codex', tool: 'Codex', kind: 'session', parent: null,
      name: 'Codex', role: '', ws: WORKSPACES.payments, branch: 'fix/velocity-fraud-rule', client: 'cli',
      person: PEOPLE.aylin, model: 'gpt-5.5-codex', mode: 'working', stepSec: 4, ageMin: 42,
      tok: { in: 1320, cache: 9600, out: 540 },
      label: 'Velocity fraud-rule fix',
      task: 'Fix sliding-window velocity threshold bug for cross-border wire transfers',
      files: [
        { path: 'src/fraud/velocity.ts', op: 'edited' },
        { path: 'tests/fraud/velocity.test.ts', op: 'edited' },
      ],
      actions: [
        { tool: 'shell', arg: 'rg -n "windowMs" src/fraud/', res: 'Found off-by-one boundary check at src/fraud/velocity.ts:88.' },
        { tool: 'apply_patch', arg: 'src/fraud/velocity.ts', res: 'Switched to inclusive rolling 60-minute Redis ZRANGEBYSCORE.' },
        { tool: 'shell', arg: 'npm test -- fraud-velocity', res: '27 passed, 0 failed (1.9s).' },
        { tool: 'apply_patch', arg: 'tests/fraud/velocity.test.ts', res: 'Added UTC midnight rollover and FX conversion test cases.' },
      ],
    },
    {
      id: 'cc:pay-perm', provider: 'claude-code', tool: 'Claude Code', kind: 'session', parent: null,
      name: 'Claude Code', role: '', ws: WORKSPACES.payments, branch: 'feat/refund-webhooks', client: 'ide',
      person: PEOPLE.maya, model: 'claude-sonnet-5-5', mode: 'stall-a', stepSec: 4, ageMin: 36,
      tok: { in: 1080, cache: 8100, out: 430 },
      label: 'Refund webhook dry-run',
      task: 'Run staging dry-run for dead-letter refund webhook replay script',
      files: [{ path: 'scripts/replay-refunds.sql', op: 'edited' }],
      stalledAction: 'Bash: psql $STAGING_DB -f scripts/replay-refunds.sql --dry-run (permission prompt)',
      actions: [
        { tool: 'Read', arg: 'scripts/replay-refunds.sql', res: 'Reviewed 64-line transaction wrapped in ROLLBACK.' },
        { tool: 'Edit', arg: 'scripts/replay-refunds.sql', res: 'Added LIMIT 500 safety cap and dry-run summary SELECT.' },
        { tool: 'Bash', arg: 'psql $STAGING_DB -f scripts/replay-refunds.sql --dry-run', res: 'Dry-run matched 142 dead-letter refund webhooks; 0 conflicts.' },
      ],
    },
    {
      id: 'cx:pay-build-err', provider: 'codex', tool: 'Codex', kind: 'session', parent: null,
      name: 'Codex', role: '', ws: WORKSPACES.payments, branch: 'chore/node22-upgrade', client: 'cli',
      person: PEOPLE.aylin, model: 'gpt-5.5-codex', mode: 'failed', stepSec: 5, ageMin: 38, endedMin: 16,
      tok: { in: 1100, cache: 7200, out: 460 },
      label: 'Node 22 TypeScript upgrade',
      task: 'Upgrade payments-api build toolchain to Node 22 and TypeScript 5.8',
      files: [{ path: 'package.json', op: 'edited' }, { path: 'tsconfig.json', op: 'edited' }],
      failAction: 'shell: npm run build (TS2345 in src/iso20022/parser.ts)',
      failText: "src/iso20022/parser.ts(142,19): error TS2345: Argument of type 'string | undefined' is not assignable to parameter of type 'IsoCurrencyCode'.",
      actions: [
        { tool: 'apply_patch', arg: 'tsconfig.json', res: 'Enabled strictBuiltinIteratorReturn for TS 5.8.' },
        { tool: 'shell', arg: 'npm run build', res: 'Build failed with 1 TypeScript error in src/iso20022/parser.ts.' },
      ],
    },
    {
      id: 'cc:pay-done-1', provider: 'claude-code', tool: 'Claude Code', kind: 'session', parent: null,
      name: 'Claude Code', role: '', ws: WORKSPACES.payments, branch: 'fix/sepa-rounding', client: 'cli',
      person: PEOPLE.maya, model: 'claude-sonnet-5-5', mode: 'done', stepSec: 5, ageMin: 185, endedMin: 118,
      tok: { in: 1150, cache: 8900, out: 480 },
      label: 'SEPA cent rounding fix',
      task: 'Fix half-even rounding mismatch on multi-currency SEPA payout fees',
      files: [{ path: 'src/settlement/currency.ts', op: 'edited' }, { path: 'tests/settlement/sepa-rounding.test.ts', op: 'created' }],
      actions: [
        { tool: 'Edit', arg: 'src/settlement/currency.ts', res: 'Switched fee split to BigInt minor units with banker rounding.' },
        { tool: 'Bash', arg: 'npm test -- sepa-rounding', res: '32 passed, 0 failed.' },
      ],
      result: 'Replaced floating-point fee allocation with BigInt minor-unit banker rounding across all SEPA corridors.',
    },
    {
      id: 'cx:pay-done-2', provider: 'codex', tool: 'Codex', kind: 'session', parent: null,
      name: 'Codex', role: '', ws: WORKSPACES.payments, branch: 'chore/iso8583-fixtures', client: 'cli',
      person: PEOPLE.aylin, model: 'gpt-5.5-mini', mode: 'done', stepSec: 5, ageMin: 310, endedMin: 215,
      tok: { in: 820, cache: 5400, out: 340 },
      label: 'ISO-8583 auth fixtures',
      task: 'Generate deterministic ISO-8583 authorization and reversal test fixtures',
      files: [{ path: 'tests/fixtures/iso8583-auth.json', op: 'created' }],
      actions: [
        { tool: 'shell', arg: 'node scripts/gen-iso8583-fixtures.js', res: 'Wrote 48 deterministic card auth fixtures.' },
        { tool: 'shell', arg: 'npm test -- iso8583', res: '48 passed, 0 failed.' },
      ],
      result: 'Generated 48 deterministic ISO-8583 auth and reversal fixtures and verified parser coverage.',
    },

    // ================================================================ mobile-app (React Native)
    {
      id: 'ag:mob-lead', provider: 'antigravity', tool: 'Antigravity', kind: 'session', parent: null,
      name: 'Antigravity', role: '', ws: WORKSPACES.mobile, branch: 'feat/biometric-transfer', client: 'cli',
      person: PEOPLE.daniel, model: 'gemini-4-pro', mode: 'working', stepSec: 4, ageMin: 52,
      tok: { in: 1520, cache: 10800, out: 640 },
      label: 'Biometric transfer flow',
      task: 'Implement FaceID/TouchID confirmation sheet for transfers over $1,000',
      files: [
        { path: 'src/screens/TransferConfirm.tsx', op: 'edited' },
        { path: 'src/services/biometrics.ts', op: 'created' },
      ],
      subCalls: [
        { tool: 'invoke_subagent', arg: 'ui-components: Build accessible biometric bottom-sheet stepper', child: 'ag:mob-ui' },
        { tool: 'invoke_subagent', arg: 'detox-tests: Add iOS and Android biometric e2e mocks', child: 'ag:mob-e2e' },
      ],
      actions: [
        { tool: 'read_file', arg: 'src/screens/TransferConfirm.tsx', res: 'Inspected transfer limit guard and PIN fallback path.' },
        { tool: 'write_file', arg: 'src/services/biometrics.ts', res: 'Wrapped LocalAuthentication with hardware key attestation.' },
        { tool: 'edit_file', arg: 'src/screens/TransferConfirm.tsx', res: 'Wired BiometricSheet trigger for amounts >= $1,000.' },
        { tool: 'run_command', arg: 'npm test -- TransferConfirm', res: '22 passed, 0 failed (2.1s).' },
      ],
    },
    {
      id: 'ag:mob-ui', provider: 'antigravity', tool: 'Antigravity', kind: 'subagent', parent: 'ag:mob-lead',
      name: 'ui-components', role: 'RN layout', ws: WORKSPACES.mobile, branch: 'feat/biometric-transfer', client: 'cli',
      person: PEOPLE.daniel, model: 'gemini-4-neon-high', mode: 'working', stepSec: 4, ageMin: 34,
      tok: { in: 1120, cache: 8400, out: 510 },
      label: 'ui-components',
      task: 'Build accessible bottom-sheet stepper and haptic feedback hook for biometric auth',
      files: [{ path: 'src/components/BiometricSheet.tsx', op: 'created' }, { path: 'src/hooks/useHaptics.ts', op: 'created' }],
      actions: [
        { tool: 'write_file', arg: 'src/components/BiometricSheet.tsx', res: 'Created spring-animated bottom sheet with PIN fallback.' },
        { tool: 'edit_file', arg: 'src/components/BiometricSheet.tsx', res: 'Added reduced-motion fade fallback.' },
        { tool: 'write_file', arg: 'src/hooks/useHaptics.ts', res: 'Mapped success/warning haptic pulses for iOS and Android.' },
      ],
    },
    {
      id: 'ag:mob-e2e', provider: 'antigravity', tool: 'Antigravity', kind: 'subagent', parent: 'ag:mob-lead',
      name: 'detox-tests', role: 'e2e tests', ws: WORKSPACES.mobile, branch: 'feat/biometric-transfer', client: 'cli',
      person: PEOPLE.daniel, model: 'gemini-4-flash', mode: 'working', stepSec: 5, ageMin: 25,
      tok: { in: 840, cache: 5900, out: 360 },
      label: 'detox-tests',
      task: 'Add Detox biometric prompt mocks for iOS Simulator and Android emulator',
      files: [{ path: 'e2e/transfer-biometric.e2e.ts', op: 'created' }],
      actions: [
        { tool: 'write_file', arg: 'e2e/transfer-biometric.e2e.ts', res: 'Added FaceID match, cancel, and lockout fallback flows.' },
        { tool: 'run_command', arg: 'npx detox test e2e/transfer-biometric.e2e.ts', res: '6/6 Detox scenarios green on iOS 18 simulator.' },
      ],
    },
    {
      id: 'gc:mob-i18n', provider: 'gemini-cli', tool: 'Gemini CLI', kind: 'session', parent: null,
      name: 'Gemini CLI', role: '', ws: WORKSPACES.mobile, branch: 'feat/i18n-eu-launch', client: 'cli',
      person: PEOPLE.daniel, model: 'gemini-4-flash', mode: 'working', stepSec: 4, ageMin: 64,
      tok: { in: 1180, cache: 7600, out: 590 },
      label: 'EU locale translations',
      task: 'Translate onboarding and card-freeze strings into DE, FR, ES and TR locales',
      files: [
        { path: 'locales/de/cards.json', op: 'edited' },
        { path: 'locales/fr/cards.json', op: 'edited' },
        { path: 'locales/tr/cards.json', op: 'edited' },
      ],
      actions: [
        { tool: 'read_file', arg: 'locales/en/cards.json', res: 'Loaded 128 source keys with ICU plural rules.' },
        { tool: 'write_file', arg: 'locales/de/cards.json', res: 'Translated 128 keys; checked formal Sie register.' },
        { tool: 'write_file', arg: 'locales/tr/cards.json', res: 'Translated 128 keys; verified Turkish dotted/dotless I.' },
        { tool: 'run_command', arg: 'npm run i18n:verify', res: '0 missing keys, 0 ICU syntax errors across 5 locales.' },
      ],
    },
    {
      id: 'cc:mob-push', provider: 'claude-code', tool: 'Claude Code', kind: 'session', parent: null,
      name: 'Claude Code', role: '', ws: WORKSPACES.mobile, branch: 'fix/ios-push-badge', client: 'ide',
      person: PEOPLE.maya, model: 'claude-sonnet-5-5', mode: 'idle', stepSec: 5, ageMin: 44,
      tok: { in: 940, cache: 6800, out: 380 },
      label: 'iOS push badge counter',
      task: 'Reconcile unread transaction notification badge count on foreground resume',
      files: [{ path: 'ios/Ledgerline/NotificationService.swift', op: 'edited' }],
      actions: [
        { tool: 'Read', arg: 'ios/Ledgerline/NotificationService.swift', res: 'Found shared AppGroup UserDefaults counter drift.' },
        { tool: 'Edit', arg: 'ios/Ledgerline/NotificationService.swift', res: 'Synced badge count from server unread_count payload.' },
      ],
      idleAnswer: 'Updated NotificationService.swift to sync the badge from unread_count. Should we also clear stale badges on sign-out?',
    },
    {
      id: 'ag:mob-done-1', provider: 'antigravity', tool: 'Antigravity', kind: 'session', parent: null,
      name: 'Antigravity', role: '', ws: WORKSPACES.mobile, branch: 'fix/offline-cache', client: 'cli',
      person: PEOPLE.daniel, model: 'gemini-4-pro', mode: 'done', stepSec: 5, ageMin: 210, endedMin: 112,
      tok: { in: 1240, cache: 8800, out: 510 },
      label: 'Offline balance cache',
      task: 'Encrypt cached account balances in MMKV when device locks',
      files: [{ path: 'src/storage/secureCache.ts', op: 'edited' }],
      actions: [
        { tool: 'edit_file', arg: 'src/storage/secureCache.ts', res: 'Rotated MMKV encryption key via Keychain/Keystore.' },
        { tool: 'run_command', arg: 'npm test -- secureCache', res: '18 passed, 0 failed.' },
      ],
      result: 'Enabled Keychain-backed MMKV encryption and automatic memory wipe on background lock.',
    },
    {
      id: 'gc:mob-done-2', provider: 'gemini-cli', tool: 'Gemini CLI', kind: 'session', parent: null,
      name: 'Gemini CLI', role: '', ws: WORKSPACES.mobile, branch: 'chore/svg-icons', client: 'cli',
      person: PEOPLE.daniel, model: 'gemini-4-flash', mode: 'done', stepSec: 5, ageMin: 340, endedMin: 235,
      tok: { in: 780, cache: 4900, out: 310 },
      label: 'Bank icon sprite cleanup',
      task: 'Optimize 42 payment method SVG icons and strip unused clip masks',
      files: [{ path: 'assets/icons/payments/index.ts', op: 'edited' }],
      actions: [
        { tool: 'run_command', arg: 'npx svgo -f assets/icons/payments', res: 'Reduced total SVG bundle size by 41% (68 KB -> 40 KB).' },
      ],
      result: 'Optimized 42 payment SVGs and reduced mobile icon bundle by 41%.',
    },

    // ================================================================ risk-models (Python)
    {
      id: 'cc:risk-backtest', provider: 'claude-code', tool: 'Claude Code', kind: 'session', parent: null,
      name: 'Claude Code', role: '', ws: WORKSPACES.risk, branch: 'exp/pd-v4-calibration', client: 'cli',
      person: PEOPLE.sofia, model: 'claude-opus-5-5', mode: 'working', stepSec: 4, ageMin: 165,
      tok: { in: 1620, cache: 13400, out: 680 },
      label: 'PD v4 backtest pipeline',
      task: 'Run 36-month probability-of-default calibration and PSI drift report on SMB cohorts',
      files: [
        { path: 'models/pd.py', op: 'edited' },
        { path: 'pipelines/backtest_v4.py', op: 'edited' },
        { path: 'reports/pd_v4_psi.json', op: 'created' },
      ],
      subCalls: [
        { tool: 'Agent', arg: 'feature-store: Compute 90-day cashflow volatility features', child: 'cc:risk-backtest/agent-features' },
      ],
      actions: [
        { tool: 'read_file', arg: 'models/pd.py', res: 'Checked isotonic calibration spline knots and monotonicity.' },
        { tool: 'Edit', arg: 'models/pd.py', res: 'Pinned regularization C=0.45 for thin-file SMB segments.' },
        { tool: 'Bash', arg: 'python pipelines/backtest_v4.py --months 36 --out reports/pd_v4_psi.json', res: 'AUC 0.842, KS 0.518, PSI 0.041 (within green threshold).' },
        { tool: 'Bash', arg: 'pytest tests/test_pd_calibration.py', res: '29 passed in 4.6s.' },
      ],
    },
    {
      id: 'cc:risk-backtest/agent-features', provider: 'claude-code', tool: 'Claude Code', kind: 'subagent', parent: 'cc:risk-backtest',
      name: 'feature-store', role: 'feature eng', ws: WORKSPACES.risk, branch: 'exp/pd-v4-calibration', client: 'cli',
      person: PEOPLE.sofia, model: 'claude-sonnet-5-5', mode: 'working', stepSec: 5, ageMin: 58,
      tok: { in: 980, cache: 7400, out: 390 },
      label: 'feature-store',
      task: 'Compute 90-day cashflow volatility features from anonymized ledger snapshots',
      files: [{ path: 'features/cashflow.py', op: 'edited' }],
      actions: [
        { tool: 'Edit', arg: 'features/cashflow.py', res: 'Added rolling 90d inflow-to-outflow ratio with winsorization.' },
        { tool: 'Bash', arg: 'pytest tests/test_cashflow_features.py', res: '16 passed in 1.8s.' },
      ],
    },
    {
      id: 'gc:risk-explain', provider: 'gemini-cli', tool: 'Gemini CLI', kind: 'session', parent: null,
      name: 'Gemini CLI', role: '', ws: WORKSPACES.risk, branch: 'feat/shap-adverse-action', client: 'cli',
      person: PEOPLE.sofia, model: 'gemini-4-pro', mode: 'idle', stepSec: 5, ageMin: 48,
      tok: { in: 1120, cache: 7900, out: 470 },
      label: 'SHAP adverse-action codes',
      task: 'Map top-4 SHAP feature attributions to Reg-B adverse action reason codes',
      files: [{ path: 'explainability/reason_codes.py', op: 'edited' }],
      actions: [
        { tool: 'read_file', arg: 'explainability/reason_codes.py', res: 'Reviewed 24 compliance-approved adverse action templates.' },
        { tool: 'write_file', arg: 'explainability/reason_codes.py', res: 'Mapped cashflow volatility and utilization buckets to codes R12/R19.' },
      ],
      idleAnswer: 'Mapped all 24 SHAP feature buckets to Reg-B reason codes. Please confirm whether thin-file applicants should use code R04 or R08 as fallback.',
    },
    {
      id: 'cx:risk-sql', provider: 'codex', tool: 'Codex', kind: 'session', parent: null,
      name: 'Codex', role: '', ws: WORKSPACES.risk, branch: 'fix/vintage-cohort-sql', client: 'cli',
      person: PEOPLE.sofia, model: 'gpt-5.5-codex', mode: 'working', stepSec: 4, ageMin: 76,
      tok: { in: 1210, cache: 8800, out: 490 },
      label: 'Vintage cohort SQL fix',
      task: 'Eliminate lookahead bias in delinquency cohort DuckDB extraction query',
      files: [{ path: 'sql/vintage_cohorts.sql', op: 'edited' }, { path: 'tests/test_cohorts.py', op: 'edited' }],
      actions: [
        { tool: 'apply_patch', arg: 'sql/vintage_cohorts.sql', res: 'Bounded feature join to snapshot_at <= origination_ts.' },
        { tool: 'shell', arg: 'python -m pytest tests/test_cohorts.py', res: '21 passed; 0 future-leak assertions triggered.' },
      ],
    },
    {
      id: 'ag:risk-notebook', provider: 'antigravity', tool: 'Antigravity', kind: 'session', parent: null,
      name: 'Antigravity', role: '', ws: WORKSPACES.risk, branch: 'exp/credit-limit-sim', client: 'runner',
      person: PEOPLE.sofia, model: 'gemini-4-neon-high', mode: 'working', stepSec: 4, ageMin: 98,
      tok: { in: 1380, cache: 9400, out: 580 },
      label: 'Credit limit Monte Carlo',
      task: 'Simulate tail-loss distribution across 50k synthetic SME credit line scenarios',
      files: [{ path: 'jobs/monte_carlo.py', op: 'edited' }, { path: 'reports/tail_loss_p99.csv', op: 'created' }],
      actions: [
        { tool: 'read_file', arg: 'jobs/monte_carlo.py', res: 'Verified vectorized NumPy copula correlation matrix.' },
        { tool: 'run_command', arg: 'python jobs/monte_carlo.py --scenarios 50000', res: 'VaR(99.5%): 3.12% of exposure; completed in 11.4s.' },
        { tool: 'edit_file', arg: 'jobs/monte_carlo.py', res: 'Added macro stress shock (+250 bps rate scenario).' },
      ],
    },
    {
      id: 'cc:risk-done-1', provider: 'claude-code', tool: 'Claude Code', kind: 'session', parent: null,
      name: 'Claude Code', role: '', ws: WORKSPACES.risk, branch: 'chore/pydantic-v2', client: 'cli',
      person: PEOPLE.sofia, model: 'claude-sonnet-5-5', mode: 'done', stepSec: 5, ageMin: 235, endedMin: 145,
      tok: { in: 1020, cache: 7600, out: 410 },
      label: 'Scoring schema Pydantic v2',
      task: 'Migrate credit scoring request and response validators to Pydantic v2',
      files: [{ path: 'api/schemas.py', op: 'edited' }],
      actions: [
        { tool: 'Edit', arg: 'api/schemas.py', res: 'Replaced @validator with @field_validator and ConfigDict.' },
        { tool: 'Bash', arg: 'pytest tests/test_schemas.py', res: '34 passed in 0.9s.' },
      ],
      result: 'Migrated all scoring API schemas to Pydantic v2; validation latency dropped 2.8x.',
    },
    {
      id: 'gc:risk-done-2', provider: 'gemini-cli', tool: 'Gemini CLI', kind: 'session', parent: null,
      name: 'Gemini CLI', role: '', ws: WORKSPACES.risk, branch: 'docs/model-card-v4', client: 'cli',
      person: PEOPLE.sofia, model: 'gemini-4-flash', mode: 'done', stepSec: 5, ageMin: 350, endedMin: 252,
      tok: { in: 890, cache: 5600, out: 420 },
      label: 'Model risk card draft',
      task: 'Generate SR 11-7 validation summary tables for Credit Committee review',
      files: [{ path: 'docs/model-cards/pd-v4.md', op: 'created' }],
      actions: [
        { tool: 'write_file', arg: 'docs/model-cards/pd-v4.md', res: 'Generated governance tables, lift charts, and drift bounds.' },
      ],
      result: 'Drafted SR 11-7 model card for PD v4 with calibration and segment stability tables.',
    },

    // ================================================================ core-ledger (Go, 3-level subagent tree)
    {
      id: 'cc:led-root', provider: 'claude-code', tool: 'Claude Code', kind: 'session', parent: null,
      name: 'Claude Code', role: '', ws: WORKSPACES.ledger, branch: 'feat/double-entry-sharding', client: 'cli',
      person: PEOPLE.ken, model: 'claude-opus-5-5', mode: 'waiting-parent', stepSec: 5, ageMin: 62,
      tok: { in: 1580, cache: 12600, out: 640 },
      label: 'Double-entry journal sharding',
      task: 'Partition append-only double-entry journal by tenant shard with strict serializability',
      files: [{ path: 'internal/journal/shard_router.go', op: 'created' }],
      subCalls: [
        { tool: 'Agent', arg: 'posting-engine: Implement shard-aware journal writer', child: 'cc:led-root/agent-posting' },
        { tool: 'Agent', arg: 'p99-bench: Profile WAL fsync batching under 15k TPS', child: 'cc:led-root/agent-bench' },
      ],
      actions: [
        { tool: 'Read', arg: 'internal/journal/ledger.go', res: 'Mapped global mutex contention across tenant postings.' },
        { tool: 'Write', arg: 'internal/journal/shard_router.go', res: 'Implemented consistent-hash tenant shard router.' },
      ],
    },
    {
      id: 'cc:led-root/agent-posting', provider: 'claude-code', tool: 'Claude Code', kind: 'subagent', parent: 'cc:led-root',
      name: 'posting-engine', role: 'Go core', ws: WORKSPACES.ledger, branch: 'feat/double-entry-sharding', client: 'cli',
      person: PEOPLE.ken, model: 'claude-sonnet-5-5', mode: 'working', stepSec: 4, ageMin: 48,
      tok: { in: 1120, cache: 8900, out: 480 },
      label: 'posting-engine',
      task: 'Implement shard-aware journal writer and balanced-entry invariant checks',
      files: [{ path: 'internal/journal/writer.go', op: 'edited' }, { path: 'internal/journal/balance.go', op: 'edited' }],
      subCalls: [
        { tool: 'Agent', arg: 'invariant-fuzzer: Fuzz concurrent multi-currency zero-sum invariant', child: 'cc:led-root/agent-posting-fuzz' },
      ],
      actions: [
        { tool: 'Edit', arg: 'internal/journal/writer.go', res: 'Added per-shard WAL append channel with ordered sequence IDs.' },
        { tool: 'Edit', arg: 'internal/journal/balance.go', res: 'Enforced sum(debits) == sum(credits) per currency pre-commit.' },
        { tool: 'Bash', arg: 'go test -race ./internal/journal/...', res: 'ok ledgerline/core-ledger/internal/journal 1.94s.' },
      ],
    },
    {
      id: 'cc:led-root/agent-posting-fuzz', provider: 'claude-code', tool: 'Claude Code', kind: 'subagent', parent: 'cc:led-root/agent-posting',
      name: 'invariant-fuzzer', role: 'Go fuzzing', ws: WORKSPACES.ledger, branch: 'feat/double-entry-sharding', client: 'cli',
      person: PEOPLE.ken, model: 'claude-haiku-5-5', mode: 'working', stepSec: 3, ageMin: 24,
      tok: { in: 690, cache: 4800, out: 270 },
      label: 'invariant-fuzzer',
      task: 'Fuzz concurrent multi-currency transfers to verify zero-sum ledger invariant',
      files: [{ path: 'internal/journal/fuzz_test.go', op: 'created' }],
      actions: [
        { tool: 'Write', arg: 'internal/journal/fuzz_test.go', res: 'Created FuzzZeroSum with 16 concurrent goroutine workers.' },
        { tool: 'Bash', arg: 'go test -fuzz=FuzzZeroSum -fuzztime=20s ./internal/journal/...', res: '184,220 execs, 0 invariant violations.' },
        { tool: 'Edit', arg: 'internal/journal/fuzz_test.go', res: 'Added crash-recovery replay step between transfer batches.' },
      ],
    },
    {
      id: 'cc:led-root/agent-bench', provider: 'claude-code', tool: 'Claude Code', kind: 'subagent', parent: 'cc:led-root',
      name: 'p99-bench', role: 'benchmarks', ws: WORKSPACES.ledger, branch: 'feat/double-entry-sharding', client: 'cli',
      person: PEOPLE.ken, model: 'claude-sonnet-5-5', mode: 'working', stepSec: 5, ageMin: 35,
      tok: { in: 910, cache: 6700, out: 360 },
      label: 'p99-bench',
      task: 'Profile WAL fsync batching latency under 15k TPS synthetic posting load',
      files: [{ path: 'internal/wal/bench_test.go', op: 'edited' }],
      actions: [
        { tool: 'Bash', arg: 'go test -bench=BenchmarkCommitWAL -benchmem ./internal/wal', res: '17,420 ops/s, p99=2.3ms, 0 allocs/op on hot path.' },
        { tool: 'Edit', arg: 'internal/wal/bench_test.go', res: 'Added 8-shard vs 16-shard comparative benchmark table.' },
      ],
    },
    {
      id: 'cc:led-done-1', provider: 'claude-code', tool: 'Claude Code', kind: 'session', parent: null,
      name: 'Claude Code', role: '', ws: WORKSPACES.ledger, branch: 'fix/wal-crc32', client: 'cli',
      person: PEOPLE.ken, model: 'claude-sonnet-5-5', mode: 'done', stepSec: 5, ageMin: 205, endedMin: 126,
      tok: { in: 1080, cache: 8200, out: 430 },
      label: 'WAL CRC32 checksum fix',
      task: 'Fix torn-tail recovery checksum validation on ledger WAL segment rollover',
      files: [{ path: 'internal/wal/recovery.go', op: 'edited' }],
      actions: [
        { tool: 'Edit', arg: 'internal/wal/recovery.go', res: 'Truncated partial frame cleanly when CRC32 mismatch hits EOF.' },
        { tool: 'Bash', arg: 'go test ./internal/wal/...', res: 'ok ledgerline/core-ledger/internal/wal 0.88s.' },
      ],
      result: 'Fixed torn-tail WAL recovery and added power-loss truncation tests.',
    },
    {
      id: 'cx:led-done-2', provider: 'codex', tool: 'Codex', kind: 'session', parent: null,
      name: 'Codex', role: '', ws: WORKSPACES.ledger, branch: 'chore/grpc-balance-proto', client: 'cli',
      person: PEOPLE.ken, model: 'gpt-5.5-codex', mode: 'done', stepSec: 5, ageMin: 345, endedMin: 228,
      tok: { in: 960, cache: 6800, out: 390 },
      label: 'gRPC balance query protos',
      task: 'Regenerate Go protobuf stubs for AccountBalanceSnapshot RPC',
      files: [{ path: 'proto/ledger/v2/balance.proto', op: 'edited' }],
      actions: [
        { tool: 'shell', arg: 'buf generate proto/ledger/v2', res: 'Generated Go gRPC stubs with zero lint warnings.' },
        { tool: 'shell', arg: 'go test ./api/grpc/...', res: 'ok ledgerline/core-ledger/api/grpc 0.62s.' },
      ],
      result: 'Updated AccountBalanceSnapshot proto and regenerated gRPC server stubs.',
    },

    // ================================================================ infra (Terraform / Kubernetes)
    {
      id: 'cc:inf-deploy', provider: 'claude-code', tool: 'Claude Code', kind: 'session', parent: null,
      name: 'Claude Code', role: '', ws: WORKSPACES.infra, branch: 'release/eu-west-eks-1.32', client: 'cli',
      person: PEOPLE.aylin, model: 'claude-opus-5-5', mode: 'stall-b', stepSec: 4, ageMin: 54,
      tok: { in: 1410, cache: 10900, out: 570 },
      label: 'EKS 1.32 blue-green plan',
      task: 'Prepare Terraform plan and Helm values for zero-downtime eu-west EKS 1.32 rollout',
      files: [
        { path: 'terraform/eu-west/eks.tf', op: 'edited' },
        { path: 'helm/payments-api/values-prod.yaml', op: 'edited' },
      ],
      stalledAction: 'Bash: terraform apply -target=module.settlement_eks (permission prompt)',
      actions: [
        { tool: 'Edit', arg: 'terraform/eu-west/eks.tf', res: 'Bumped cluster_version to 1.32 with blue-green nodegroup.' },
        { tool: 'Bash', arg: 'terraform plan -out=eu-west.tfplan terraform/eu-west', res: 'Plan: 4 to add, 2 to change, 0 to destroy.' },
        { tool: 'Edit', arg: 'helm/payments-api/values-prod.yaml', res: 'Set PodDisruptionBudget minAvailable: 80%.' },
        { tool: 'Bash', arg: 'helm template payments-api helm/payments-api | kubeconform -strict', res: 'All 19 Kubernetes manifests valid for 1.32.' },
      ],
    },
    {
      id: 'cx:inf-netpol', provider: 'codex', tool: 'Codex', kind: 'session', parent: null,
      name: 'Codex', role: '', ws: WORKSPACES.infra, branch: 'sec/pci-network-policy', client: 'cli',
      person: PEOPLE.aylin, model: 'gpt-5.5-codex', mode: 'working', stepSec: 4, ageMin: 49,
      tok: { in: 1040, cache: 7500, out: 430 },
      label: 'PCI-DSS egress policies',
      task: 'Tighten Cilium egress network policies around payments-api cardholder namespace',
      files: [{ path: 'k8s/cilium/payments-egress.yaml', op: 'edited' }],
      actions: [
        { tool: 'apply_patch', arg: 'k8s/cilium/payments-egress.yaml', res: 'Restricted FQDN egress to SWIFT and card network endpoints.' },
        { tool: 'shell', arg: 'kubectl diff -f k8s/cilium/payments-egress.yaml', res: '1 CiliumNetworkPolicy diff ready for staging.' },
        { tool: 'shell', arg: 'cilium connectivity test --test to-fqdns --dry-run', res: 'Policy graph validated: 0 unintended allow rules.' },
      ],
    },
    {
      id: 'cc:inf-done-recent', provider: 'claude-code', tool: 'Claude Code', kind: 'session', parent: null,
      name: 'Claude Code', role: '', ws: WORKSPACES.infra, branch: 'chore/prometheus-alerts', client: 'cli',
      person: PEOPLE.ken, model: 'claude-haiku-5-5', mode: 'done', stepSec: 5, ageMin: 84, endedMin: 32,
      tok: { in: 720, cache: 5100, out: 290 },
      label: 'Settlement lag alert rules',
      task: 'Add Prometheus SLO burn-rate alerts for ACH settlement queue lag',
      files: [{ path: 'monitoring/alerts/settlement-slo.yaml', op: 'created' }],
      actions: [
        { tool: 'Write', arg: 'monitoring/alerts/settlement-slo.yaml', res: 'Added 5m/1h multi-window SLO burn-rate rules.' },
        { tool: 'Bash', arg: 'promtool test rules monitoring/alerts/settlement-slo-test.yaml', res: 'SUCCESS: 6 alert test cases passed.' },
      ],
      result: 'Added ACH settlement SLO burn-rate alerts and verified with promtool.',
    },
    {
      id: 'gc:inf-done-1', provider: 'gemini-cli', tool: 'Gemini CLI', kind: 'session', parent: null,
      name: 'Gemini CLI', role: '', ws: WORKSPACES.infra, branch: 'chore/rds-param-audit', client: 'cli',
      person: PEOPLE.aylin, model: 'gemini-4-flash', mode: 'done', stepSec: 5, ageMin: 268, endedMin: 174,
      tok: { in: 840, cache: 5300, out: 340 },
      label: 'RDS parameter group audit',
      task: 'Compare production vs staging Postgres 17 parameter groups for drift',
      files: [{ path: 'docs/runbooks/rds-pg17-diff.md', op: 'created' }],
      actions: [
        { tool: 'write_file', arg: 'docs/runbooks/rds-pg17-diff.md', res: 'Documented 3 drifted work_mem and checkpoint settings.' },
      ],
      result: 'Flagged 3 Postgres 17 parameter differences between staging and production.',
    },
    {
      id: 'cc:inf-done-2', provider: 'claude-code', tool: 'Claude Code', kind: 'session', parent: null,
      name: 'Claude Code', role: '', ws: WORKSPACES.infra, branch: 'fix/cert-manager-issuer', client: 'cli',
      person: PEOPLE.aylin, model: 'claude-sonnet-5-5', mode: 'done', stepSec: 5, ageMin: 348, endedMin: 274,
      tok: { in: 980, cache: 7100, out: 390 },
      label: 'mTLS issuer rotation',
      task: 'Automate internal mTLS root CA staging rotation in cert-manager',
      files: [{ path: 'k8s/cert-manager/internal-ca.yaml', op: 'edited' }],
      actions: [
        { tool: 'Edit', arg: 'k8s/cert-manager/internal-ca.yaml', res: 'Enabled 30-day rotationBefore and Vault PKI backend.' },
      ],
      result: 'Configured automated 30-day mTLS CA rotation in cert-manager.',
    },
  ];
}

// Templates for the 6 preceding local calendar days so weekly charts and daily reports
// show busy weekdays across all projects/vendors and quiet weekend days.
const WEEKDAY_TEMPLATES = [
  {
    slug: 'sepa-instant', provider: 'claude-code', tool: 'Claude Code', ws: WORKSPACES.payments,
    branch: 'feat/instant-sepa', person: PEOPLE.maya, model: 'claude-opus-5-5',
    startH: 9, startM: 25, durMin: 95, tok: { in: 1900, cache: 16200, out: 820 },
    label: 'SEPA Instant settlement rail',
    task: 'Implement SEPA Instant 10-second timeout circuit breaker and fallback queue',
    files: [{ path: 'src/settlement/sepa-instant.ts', op: 'created' }],
    actions: [{ tool: 'Bash', arg: 'npm test -- sepa-instant', res: '52 passed, 0 failed.' }],
    result: 'Delivered SEPA Instant circuit breaker with automatic fallback routing.',
    sub: {
      name: 'sepa-tests', role: 'integration tests', model: 'claude-sonnet-5-5',
      durMin: 42, tok: { in: 880, cache: 6900, out: 360 },
      task: 'Add SEPA Instant timeout and replay integration tests',
      files: [{ path: 'tests/settlement/sepa-instant.test.ts', op: 'created' }],
      actions: [{ tool: 'Bash', arg: 'npm test -- sepa-instant', res: '52 passed, 0 failed.' }],
      result: 'Verified SEPA Instant fallback routing across 52 integration cases.',
    },
  },
  {
    slug: 'reconcile-cli', provider: 'codex', tool: 'Codex', ws: WORKSPACES.ledger,
    branch: 'feat/reconciliation-cli', person: PEOPLE.ken, model: 'gpt-5.5-codex',
    startH: 10, startM: 40, durMin: 82, tok: { in: 1650, cache: 13100, out: 710 },
    label: 'Daily reconciliation CLI',
    task: 'Build Go CLI to reconcile clearinghouse settlement files against core-ledger',
    files: [{ path: 'cmd/reconcile/main.go', op: 'created' }],
    actions: [{ tool: 'shell', arg: 'go test ./cmd/reconcile/...', res: 'ok ledgerline/core-ledger/cmd/reconcile 1.1s.' }],
    result: 'Shipped daily clearinghouse reconciliation CLI with mismatch CSV export.',
  },
  {
    slug: 'virtual-cards', provider: 'antigravity', tool: 'Antigravity', ws: WORKSPACES.mobile,
    branch: 'feat/virtual-cards', person: PEOPLE.daniel, model: 'gemini-4-pro',
    startH: 13, startM: 15, durMin: 88, tok: { in: 1740, cache: 14200, out: 740 },
    label: 'Single-use virtual cards',
    task: 'Add single-use virtual card issuance and Apple Wallet provisioning flow',
    files: [{ path: 'src/screens/VirtualCard.tsx', op: 'created' }],
    actions: [{ tool: 'run_command', arg: 'npm test -- VirtualCard', res: '31 passed, 0 failed.' }],
    result: 'Completed single-use virtual card creation and Wallet pass provisioning.',
  },
  {
    slug: 'pd-drift', provider: 'claude-code', tool: 'Claude Code', ws: WORKSPACES.risk,
    branch: 'feat/psi-monitoring', person: PEOPLE.sofia, model: 'claude-sonnet-5-5',
    startH: 15, startM: 5, durMin: 74, tok: { in: 1420, cache: 11400, out: 580 },
    label: 'PSI drift alert job',
    task: 'Compute weekly population stability index drift across SMB lending cohorts',
    files: [{ path: 'pipelines/psi_weekly.py', op: 'created' }],
    actions: [{ tool: 'Bash', arg: 'pytest tests/test_psi_weekly.py', res: '24 passed in 2.2s.' }],
    result: 'Added automated PSI drift monitor with Slack threshold alerts.',
  },
  {
    slug: 'kms-rotation', provider: 'gemini-cli', tool: 'Gemini CLI', ws: WORKSPACES.infra,
    branch: 'sec/kms-key-policy', person: PEOPLE.aylin, model: 'gemini-4-flash',
    startH: 16, startM: 20, durMin: 58, tok: { in: 1080, cache: 7800, out: 460 },
    label: 'KMS envelope key rotation',
    task: 'Audit Terraform KMS key policies and enable annual automatic key rotation',
    files: [{ path: 'terraform/eu-west/kms.tf', op: 'edited' }],
    actions: [{ tool: 'run_command', arg: 'terraform validate terraform/eu-west', res: 'Success! Configuration is valid.' }],
    result: 'Enabled annual KMS key rotation and locked down decrypt principals.',
  },
  {
    slug: 'wire-limits', provider: 'codex', tool: 'Codex', ws: WORKSPACES.payments,
    branch: 'feat/swift-wire-caps', person: PEOPLE.aylin, model: 'gpt-5.5-codex',
    startH: 11, startM: 10, durMin: 78, tok: { in: 1480, cache: 10900, out: 620 },
    label: 'SWIFT wire corridor caps',
    task: 'Enforce per-corridor daily wire transfer caps and compliance hold hooks',
    files: [{ path: 'src/wires/corridor-caps.ts', op: 'created' }],
    actions: [{ tool: 'shell', arg: 'npm test -- corridor-caps', res: '36 passed, 0 failed.' }],
    result: 'Implemented corridor wire caps with automatic compliance queue escalation.',
  },
  {
    slug: 'ledger-snap', provider: 'claude-code', tool: 'Claude Code', ws: WORKSPACES.ledger,
    branch: 'perf/snapshot-compaction', person: PEOPLE.ken, model: 'claude-opus-5-5',
    startH: 14, startM: 10, durMin: 86, tok: { in: 1720, cache: 13800, out: 690 },
    label: 'WAL snapshot compaction',
    task: 'Compact hourly account balance snapshots to cut cold-start replay by 70%',
    files: [{ path: 'internal/wal/compact.go', op: 'edited' }],
    actions: [{ tool: 'Bash', arg: 'go test -race ./internal/wal/...', res: 'ok ledgerline/core-ledger/internal/wal 2.4s.' }],
    result: 'Cut ledger cold-start replay time by 73% with verified snapshot compaction.',
  },
  {
    slug: 'fraud-features', provider: 'antigravity', tool: 'Antigravity', ws: WORKSPACES.risk,
    branch: 'feat/device-graph', person: PEOPLE.sofia, model: 'gemini-4-neon-high',
    startH: 10, startM: 5, durMin: 70, tok: { in: 1360, cache: 9900, out: 570 },
    label: 'Device fingerprint graph',
    task: 'Extract shared-device velocity features for account-takeover scoring model',
    files: [{ path: 'features/device_graph.py', op: 'created' }],
    actions: [{ tool: 'run_command', arg: 'pytest tests/test_device_graph.py', res: '19 passed in 1.5s.' }],
    result: 'Added shared-device velocity features with zero PII stored in feature store.',
  },
];

const WEEKEND_TEMPLATES = [
  {
    slug: 'oncall-runbook', provider: 'claude-code', tool: 'Claude Code', ws: WORKSPACES.infra,
    branch: 'docs/weekend-oncall', person: PEOPLE.aylin, model: 'claude-haiku-5-5',
    startH: 11, startM: 20, durMin: 28, tok: { in: 540, cache: 3800, out: 220 },
    label: 'On-call runbook check',
    task: 'Verify weekend pager escalation runbooks and staging alert silence windows',
    files: [{ path: 'docs/runbooks/oncall-escalation.md', op: 'edited' }],
    actions: [{ tool: 'Edit', arg: 'docs/runbooks/oncall-escalation.md', res: 'Updated EU holiday escalation schedule.' }],
    result: 'Updated weekend on-call runbook and verified PagerDuty routing table.',
  },
  {
    slug: 'mobile-lint', provider: 'gemini-cli', tool: 'Gemini CLI', ws: WORKSPACES.mobile,
    branch: 'chore/deps-audit', person: PEOPLE.daniel, model: 'gemini-4-flash',
    startH: 15, startM: 10, durMin: 24, tok: { in: 480, cache: 3200, out: 190 },
    label: 'Dependency advisory check',
    task: 'Review weekly npm audit report and pin patched transitive packages',
    files: [{ path: 'package-lock.json', op: 'edited' }],
    actions: [{ tool: 'run_command', arg: 'npm audit --omit=dev', res: 'found 0 vulnerabilities.' }],
    result: 'Cleared 2 low-severity transitive advisories with zero breaking changes.',
  },
];

const PREFIX_BY_PROV = { 'claude-code': 'cc:', antigravity: 'ag:', codex: 'cx:', 'gemini-cli': 'gc:' };

class DemoProvider {
  constructor(cfg) {
    this.cfg = cfg || {};
    this.id = 'demo';
    this.label = 'Demo (Ledgerline Bank)';
    this.origin = typeof this.cfg.origin === 'number' ? this.cfg.origin : null;
    this.lastNow = null;
    this.byId = new Map();
    this.blueprints = staticBlueprints();
  }

  available() { return true; }

  handles(id) {
    if (typeof id !== 'string') return false;
    return DEMO_PREFIXES.some((p) => id.startsWith(p));
  }

  ensureOrigin(now) {
    if (this.origin == null) this.origin = Math.floor(now / HOUR) * HOUR;
    return this.origin;
  }

  providersInfo(sessions) {
    const counts = {};
    for (const s of sessions) counts[s.provider] = (counts[s.provider] || 0) + 1;
    return TOOL_META.map((t) => ({
      id: t.id,
      label: t.label,
      available: true,
      sessions: counts[t.id] || 0,
      error: null,
    }));
  }

  buildRotatingWaveSpecs(now, origin) {
    const out = [];
    const elapsed = Math.max(0, now - origin);

    // payments-api rotating subagent (every 75 s one finishes and a new one starts)
    const PAY_PERIOD = 75 * SEC;
    const payPhase = Math.floor(elapsed / PAY_PERIOD);
    const makePayWave = (phase, isActive) => {
      const tpl = PAY_WAVES[((phase % PAY_WAVES.length) + PAY_WAVES.length) % PAY_WAVES.length];
      const wStart = origin + phase * PAY_PERIOD;
      const wEnd = wStart + PAY_PERIOD;
      return {
        id: 'cc:pay-lead/agent-wave-' + phase,
        provider: 'claude-code', tool: 'Claude Code', kind: 'subagent', parent: 'cc:pay-lead',
        name: tpl.name, role: tpl.role, ws: WORKSPACES.payments, branch: 'feat/ach-batch-retry', client: 'cli',
        person: PEOPLE.maya, model: tpl.model, mode: isActive ? 'wave-active' : 'wave-done',
        stepSec: 4, startedAt: wStart, endedAt: isActive ? null : wEnd,
        tok: { in: 680, cache: 4900, out: 280 },
        label: tpl.name, task: tpl.task, files: tpl.files, actions: tpl.actions, result: tpl.result,
      };
    };
    out.push(makePayWave(payPhase, true));
    out.push(makePayWave(payPhase - 1, false));

    // mobile-app rotating subagent (every 85 s, staggered by 35 s)
    const MOB_PERIOD = 85 * SEC;
    const mobShifted = elapsed + 35 * SEC;
    const mobPhase = Math.floor(mobShifted / MOB_PERIOD);
    const makeMobWave = (phase, isActive) => {
      const tpl = MOB_WAVES[((phase % MOB_WAVES.length) + MOB_WAVES.length) % MOB_WAVES.length];
      const wStart = origin + phase * MOB_PERIOD - 35 * SEC;
      const wEnd = wStart + MOB_PERIOD;
      return {
        id: 'ag:mob-wave-' + phase,
        provider: 'antigravity', tool: 'Antigravity', kind: 'subagent', parent: 'ag:mob-lead',
        name: tpl.name, role: tpl.role, ws: WORKSPACES.mobile, branch: 'feat/biometric-transfer', client: 'cli',
        person: PEOPLE.daniel, model: tpl.model, mode: isActive ? 'wave-active' : 'wave-done',
        stepSec: 4, startedAt: wStart, endedAt: isActive ? null : wEnd,
        tok: { in: 720, cache: 5100, out: 310 },
        label: tpl.name, task: tpl.task, files: tpl.files, actions: tpl.actions, result: tpl.result,
      };
    };
    out.push(makeMobWave(mobPhase, true));
    out.push(makeMobWave(mobPhase - 1, false));

    return out;
  }

  materialize(spec, now, origin) {
    const elapsed = Math.max(0, now - origin);
    const STALL_PERIOD = 110 * SEC;
    const stallIdx = Math.floor(elapsed / STALL_PERIOD);
    const stallPhase = stallIdx % 2;
    const stallStart = origin + stallIdx * STALL_PERIOD;

    const stepMs = (spec.stepSec || 4) * SEC;
    const seed = hashId(spec.id);
    const started = spec.startedAt != null ? spec.startedAt : origin - (spec.ageMin || 30) * MIN;

    let effMode = spec.mode;
    if (spec.mode === 'stall-a') effMode = stallPhase === 0 ? 'stalled' : 'working';
    else if (spec.mode === 'stall-b') effMode = stallPhase === 1 ? 'stalled' : 'working';

    let last, end, lastAction;
    const actions = spec.actions || [];
    const pickAction = (idx) => {
      if (!actions.length) return '';
      const a = actions[((idx % actions.length) + actions.length) % actions.length];
      return a.tool + (a.arg ? ': ' + a.arg : '');
    };

    if (effMode === 'working' || effMode === 'wave-active') {
      const n = Math.max(0, Math.floor((now - started) / stepMs));
      last = Math.min(now, started + n * stepMs);
      end = 'tool';
      lastAction = pickAction(n);
    } else if (effMode === 'waiting-parent') {
      // Root orchestrator in core-ledger: turn ended recently while its 3-level subagent tree works,
      // so Collector's liftParents() elevates it to "working (waiting on N subagents)".
      const cycle = Math.floor(elapsed / (4 * MIN));
      last = origin + cycle * (4 * MIN) - 2 * MIN;
      end = 'turn';
      lastAction = spec.subCalls && spec.subCalls.length ? spec.subCalls[0].tool + ': ' + spec.subCalls[0].arg : pickAction(0);
    } else if (effMode === 'idle') {
      const cycle = Math.floor(elapsed / (4 * MIN));
      last = origin + cycle * (4 * MIN) - 3 * MIN;
      end = 'turn';
      lastAction = pickAction(actions.length - 1);
    } else if (effMode === 'stalled') {
      last = stallStart - 14 * MIN;
      end = '';
      lastAction = spec.stalledAction || pickAction(actions.length - 1);
    } else if (effMode === 'closed') {
      // log ended mid-step a few minutes ago; the session's process has since closed
      last = now - 4 * MIN;
      end = 'tool';
      lastAction = pickAction(actions.length - 1);
    } else if (effMode === 'open') {
      last = origin - 50 * MIN;
      end = 'turn';
      lastAction = pickAction(actions.length - 1);
    } else if (effMode === 'folder-gone') {
      last = now - 6 * MIN;
      end = '';
      lastAction = pickAction(actions.length - 1);
    } else if (effMode === 'failed') {
      last = origin - (spec.endedMin || 16) * MIN;
      end = 'error';
      lastAction = spec.failAction || pickAction(actions.length - 1);
    } else {
      // 'done' or 'wave-done'
      last = spec.endedAt != null ? spec.endedAt : origin - (spec.endedMin || 90) * MIN;
      end = spec.kind === 'subagent' ? 'final' : 'turn';
      lastAction = pickAction(actions.length - 1);
    }

    if (last < started) last = started;

    const tl = buildTimeline(seed, spec.model, started, last, origin, stepMs, spec.tok, now);
    const models = {};
    models[spec.model] = { in: tl.totals.in, cache: tl.totals.cache, out: tl.totals.out };

    const session = {
      id: spec.id,
      provider: spec.provider,
      tool: spec.tool,
      kind: spec.kind,
      parent: spec.parent || null,
      name: spec.name,
      role: spec.role || '',
      label: spec.label || spec.name,
      task: spec.task,
      cwd: spec.ws.path,
      ws: { ...spec.ws, branch: spec.branch || spec.ws.branch },
      branch: spec.branch || '',
      client: spec.client || 'cli',
      user: spec.person ? spec.person.user : '',
      account: spec.person ? spec.person.account : '',
      started,
      last,
      steps: Math.max(1, tl.steps),
      model: spec.model,
      models,
      tokens: tl.totals,
      end,
      interactive: spec.kind === 'session',
      last_action: lastAction,
      partial: false,
      n_files: (spec.files || []).length,
      samples: tl.samples,
    };
    // what the live checks would report for these sessions
    if (effMode === 'closed') session.gone = true;
    if (effMode === 'open') session.live = 'idle';
    if (effMode === 'folder-gone') session.folder_missing = true;
    if (spec.cloud) {
      session.model = null; session.models = {}; session.tokens = { in: 0, cache: 0, out: 0 }; session.samples = new Samples();
      session.steps = Math.max(1, Math.floor((last - started) / stepMs));
    }

    return { session, spec, effMode, started, last, stepMs, seed };
  }

  buildWeekHistorySpecs(origin) {
    const out = [];
    const base = new Date(origin);
    const y = base.getFullYear(), m = base.getMonth(), date = base.getDate();
    for (let d = 1; d <= 6; d++) {
      const dayDate = new Date(y, m, date - d);
      const dow = dayDate.getDay();
      const isWeekend = dow === 0 || dow === 6;
      const count = isWeekend ? 1 : 4;
      const pool = isWeekend ? WEEKEND_TEMPLATES : WEEKDAY_TEMPLATES;
      const scale = isWeekend ? 0.65 : (0.82 + ((d * 17) % 5) * 0.11);
      for (let k = 0; k < count; k++) {
        const tpl = pool[(d * 3 + k) % pool.length];
        const prefix = PREFIX_BY_PROV[tpl.provider] || 'cc:';
        const id = prefix + 'week-d' + d + '-' + k + '-' + tpl.slug;
        const startedAt = new Date(y, m, date - d, tpl.startH, tpl.startM, 0).getTime();
        const durMs = Math.round(tpl.durMin * scale) * MIN;
        const endedAt = Math.min(origin - 2 * HOUR, startedAt + durMs);
        if (endedAt <= startedAt) continue;
        // past days stand for a whole team's day, so they sit in the same range as today in the weekly charts
        const boost = scale * (isWeekend ? 1.6 : 3.8);
        const tok = {
          in: Math.round(tpl.tok.in * boost),
          cache: Math.round(tpl.tok.cache * boost),
          out: Math.round(tpl.tok.out * boost),
        };
        out.push({
          id,
          provider: tpl.provider,
          tool: tpl.tool,
          kind: 'session',
          parent: null,
          name: tpl.tool,
          role: '',
          ws: tpl.ws,
          branch: tpl.branch,
          client: 'cli',
          person: tpl.person,
          model: tpl.model,
          mode: 'done',
          stepSec: 5,
          startedAt,
          endedAt,
          tok,
          label: tpl.label,
          task: tpl.task,
          files: tpl.files,
          actions: tpl.actions,
          result: tpl.result,
        });
        if (tpl.sub && !isWeekend) {
          const subStart = startedAt + 12 * MIN;
          const subEnd = Math.min(endedAt, subStart + tpl.sub.durMin * MIN);
          if (subEnd > subStart) {
            out.push({
              id: id + '/sub-' + tpl.sub.name,
              provider: tpl.provider,
              tool: tpl.tool,
              kind: 'subagent',
              parent: id,
              name: tpl.sub.name,
              role: tpl.sub.role,
              ws: tpl.ws,
              branch: tpl.branch,
              client: 'cli',
              person: tpl.person,
              model: tpl.sub.model,
              mode: 'done',
              stepSec: 5,
              startedAt: subStart,
              endedAt: subEnd,
              tok: tpl.sub.tok,
              label: tpl.sub.name,
              task: tpl.sub.task,
              files: tpl.sub.files,
              actions: tpl.sub.actions,
              result: tpl.sub.result,
            });
          }
        }
      }
    }
    return out;
  }

  scan(now, windowMs) {
    const origin = this.ensureOrigin(now);
    this.lastNow = now;
    const from = now - (windowMs || 8 * DAY);
    const allSpecs = [...this.blueprints, ...this.buildWeekHistorySpecs(origin), ...this.buildRotatingWaveSpecs(now, origin)];
    const out = [];
    this.byId = new Map();
    for (const spec of allSpecs) {
      const built = this.materialize(spec, now, origin);
      if (built.last < from) continue;
      built.session.samples.prune(now - 8 * DAY);
      this.byId.set(spec.id, built);
      out.push(built.session);
    }
    return out;
  }

  quotas(now) {
    const origin = this.ensureOrigin(now);
    const elapsedH = Math.max(0, now - origin) / HOUR;

    const drain = (base, perHour, resetAt, windowMs) => {
      const winStart = resetAt - windowMs;
      const inWinH = Math.max(0, now - Math.max(origin, winStart)) / HOUR;
      const raw = base - inWinH * perHour;
      return Math.max(2, Math.min(98, Math.round(raw * 100) / 100));
    };

    const cc5h = nextReset(origin + 1 * HOUR + 20 * MIN, 5 * HOUR, now);
    const ccWk = nextReset(origin + 3 * DAY + 7 * HOUR + 15 * MIN, 7 * DAY, now);
    const cx5h = nextReset(origin + 2 * HOUR + 18 * MIN, 5 * HOUR, now);
    const cxWk = nextReset(origin + 4 * DAY + 11 * HOUR + 30 * MIN, 7 * DAY, now);
    const ag5h = nextReset(origin + 4 * HOUR + 5 * MIN, 5 * HOUR, now);
    const agWk = nextReset(origin + 5 * DAY + 2 * HOUR + 45 * MIN, 7 * DAY, now);

    // Slight week drain over elapsedH so both windows tick down slowly and deterministically.
    const wkDrain = (base, perHour) => Math.max(8, Math.min(98, Math.round((base - elapsedH * perHour) * 100) / 100));

    return [
      {
        id: 'claude-code:org-ledgerline-team',
        tool: 'Claude Code',
        label: 'Claude subscription',
        account: 'platform-team@ledgerline.example',
        vendors: ['anthropic'],
        windows: [
          { window: '5h', label: null, left_pct: drain(7.8, 3.6, cc5h, 5 * HOUR), resets_at: cc5h },
          { window: 'week', label: null, left_pct: wkDrain(71, 1.8), resets_at: ccWk },
        ],
        checked: now,
        error: null,
        optin: false,
      },
      {
        id: 'claude-code:org-maya-personal',
        tool: 'Claude Code',
        label: 'Claude subscription',
        account: PEOPLE.maya.account,
        vendors: ['anthropic'],
        windows: [
          { window: '5h', label: null, left_pct: drain(64, 4.2, cc5h, 5 * HOUR), resets_at: cc5h },
          { window: 'week', label: null, left_pct: wkDrain(88, 0.6), resets_at: nextReset(origin + 5 * DAY + 9 * HOUR, 7 * DAY, now) },
        ],
        checked: now - 6 * MIN,
        error: null,
        optin: false,
      },
      {
        id: 'codex',
        tool: 'Codex',
        label: 'ChatGPT plan (Codex)',
        vendors: ['openai'],
        windows: [
          { window: '5h', label: null, left_pct: drain(78, 10.8, cx5h, 5 * HOUR), resets_at: cx5h, note: null },
          { window: 'week', label: null, left_pct: wkDrain(82, 1.2), resets_at: cxWk, note: null },
        ],
        checked: now,
      },
      {
        id: 'antigravity:Gemini 4:' + PEOPLE.ken.account,
        tool: 'Antigravity',
        label: 'Gemini 4',
        account: PEOPLE.ken.account,
        shared: false,
        vendors: ['google'],
        checked: now,
        windows: [
          { window: '5h', label: null, left_pct: drain(58, 12.6, ag5h, 5 * HOUR), resets_at: ag5h, note: null },
          { window: 'week', label: null, left_pct: wkDrain(76, 1.5), resets_at: agWk, note: null },
        ],
      },
      {
        id: 'antigravity:Gemini 4:' + PEOPLE.aylin.account,
        tool: 'Antigravity',
        label: 'Gemini 4',
        account: PEOPLE.aylin.account,
        shared: false,
        stale: true,
        vendors: ['google'],
        checked: now - 2 * HOUR - 10 * MIN,
        windows: [
          { window: '5h', label: null, left_pct: 41, resets_at: ag5h, note: null },
          { window: 'week', label: null, left_pct: 67, resets_at: agWk, note: null },
        ],
      },
    ];
  }

  // Deterministic 7-day quota history for demo mode: 5h windows sawtooth on reset, weekly windows decay slowly.
  quotaHistory(now) {
    const cards = this.quotas(now);
    const step = 30 * MIN;
    const from = now - 7 * DAY;
    const firstTs = Math.ceil(from / step) * step;
    const out = [];

    for (const q of cards) {
      const seenInCard = new Set();
      for (const w of q.windows || []) {
        if (w.left_pct == null) continue;
        const key = quotaWindowKey(q, w, seenInCard);
        seenInCard.add(key);
        const label = quotaWindowLabel(q, w);
        const seed = hashId(key);
        const points = [];
        const is5h = w.window === '5h';
        const winMs = is5h ? 5 * HOUR : 7 * DAY;
        const resetAt = w.resets_at || (now + winMs);
        const curStart = resetAt - winMs;
        const curSpan = Math.max(1, now - curStart);

        for (let t = firstTs; t < now; t += step) {
          let pct;
          if (is5h) {
            if (t >= curStart) {
              const frac = Math.max(0, Math.min(1, (t - curStart) / curSpan));
              pct = 100 - (100 - w.left_pct) * frac;
            } else {
              const cycleIdx = Math.floor((t - curStart) / winMs);
              const pos = ((t - curStart) % winMs + winMs) % winMs;
              const frac = pos / winMs;
              const mid = new Date(curStart + (cycleIdx + 0.5) * winMs);
              const dow = mid.getDay(), hr = mid.getHours();
              const wf = (waveFactor(seed, cycleIdx) - 0.78) / 0.46; // [0, 1]
              const drainAmt = (dow === 0 || dow === 6)
                ? (16 + wf * 22)
                : (hr < 8 || hr >= 21 ? (12 + wf * 18) : (48 + wf * 42));
              pct = 100 - drainAmt * frac;
            }
          } else {
            if (t >= curStart) {
              const frac = Math.max(0, Math.min(1, (t - curStart) / curSpan));
              const ripple = Math.sin(frac * Math.PI * 6) * 1.4;
              pct = 100 - (100 - w.left_pct) * frac + ripple * (1 - frac);
            } else {
              const prevStart = curStart - winMs;
              const frac = Math.max(0, Math.min(1, (t - prevStart) / winMs));
              const prevFloor = 18 + (seed % 16);
              pct = 100 - (100 - prevFloor) * frac;
            }
          }
          points.push([t, Math.max(2, Math.min(100, Math.round(pct * 10) / 10))]);
        }
        points.push([now, w.left_pct]);
        out.push({ key, label, points });
      }
    }
    return out;
  }

  buildRows(built) {
    const { spec, effMode, started, last, stepMs, seed } = built;
    const rows = [{ ts: started, kind: 'in', tool: 'prompt', text: spec.task }];
    const actions = spec.actions || [];
    const subs = spec.subCalls || [];

    // Include subagent delegation rows near the beginning of a lead session's trace.
    subs.forEach((sc, idx) => {
      const ts = Math.min(last, started + (idx + 1) * 2000);
      rows.push({
        ts,
        kind: 'sub',
        tool: sc.tool,
        arg: sc.arg,
        child: sc.child,
        model: spec.model,
        tin: spec.tok.in,
        tc: spec.tok.cache,
        tout: Math.round(spec.tok.out * 0.6),
        dur: 650,
        res: 'Subagent started.',
      });
    });

    const totalSteps = Math.max(1, Math.floor((last - started) / stepMs) + 1);
    const shownCount = Math.min(totalSteps, 45);
    const startIdx = totalSteps - shownCount;
    for (let i = startIdx; i < totalSteps; i++) {
      const a = actions.length ? actions[i % actions.length] : { tool: 'Read', arg: spec.ws.path, res: 'OK' };
      const ts = Math.min(last, started + i * stepMs);
      const f = waveFactor(seed, i);
      const isLast = i === totalSteps - 1;
      const row = {
        ts,
        kind: 'tool',
        tool: a.tool,
        arg: a.arg,
        model: spec.model,
        tin: Math.round(spec.tok.in * f),
        tc: Math.round(spec.tok.cache * f),
        tout: Math.round(spec.tok.out * f),
        dur: Math.round(320 + (f - 0.78) * 2400),
        res: a.res,
      };
      if (isLast && (effMode === 'working' || effMode === 'wave-active')) {
        row.running = 1;
      }
      rows.push(row);
    }

    if (effMode === 'stalled') {
      rows.push({
        ts: last,
        kind: 'tool',
        tool: 'Bash',
        arg: (spec.stalledAction || '').replace(/^Bash:\s*/, ''),
        model: spec.model,
        running: 1,
        res: 'Waiting for permission approval from operator.',
      });
    } else if (effMode === 'failed') {
      rows.push({
        ts: last,
        kind: 'tool',
        tool: 'shell',
        arg: 'npm run build',
        model: spec.model,
        dur: 4120,
        err: 1,
        res: spec.failText || 'Build exited with status 1.',
      });
    } else if (effMode === 'idle') {
      rows.push({
        ts: last,
        kind: 'answer',
        tool: 'text',
        model: spec.model,
        text: spec.idleAnswer || 'Ready for your review and next instruction.',
      });
    } else if (effMode === 'done' || effMode === 'wave-done') {
      rows.push({
        ts: last,
        kind: 'answer',
        tool: 'text',
        model: spec.model,
        text: spec.result || 'Task completed.',
      });
    }

    return { rows, total: rows.length + startIdx };
  }

  trace(id, limit, nowOpt) {
    const now = typeof nowOpt === 'number' ? nowOpt : (this.lastNow || Date.now());
    if (!this.byId.size || nowOpt !== undefined) this.scan(now, 8 * DAY);
    const built = this.byId.get(id);
    if (!built) return null;
    const { rows, total } = this.buildRows(built);
    const outRows = limit === 'all' ? rows : rows.slice(-(Number(limit) || 30));
    const result = built.effMode === 'done' || built.effMode === 'wave-done'
      ? cut(built.spec.result || 'Task completed.', 6000)
      : built.effMode === 'idle'
        ? cut(built.spec.idleAnswer || '', 6000)
        : null;
    return {
      rows: outRows,
      total,
      partial: false,
      task_full: built.spec.task,
      result,
      files: (built.spec.files || []).map((f) => ({ path: f.path, op: f.op })),
      commands: [],
      messages: [],
    };
  }

  expand(id, i) {
    const now = this.lastNow || Date.now();
    if (!this.byId.size) this.scan(now, 8 * DAY);
    const built = this.byId.get(id);
    if (!built) return null;
    const { rows } = this.buildRows(built);
    const idx = Number(i);
    if (!Number.isInteger(idx) || idx < 0 || idx >= rows.length) return null;
    const r = rows[idx];
    const text = [r.tool, r.arg, r.text, r.res].filter(Boolean).join('\n');
    return { i: idx, text: cut(text, 20480), len: text.length };
  }
}

module.exports = DemoProvider;
// Made-up prices for the demo's made-up models, so the demo can show a cost for every agent.
// Used only in demo mode; real models are priced from src/pricing.js.
DemoProvider.PRICES = {
  'gpt-5.5-codex': { in: 5, cache: 0.5, out: 30 },
  'gpt-5.5-mini': { in: 0.75, cache: 0.075, out: 4.5 },
  'gemini-4-pro': { in: 4, cache: 0.2, out: 20 },
  'gemini-4-flash': { in: 0.75, cache: 0.075, out: 3.75 },
  'gemini-4-neon': { in: 2, cache: 0.2, out: 12 },
};
