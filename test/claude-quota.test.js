'use strict';
// Unit tests for Claude Code OAuth quota polling: expired token, backoff, Retry-After, 401/403 mtime watch, stale and reset windows.
const test = require('node:test');
const assert = require('node:assert');
const { EventEmitter } = require('events');
const fs = require('fs');
const os = require('os');
const path = require('path');
const ClaudeCode = require('../src/providers/claude-code');
const { MIN, HOUR, DAY } = require('../src/util');

// keep the Claude desktop app's real usage history out of these tests
process.env.AO_CLAUDE_APP_DATA = '';

const T0 = Date.UTC(2026, 5, 10, 12, 0, 0);

function writeCreds(credFile, data, mtimeMs) {
  fs.writeFileSync(credFile, JSON.stringify(data));
  if (typeof mtimeMs === 'number') {
    const d = new Date(mtimeMs);
    fs.utimesSync(credFile, d, d);
  }
}

function makeStubRequest(handler) {
  const calls = [];
  function request(opts, onRes) {
    const req = new EventEmitter();
    req.destroy = (err) => { if (err) req.emit('error', err); };
    req.end = () => {
      calls.push(opts);
      const reply = handler(opts, calls.length);
      if (reply && reply.error) {
        req.emit('error', reply.error);
        return;
      }
      const res = new EventEmitter();
      res.statusCode = reply.statusCode;
      res.headers = reply.headers || {};
      res.setEncoding = () => {};
      onRes(res);
      if (reply.body !== undefined) {
        const text = typeof reply.body === 'string' ? reply.body : JSON.stringify(reply.body);
        if (text) res.emit('data', text);
      }
      res.emit('end');
    };
    return req;
  }
  return { request, calls };
}

function withTempDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ao-claude-quota-'));
  try { return fn(dir); }
  finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

test('expired OAuth token makes no network request and reports sign-in expired until credentials change', () => {
  withTempDir((dir) => {
    const credFile = path.join(dir, '.credentials.json');
    writeCreds(credFile, {
      claudeAiOauth: { accessToken: 'tok-old', expiresAt: T0 - 5 * MIN },
    }, T0 - 10 * MIN);

    const stub = makeStubRequest(() => ({
      statusCode: 200,
      body: {
        five_hour: { utilization: 25, resets_at: new Date(T0 + 3 * HOUR).toISOString() },
        seven_day: { utilization: 10, resets_at: new Date(T0 + 4 * DAY).toISOString() },
      },
    }));

    const cc = new ClaudeCode({ root: dir, credFile, quota: 'oauth', request: stub.request });

    const q1 = cc.quotas(T0);
    assert.strictEqual(stub.calls.length, 0, 'expired token must not hit the usage endpoint');
    assert.strictEqual(q1.length, 1);
    assert.strictEqual(q1[0].error, 'sign-in expired');
    assert.strictEqual(q1[0].error_code, 'expired');
    assert.strictEqual(q1[0].checked, null);
    assert.strictEqual(q1[0].stale, false);

    // Still no request later while credentials file is unchanged
    cc.quotas(T0 + 10 * MIN);
    assert.strictEqual(stub.calls.length, 0, 'must keep skipping requests while expired file is unchanged');

    // Claude Code refreshes the credentials file -> mtime changes and expiresAt is in the future
    writeCreds(credFile, {
      claudeAiOauth: { accessToken: 'tok-fresh', expiresAt: T0 + 8 * HOUR },
    }, T0 + 11 * MIN);

    const q2 = cc.quotas(T0 + 11 * MIN);
    assert.strictEqual(stub.calls.length, 1, 'should poll once credentials file is refreshed');
    assert.strictEqual(q2[0].error, null);
    assert.strictEqual(q2[0].error_code, null);
    assert.strictEqual(q2[0].checked, T0 + 11 * MIN);
    assert.strictEqual(q2[0].stale, false);
    assert.strictEqual(q2[0].windows[0].left_pct, 75);
  });
});

test('polls at most every 5 minutes on success', () => {
  withTempDir((dir) => {
    const credFile = path.join(dir, '.credentials.json');
    writeCreds(credFile, {
      claudeAiOauth: { accessToken: 'tok-ok', expiresAt: T0 + 8 * HOUR },
    }, T0 - MIN);

    const stub = makeStubRequest(() => ({
      statusCode: 200,
      body: {
        five_hour: { utilization: 30, resets_at: new Date(T0 + 4 * HOUR).toISOString() },
      },
    }));

    const cc = new ClaudeCode({ root: dir, credFile, quota: 'oauth', request: stub.request });
    cc.quotas(T0);
    assert.strictEqual(stub.calls.length, 1);

    cc.quotas(T0 + 2 * MIN);
    cc.quotas(T0 + 4 * MIN + 59_000);
    assert.strictEqual(stub.calls.length, 1, 'must not poll more often than every 5 minutes');

    cc.quotas(T0 + 5 * MIN);
    assert.strictEqual(stub.calls.length, 2, 'should poll again once 5 minutes have elapsed');
  });
});

test('429 backs off exponentially (5, 10, 20, 40, max 60 min) and resets after 200', () => {
  withTempDir((dir) => {
    const credFile = path.join(dir, '.credentials.json');
    writeCreds(credFile, {
      claudeAiOauth: { accessToken: 'tok-ok', expiresAt: T0 + 24 * HOUR },
    }, T0 - MIN);

    let mode = '429';
    const stub = makeStubRequest(() => {
      if (mode === '429') return { statusCode: 429, body: { error: { type: 'rate_limit_error' } } };
      return {
        statusCode: 200,
        body: { five_hour: { utilization: 40, resets_at: new Date(T0 + 5 * HOUR).toISOString() } },
      };
    });

    const cc = new ClaudeCode({ root: dir, credFile, quota: 'oauth', request: stub.request });

    const expectedDelays = [5 * MIN, 10 * MIN, 20 * MIN, 40 * MIN, 60 * MIN, 60 * MIN];
    let t = T0;
    for (let i = 0; i < expectedDelays.length; i++) {
      const q = cc.quotas(t);
      assert.strictEqual(stub.calls.length, i + 1, `expected call #${i + 1}`);
      assert.strictEqual(q[0].error_code, 'rate_limit');
      assert.strictEqual(q[0].next_try, t + expectedDelays[i], `backoff step ${i} should be ${expectedDelays[i] / MIN}m`);

      // Just before next_try: must not call again
      cc.quotas(t + expectedDelays[i] - 1000);
      assert.strictEqual(stub.calls.length, i + 1, 'must wait for backoff before retrying');

      t += expectedDelays[i];
    }

    // Recovery on 200 resets backoff back to 5 min
    mode = '200';
    const ok = cc.quotas(t);
    assert.strictEqual(stub.calls.length, expectedDelays.length + 1);
    assert.strictEqual(ok[0].error, null);
    assert.strictEqual(ok[0].error_code, null);
    assert.strictEqual(ok[0].next_try, null);

    cc.quotas(t + 5 * MIN);
    assert.strictEqual(stub.calls.length, expectedDelays.length + 2, 'normal 5 min cadence resumes after 200');
  });
});

test('429 and 5xx honour Retry-After header (seconds and HTTP-date)', () => {
  withTempDir((dir) => {
    const credFile = path.join(dir, '.credentials.json');
    writeCreds(credFile, {
      claudeAiOauth: { accessToken: 'tok-ok', expiresAt: T0 + 24 * HOUR },
    }, T0 - MIN);

    let reply = { statusCode: 429, headers: { 'Retry-After': '1200' }, body: '{}' };
    const stub = makeStubRequest(() => reply);
    const cc = new ClaudeCode({ root: dir, credFile, quota: 'oauth', request: stub.request });

    // First 429 asks for 20 min via Retry-After seconds
    const q1 = cc.quotas(T0);
    assert.strictEqual(stub.calls.length, 1);
    assert.strictEqual(q1[0].next_try, T0 + 20 * MIN);

    cc.quotas(T0 + 19 * MIN);
    assert.strictEqual(stub.calls.length, 1, 'must honour Retry-After seconds');

    // Second failure is 503 with an HTTP-date 30 min later
    const t2 = T0 + 20 * MIN;
    reply = { statusCode: 503, headers: { 'retry-after': new Date(t2 + 30 * MIN).toUTCString() }, body: '{}' };
    const q2 = cc.quotas(t2);
    assert.strictEqual(stub.calls.length, 2);
    assert.strictEqual(q2[0].error_code, 'server_error');
    assert.strictEqual(q2[0].next_try, t2 + 30 * MIN);

    cc.quotas(t2 + 29 * MIN);
    assert.strictEqual(stub.calls.length, 2, 'must honour Retry-After HTTP-date');
  });
});

test('401/403 stops polling until the credentials file mtime changes', () => {
  withTempDir((dir) => {
    const credFile = path.join(dir, '.credentials.json');
    writeCreds(credFile, {
      claudeAiOauth: { accessToken: 'tok-revoked', expiresAt: T0 + 8 * HOUR },
    }, T0 - 5 * MIN);

    let status = 401;
    const stub = makeStubRequest(() => {
      if (status !== 200) return { statusCode: status, body: '{}' };
      return {
        statusCode: 200,
        body: { five_hour: { utilization: 15, resets_at: new Date(T0 + 4 * HOUR).toISOString() } },
      };
    });

    const cc = new ClaudeCode({ root: dir, credFile, quota: 'oauth', request: stub.request });
    const q1 = cc.quotas(T0);
    assert.strictEqual(stub.calls.length, 1);
    assert.strictEqual(q1[0].error_code, 'expired');
    assert.match(q1[0].error, /401/);

    // Hours pass without credentials changing -> zero retries
    cc.quotas(T0 + 15 * MIN);
    cc.quotas(T0 + 3 * HOUR);
    assert.strictEqual(stub.calls.length, 1, '401 must stay stopped until credentials file changes');

    // File mtime changes -> immediately retries and succeeds
    status = 200;
    writeCreds(credFile, {
      claudeAiOauth: { accessToken: 'tok-new', expiresAt: T0 + 12 * HOUR },
    }, T0 + 3 * HOUR + 10_000);

    const q2 = cc.quotas(T0 + 3 * HOUR + 10_000);
    assert.strictEqual(stub.calls.length, 2);
    assert.strictEqual(q2[0].error, null);
    assert.strictEqual(q2[0].windows[0].left_pct, 85);
  });
});

test('exposes error alongside cached windows, marks stale after 15 min, and reports past-reset windows as reset', () => {
  withTempDir((dir) => {
    const credFile = path.join(dir, '.credentials.json');
    writeCreds(credFile, {
      claudeAiOauth: { accessToken: 'tok-ok', expiresAt: T0 + 24 * HOUR },
    }, T0 - MIN);

    const reset5h = T0 + 2 * HOUR;
    const resetWeek = T0 + 3 * DAY;
    let callCount = 0;
    let mode = 'ok';

    // Exercise the fetchUsage hook as well
    const cc = new ClaudeCode({
      root: dir,
      credFile,
      quota: 'oauth',
      fetchUsage(tok, cb) {
        callCount++;
        if (mode === 'ok') {
          cb(null, {
            statusCode: 200,
            headers: {},
            body: JSON.stringify({
              five_hour: { utilization: 35, resets_at: new Date(reset5h).toISOString() },
              seven_day: { utilization: 20, resets_at: new Date(resetWeek).toISOString() },
            }),
          });
        } else {
          cb(null, { statusCode: 429, headers: {}, body: '{"error":{"type":"rate_limit_error"}}' });
        }
      },
    });

    // T0: fresh successful reading
    const q0 = cc.quotas(T0)[0];
    assert.strictEqual(callCount, 1);
    assert.strictEqual(q0.checked, T0);
    assert.strictEqual(q0.stale, false);
    assert.strictEqual(q0.error, null);
    assert.strictEqual(q0.windows[0].left_pct, 65);
    assert.strictEqual(q0.windows[0].resets_at, reset5h);
    assert.strictEqual(q0.windows[1].left_pct, 80);

    // T0 + 10 min: 429 happens -> error is visible alongside existing windows; not stale yet (10m <= 15m)
    mode = '429';
    const q1 = cc.quotas(T0 + 10 * MIN)[0];
    assert.strictEqual(callCount, 2);
    assert.strictEqual(q1.checked, T0, 'checked must stay at last successful reading');
    assert.strictEqual(q1.stale, false);
    assert.strictEqual(q1.error, 'rate limited (429)', 'error must remain visible even when older windows exist');
    assert.strictEqual(q1.error_code, 'rate_limit');
    assert.strictEqual(q1.next_try, T0 + 15 * MIN);
    assert.strictEqual(q1.windows[0].left_pct, 65);
    assert.strictEqual(q1.windows[1].left_pct, 80);

    // T0 + 16 min: last successful reading is now older than 15 min -> stale: true
    const q2 = cc.quotas(T0 + 16 * MIN)[0];
    assert.strictEqual(q2.checked, T0);
    assert.strictEqual(q2.stale, true);
    assert.strictEqual(q2.error, 'rate limited (429)');

    // T0 + 3 h: 5-hour window reset time (T0 + 2 h) has passed -> reported as reset, weekly window still valid
    const q3 = cc.quotas(T0 + 3 * HOUR)[0];
    assert.strictEqual(q3.checked, T0);
    assert.strictEqual(q3.stale, true);
    assert.strictEqual(q3.error, 'rate limited (429)');
    assert.deepStrictEqual(
      { left_pct: q3.windows[0].left_pct, resets_at: q3.windows[0].resets_at, note: q3.windows[0].note },
      { left_pct: null, resets_at: reset5h, note: 'reset' }
    );
    assert.strictEqual(q3.windows[1].left_pct, 80);
    assert.strictEqual(q3.windows[1].resets_at, resetWeek);
  });
});
