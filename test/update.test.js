'use strict';
const test = require('node:test');
const assert = require('node:assert');
const http = require('http');
const { UpdateChecker, isNewer, parseVersion, updateCheckEnabled } = require('../src/update');
const { serve } = require('../src/server');

const reply = (status, body) => async () => ({ ok: status >= 200 && status < 300, status, json: async () => body });

test('version comparison', () => {
  assert.deepStrictEqual(parseVersion('v1.2.3'), [1, 2, 3, '']);
  assert.strictEqual(parseVersion('latest'), null);
  assert.strictEqual(isNewer('0.2.0', '0.1.9'), true);
  assert.strictEqual(isNewer('v1.0.0', '0.9.9'), true);
  assert.strictEqual(isNewer('0.1.0', '0.1.0'), false);
  assert.strictEqual(isNewer('0.1.0', '0.2.0'), false);
  assert.strictEqual(isNewer('1.0.0', '1.0.0-beta.1'), true);
  assert.strictEqual(isNewer('1.0.0-beta.1', '1.0.0'), false);
  assert.strictEqual(isNewer('garbage', '0.1.0'), false);
});

test('update check is off in demo mode, by config and by env', () => {
  const old = process.env.AO_NO_UPDATE_CHECK;
  try {
    delete process.env.AO_NO_UPDATE_CHECK;
    assert.strictEqual(updateCheckEnabled({}), true);
    assert.strictEqual(updateCheckEnabled({ demo: true }), false);
    assert.strictEqual(updateCheckEnabled({ update_check: false }), false);
    process.env.AO_NO_UPDATE_CHECK = '1';
    assert.strictEqual(updateCheckEnabled({}), false);
  } finally {
    if (old === undefined) delete process.env.AO_NO_UPDATE_CHECK; else process.env.AO_NO_UPDATE_CHECK = old;
  }
});

test('a newer GitHub release is reported, an equal or older one is not', async () => {
  const u = new UpdateChecker({ current: '0.1.0', fetch: reply(200, { tag_name: 'v0.3.0', html_url: 'https://github.com/zaferyalcin/agent-office/releases/tag/v0.3.0' }) });
  const info = await u.check();
  assert.strictEqual(info.latest, '0.3.0');
  assert.strictEqual(info.current, '0.1.0');
  assert.match(info.url, /^https:\/\/github\.com\//);
  assert.ok(info.how === 'git' || info.how === 'npx');

  const same = new UpdateChecker({ current: '0.3.0', fetch: reply(200, { tag_name: 'v0.3.0' }) });
  assert.strictEqual(await same.check(), null);
});

test('pre-releases and odd URLs are ignored; npm is the fallback', async () => {
  const calls = [];
  const fetchFn = async (url) => {
    calls.push(url);
    if (url.includes('api.github.com')) return { ok: true, json: async () => ({ tag_name: 'v9.0.0', prerelease: true }) };
    return { ok: true, json: async () => ({ version: '0.2.0' }) };
  };
  const u = new UpdateChecker({ current: '0.1.0', fetch: fetchFn });
  const info = await u.check();
  assert.strictEqual(info.latest, '0.2.0');
  assert.strictEqual(calls.length, 2);
  assert.match(calls[1], /registry\.npmjs\.org\/@zaferyalcin%2Fagent-office\/latest/);

  const odd = new UpdateChecker({ current: '0.1.0', fetch: reply(200, { tag_name: 'v0.5.0', html_url: 'https://evil.example/x' }) });
  assert.strictEqual((await odd.check()).url, 'https://github.com/zaferyalcin/agent-office/releases');
});

test('network errors and bad answers stay silent', async () => {
  const boom = new UpdateChecker({ current: '0.1.0', fetch: async () => { throw new Error('offline'); } });
  assert.strictEqual(await boom.check(), null);
  const bad = new UpdateChecker({ current: '0.1.0', fetch: reply(500, null) });
  assert.strictEqual(await bad.check(), null);
  const none = new UpdateChecker({ current: '0.1.0', fetch: null });
  assert.strictEqual(await none.check(), null);
});

test('/api/state carries update only when a newer version is known', async () => {
  const { srv, updates } = serve({ port: 0, demo: false, config: undefined, updateCheck: true, fetch: reply(200, { tag_name: 'v99.0.0' }) });
  try {
    await new Promise((r) => srv.listening ? r() : srv.once('listening', r));
    const port = srv.address().port;
    const get = () => new Promise((res, rej) => http.get({ host: '127.0.0.1', port, path: '/api/state' }, (r) => { let b = ''; r.on('data', (c) => (b += c)); r.on('end', () => res(JSON.parse(b))); }).on('error', rej));
    if (updates) {
      assert.strictEqual((await get()).update, undefined);
      await updates.check();
      const st = await get();
      assert.strictEqual(st.update.latest, '99.0.0');
    }
  } finally { srv.close(); }
});
