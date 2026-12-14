'use strict';
// Cost per agent: price lookup, per-request pricing rules and the collector's per-session and per-tree costs.
const test = require('node:test');
const assert = require('node:assert');
const { Pricing, normalize, BUILT_IN } = require('../src/pricing');
const { Collector } = require('../src/collector');
const { Samples } = require('../src/util');

const close = (a, b, msg) => assert.ok(Math.abs(a - b) < 1e-9, (msg || '') + ' expected ' + b + ', got ' + a);

test('model ids are normalized before lookup', () => {
  assert.strictEqual(normalize('claude-opus-5-5[1m]'), 'claude-opus-5-5');
  assert.strictEqual(normalize('claude-sonnet-4-5-20250929'), 'claude-sonnet-4-5');
  assert.strictEqual(normalize('us.anthropic.claude-haiku-4-5-20251001-v1:0'), 'claude-haiku-4-5');
  assert.strictEqual(normalize('models/gemini-2.5-pro'), 'gemini-2-5-pro');
  assert.strictEqual(normalize('gpt-5.5'), 'gpt-5-5');
  assert.strictEqual(normalize('gpt-5.5-2026-04-23'), 'gpt-5-5');
});

test('every built-in price is complete', () => {
  const p = new Pricing();
  for (const id of Object.keys(BUILT_IN)) {
    const x = p.find(id);
    assert.ok(x && x.in >= 0 && x.out >= 0 && x.cache >= 0 && x.cw5 >= 0 && x.cw1h >= 0, id);
  }
});

test('lookup keeps different models apart and drops only mode suffixes', () => {
  const p = new Pricing();
  assert.strictEqual(p.find('gpt-5-mini').in, 0.25);
  assert.strictEqual(p.find('gpt-5').in, 1.25);
  assert.strictEqual(p.find('claude-opus-4-1').in, 15);
  assert.strictEqual(p.find('claude-opus-4').in, 15);
  assert.strictEqual(p.find('claude-opus-4-5').in, 5);
  assert.strictEqual(p.find('gemini-3-pro-high').in, 2);
  assert.strictEqual(p.find('claude-sonnet-4-5-thinking').in, 3);
  assert.strictEqual(p.find('gpt-5.5-codex'), null, 'an unlisted variant is not guessed');
  assert.strictEqual(p.find('some-local-model'), null);
});

test('one request is priced with cache reads, cache writes and output', () => {
  const p = new Pricing();
  // Opus 5.5: in 4, cw5 5, cw1h 8, cache 0.2, out 20 per 1M. 300k input of which 100k 5-min and 50k 1-hour writes.
  close(p.cost('claude-opus-5-5', 300000, 1000000, 20000, 100000, 50000), (150000 * 4 + 100000 * 5 + 50000 * 8 + 1e6 * 0.2 + 20000 * 20) / 1e6);
  // no cache split: all input at the plain rate
  close(p.cost('gpt-5-codex', 1e6, 0, 0), 1.25);
});

test('long prompts and dated prices use their own rates', () => {
  const p = new Pricing();
  close(p.cost('claude-haiku-5-5', 50000, 50000, 1000), (50000 * 0.1 + 50000 * 0.01 + 1000 * 0.5) / 1e6, 'short prompt');
  close(p.cost('claude-haiku-5-5', 50000, 60000, 1000), (50000 * 0.5 + 60000 * 0.05 + 1000 * 2.5) / 1e6, 'over 100k');
  close(p.cost('gpt-5.5', 300000, 0, 1000), (300000 * 10 + 1000 * 45) / 1e6, 'over 272k');
  const dec = Date.parse('2026-12-20T12:00:00'), jan = Date.parse('2027-01-02T12:00:00');
  close(p.cost('gemini-3.8-flash', 1e6, 0, 0, 0, 0, dec), 0.75);
  close(p.cost('gemini-3.8-flash', 1e6, 0, 0, 0, 0, jan), 1.5);
});

test('config prices add models and win over the built-in table', () => {
  const p = new Pricing({ 'gpt-5.5-codex': { in: 5, cache: 0.5, out: 30 }, 'claude-opus-5-5': { input: 1, output: 2 }, 'gpt-5': null, bad: { in: 'x' } });
  close(p.cost('gpt-5.5-codex', 1e6, 1e6, 1e6), 35.5);
  assert.strictEqual(p.find('claude-opus-5-5').in, 1);
  assert.strictEqual(p.find('claude-opus-5-5').cache, 0.1, 'cache read defaults to a tenth of input');
  assert.strictEqual(p.find('gpt-5'), null, 'null removes a price');
  assert.strictEqual(p.find('bad'), null);
});

function samples(rows) { const s = new Samples(); for (const r of rows) s.add(...r); return s; }
function fakeProvider(list) {
  return { id: 'claude-code', label: 'Claude Code', available: () => true, scan: () => list, quotas: () => [], providersInfo: () => [] };
}

test('collector gives every agent a cost and rolls it up to the parent', () => {
  const NOW = new Date(); NOW.setHours(12, 0, 0, 0); const T = NOW.getTime() - 60_000;
  const base = { provider: 'claude-code', tool: 'Claude Code', cwd: '', branch: '', client: 'cli', end: 'tool', interactive: true, steps: 1 };
  const list = [
    { ...base, id: 'cc:a', kind: 'session', parent: null, name: 'a', task: 'a', started: T - 1000, last: T, model: 'claude-opus-5-5',
      models: { 'claude-opus-5-5': { in: 3e6, cache: 0, out: 0, cw5: 1e6 } }, tokens: { in: 3e6, cache: 0, out: 0 },
      // 1M of the 3M input was sampled (500k of it a 5-minute cache write); the rest is older than the samples
      samples: samples([[T, 'claude-opus-5-5', 1e6, 0, 0, 5e5, 0]]) },
    { ...base, id: 'cc:a/b', kind: 'subagent', parent: 'cc:a', name: 'b', task: 'b', started: T - 500, last: T, model: 'mystery-1',
      models: { 'mystery-1': { in: 1000, cache: 0, out: 0 } }, tokens: { in: 1000, cache: 0, out: 0 }, samples: samples([[T, 'mystery-1', 1000, 0, 0]]) },
  ];
  const c = new Collector({ providers: {} });
  c.providers = [fakeProvider(list)];
  const st = c.collect(NOW.getTime());
  const a = st.sessions.find((s) => s.id === 'cc:a'), b = st.sessions.find((s) => s.id === 'cc:a/b');
  // sampled: 500k plain x4 + 500k 5-min writes x5 = 4.5; remainder: 2M input of which 500k writes = 1.5M x4 + 500k x5 = 8.5
  close(a.cost.usd, 13);
  assert.strictEqual(a.cost.unpriced, 0);
  assert.strictEqual(b.cost.usd, 0);
  assert.strictEqual(b.cost.unpriced, 1000);
  assert.deepStrictEqual(b.cost.unpriced_models, ['mystery-1']);
  close(a.cost_tree.usd, 13);
  assert.strictEqual(a.cost_tree.unpriced, 1000);
  close(st.totals.cost_today, 4.5);
  assert.strictEqual(st.totals.unpriced_today, 1000);
  assert.ok(st.pricing && st.pricing.checked);
});

test('demo mode prices every agent', () => {
  const c = new Collector({ demo: true });
  const st = c.collect();
  const priced = st.sessions.filter((s) => (s.tokens.in + s.tokens.cache + s.tokens.out) > 0);
  assert.ok(priced.length > 10);
  for (const s of priced) {
    assert.ok(s.cost.usd > 0, s.id + ' has a cost');
    assert.strictEqual(s.cost.unpriced, 0, s.id + ' has no unpriced tokens');
  }
  assert.ok(st.totals.cost_today > 0);
});
