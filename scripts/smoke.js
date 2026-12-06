'use strict';
// Install smoke test: packs the package the way npm publishes it, installs the tarball into an empty folder,
// starts the installed `agent-office` command in demo mode and checks the page and the API answer.
// usage: node scripts/smoke.js
const { execFileSync, spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const root = path.resolve(__dirname, '..');
const win = process.platform === 'win32';
const npm = (args, cwd) => execFileSync(win ? 'npm.cmd' : 'npm', args, { cwd, encoding: 'utf8', shell: win });
const PORT = 4791;

(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ao-smoke-'));
  const tgz = npm(['pack', '--pack-destination', dir, '--silent'], root).trim().split('\n').pop();
  console.log('packed', tgz);
  fs.writeFileSync(path.join(dir, 'package.json'), '{"name":"ao-smoke","private":true}');
  npm(['install', '--no-audit', '--no-fund', '--silent', path.join(dir, tgz)], dir);
  const bin = path.join(dir, 'node_modules', '.bin', win ? 'agent-office.cmd' : 'agent-office');
  if (!fs.existsSync(bin)) throw new Error('installed command not found: ' + bin);

  const child = spawn(bin, ['--demo', '--port', String(PORT), '--no-open'], { cwd: dir, shell: win, stdio: ['ignore', 'pipe', 'pipe'] });
  let log = '';
  child.stdout.on('data', (b) => { log += b; });
  child.stderr.on('data', (b) => { log += b; });
  const stop = () => { if (win) { try { execFileSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' }); } catch {} } else child.kill(); };

  try {
    const url = 'http://127.0.0.1:' + PORT;
    let state = null;
    for (let i = 0; i < 60 && !state; i++) {
      await new Promise((r) => setTimeout(r, 500));
      try { const r = await fetch(url + '/api/state'); if (r.ok) state = await r.json(); } catch {}
    }
    if (!state) throw new Error('server did not answer\n' + log);
    if (!Array.isArray(state.sessions) || state.sessions.length === 0) throw new Error('demo state has no sessions');
    const page = await fetch(url + '/');
    const html = await page.text();
    if (!page.ok || !html.includes('Agent Office')) throw new Error('page did not load');
    for (const f of ['/app.js', '/app.css', '/i18n.js']) {
      const r = await fetch(url + f);
      if (!r.ok) throw new Error(f + ' returned ' + r.status);
    }
    console.log('ok: installed command serves the page and the API (' + state.sessions.length + ' demo sessions)');
  } finally {
    stop();
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  }
})().catch((e) => { console.error(e.message || e); process.exit(1); });
