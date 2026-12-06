'use strict';
// CLI smoke tests: --help and --once against an empty temp home.
const test = require('node:test');
const assert = require('node:assert');
const { spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const CLI = path.join(__dirname, '..', 'bin', 'agent-office.js');

function buildEnv(homeDir) {
  const drop = new Set([
    'home', 'userprofile',
    'claude_config_dir', 'codex_home',
    'agy_brain', 'agy_out', 'ao_agy_runs', 'agy_no_usage', 'agy_usage_cmd',
    'ao_claude_quota', 'ao_port',
  ]);
  const env = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (!drop.has(k.toLowerCase())) env[k] = v;
  }
  env.HOME = homeDir;
  env.USERPROFILE = homeDir;
  return env;
}

test('CLI --help prints usage and config lookup order and exits 0', () => {
  for (const flag of ['--help', '-h']) {
    const res = spawnSync(process.execPath, [CLI, flag], { encoding: 'utf8', timeout: 5000 });
    assert.strictEqual(res.error, undefined);
    assert.strictEqual(res.status, 0, `${flag} should exit 0`);
    assert.match(res.stdout, /Usage:\s*agent-office/i);
    assert.match(res.stdout, /--port/);
    assert.match(res.stdout, /--once/);
    assert.match(res.stdout, /\.\/agent-office\.config\.json/);
    assert.match(res.stdout, /~\/\.config\/agent-office\/config\.json/);
    assert.strictEqual(res.stderr, '');
  }
});

test('CLI --once against an empty temp home ignores repo-root config and exits 0', () => {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ao-cli-test-'));
  try {
    const res = spawnSync(process.execPath, [CLI, '--once'], {
      cwd: homeDir,
      env: buildEnv(homeDir),
      encoding: 'utf8',
      timeout: 5000,
    });

    assert.strictEqual(res.error, undefined);
    assert.strictEqual(res.status, 0, '--once should exit 0');
    assert.strictEqual(res.stderr, '');
    assert.match(res.stdout, /^-\s+Claude Code\s+not found$/m);
    assert.match(res.stdout, /^-\s+Antigravity\s+not found$/m);
    assert.match(res.stdout, /^-\s+Codex\s+not found$/m);
    assert.match(res.stdout, /^-\s+Gemini CLI\s+not found$/m);
  } finally {
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

test('CLI exits non-zero with a clear message on a missing explicit --config path', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ao-cli-cfg-'));
  try {
    const missing = path.join(tmpDir, 'does-not-exist.json');
    for (const args of [[CLI, '--once', '--config', missing], [CLI, '--config', missing]]) {
      const res = spawnSync(process.execPath, args, {
        cwd: tmpDir,
        env: buildEnv(tmpDir),
        encoding: 'utf8',
        timeout: 5000,
      });
      assert.strictEqual(res.error, undefined);
      assert.notStrictEqual(res.status, 0, `${args.slice(1).join(' ')} should exit non-zero`);
      assert.strictEqual(res.stdout, '');
      assert.match(res.stderr, /not found/i);
      assert.ok(res.stderr.includes(missing), 'stderr should include the missing config path');
    }

    const noArg = spawnSync(process.execPath, [CLI, '--config'], {
      cwd: tmpDir,
      env: buildEnv(tmpDir),
      encoding: 'utf8',
      timeout: 5000,
    });
    assert.strictEqual(noArg.error, undefined);
    assert.notStrictEqual(noArg.status, 0);
    assert.match(noArg.stderr, /--config requires a file path/i);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('CLI config lookup order prefers ./agent-office.config.json over ~/.config/agent-office/config.json', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ao-cli-order-'));
  try {
    const homeDir = path.join(tmpDir, 'home');
    const workDir = path.join(tmpDir, 'work');
    const homeCfgDir = path.join(homeDir, '.config', 'agent-office');
    fs.mkdirSync(homeCfgDir, { recursive: true });
    fs.mkdirSync(workDir, { recursive: true });

    fs.writeFileSync(path.join(homeCfgDir, 'config.json'), JSON.stringify({
      providers: { codex: { enabled: false } },
    }));

    // Without a cwd config, ~/.config/agent-office/config.json is loaded.
    const fromHome = spawnSync(process.execPath, [CLI, '--once'], {
      cwd: workDir,
      env: buildEnv(homeDir),
      encoding: 'utf8',
      timeout: 5000,
    });
    assert.strictEqual(fromHome.status, 0);
    assert.ok(!fromHome.stdout.includes('Codex'), 'Codex should be disabled by ~/.config/agent-office/config.json');
    assert.match(fromHome.stdout, /^-\s+Gemini CLI\s+not found$/m);

    // Adding ./agent-office.config.json in cwd takes precedence over ~/.config/agent-office/config.json.
    fs.writeFileSync(path.join(workDir, 'agent-office.config.json'), JSON.stringify({
      providers: { 'gemini-cli': { enabled: false } },
    }));
    const fromCwd = spawnSync(process.execPath, [CLI, '--once'], {
      cwd: workDir,
      env: buildEnv(homeDir),
      encoding: 'utf8',
      timeout: 5000,
    });
    assert.strictEqual(fromCwd.status, 0);
    assert.match(fromCwd.stdout, /^-\s+Codex\s+not found$/m);
    assert.ok(!fromCwd.stdout.includes('Gemini CLI'), 'Gemini CLI should be disabled by ./agent-office.config.json');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('CLI --once prints sessions in the "Unknown folder" workspace', () => {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ao-cli-unknown-ws-'));
  try {
    const chatsDir = path.join(homeDir, '.gemini', 'tmp', 'orphan', 'chats');
    fs.mkdirSync(chatsDir, { recursive: true });
    const iso = (msAgo) => new Date(Date.now() - msAgo).toISOString();
    fs.writeFileSync(path.join(chatsDir, 'session-1.json'), JSON.stringify({
      sessionId: 'orphan-1',
      startTime: iso(60e3),
      lastUpdated: iso(10e3),
      messages: [
        { type: 'user', timestamp: iso(60e3), content: 'Investigate orphan task' },
        { type: 'gemini', timestamp: iso(10e3), model: 'gemini-2.5-pro', content: 'Working on it', tokens: { input: 100, cached: 0, output: 20, thoughts: 0 } },
      ],
    }));

    const res = spawnSync(process.execPath, [CLI, '--once'], {
      cwd: homeDir,
      env: buildEnv(homeDir),
      encoding: 'utf8',
      timeout: 5000,
    });

    assert.strictEqual(res.error, undefined);
    assert.strictEqual(res.status, 0);
    assert.strictEqual(res.stderr, '');
    assert.match(res.stdout, /^\+\s+Gemini CLI\s+1 sessions$/m);
    assert.match(res.stdout, /^Unknown folder$/m);
    assert.match(res.stdout, /^\s+\S+\s+Gemini CLI\s+gemini-2\.5-pro\s+Investigate orphan task/m);
  } finally {
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});
