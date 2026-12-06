'use strict';
// Local, read-only HTTP server. Binds to 127.0.0.1 by default and answers GET only.
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { Collector } = require('./collector');
const { tryJSON, readText, statOrNull } = require('./util');

const PUBLIC = path.resolve(__dirname, '..', 'public');
const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon',
};

function loadConfig(file) {
  if (file !== undefined && file !== null) {
    if (!file) throw new Error('Config file path is empty');
    if (!statOrNull(file)) throw new Error('Config file not found: ' + file);
    const t = readText(file);
    if (t == null) throw new Error('Could not read ' + file);
    const j = tryJSON(t);
    if (!j || typeof j !== 'object' || Array.isArray(j)) throw new Error('Could not parse ' + file);
    j._file = file;
    return j;
  }
  const candidates = [
    path.join(process.cwd(), 'agent-office.config.json'),
    path.join(os.homedir(), '.config', 'agent-office', 'config.json'),
  ];
  for (const f of candidates) {
    const t = readText(f);
    if (t == null) continue;
    const j = tryJSON(t);
    if (!j || typeof j !== 'object' || Array.isArray(j)) throw new Error('Could not parse ' + f);
    j._file = f;
    return j;
  }
  return {};
}

function pickPort(...vals) {
  for (const v of vals) {
    if (v !== undefined && v !== null && v !== '') return Number(v);
  }
  return 4777;
}

function isDemoEnv() {
  const v = String(process.env.AO_DEMO || '').trim().toLowerCase();
  return v === '1' || v === 'true' || v === 'yes';
}

function serve(opts) {
  opts = opts || {};
  const demoOpt = !!(opts.demo || isDemoEnv());
  const cfg = demoOpt && opts.config === undefined ? { demo: true } : loadConfig(opts.config);
  if (demoOpt) cfg.demo = true;
  const host = opts.host || cfg.host || '127.0.0.1';
  const reqPort = pickPort(opts.port, process.env.AO_PORT, cfg.port);
  const col = new Collector(cfg);
  const okHosts = new Set();
  const setOkHosts = (p) => {
    okHosts.clear();
    okHosts.add(host + ':' + p);
    okHosts.add('localhost:' + p);
    okHosts.add('127.0.0.1:' + p);
  };
  if (reqPort > 0) setOkHosts(reqPort);
  const send = (res, code, body, type, cache) => {
    res.writeHead(code, { 'Content-Type': type || 'application/json; charset=utf-8', 'Cache-Control': cache || 'no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer' });
    res.end(body);
  };
  const srv = http.createServer((req, res) => {
    // DNS-rebinding guard: only answer requests addressed to this host
    if (host === '127.0.0.1' && !okHosts.has(String(req.headers.host || ''))) return send(res, 403, '{"error":"bad host"}');
    if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 405, '{"error":"read-only"}');
    let u;
    try { u = new URL(req.url, 'http://x'); } catch (e) { return send(res, 400, '{"error":"bad url"}'); }
    try {
      if (u.pathname === '/api/state') return send(res, 200, JSON.stringify(col.collect()));
      const m = /^\/api\/trace\/(.+)$/.exec(u.pathname);
      if (m) {
        const id = decodeURIComponent(m[1]);
        if (u.searchParams.has('expand')) {
          const r = col.expand(id, Number(u.searchParams.get('expand')));
          return r ? send(res, 200, JSON.stringify(r)) : send(res, 404, '{"error":"step not found"}');
        }
        const r = col.trace(id, u.searchParams.get('limit') || '30');
        return r ? send(res, 200, JSON.stringify(r)) : send(res, 404, '{"error":"unknown session"}');
      }
      // static files from public/
      let rel = decodeURIComponent(u.pathname).replace(/^\/+/, '') || 'index.html';
      const full = path.resolve(PUBLIC, rel);
      if (!full.startsWith(PUBLIC + path.sep)) return send(res, 404, '{"error":"not found"}');
      const st = statOrNull(full);
      const type = MIME[path.extname(full).toLowerCase()];
      if (!st || !st.isFile() || !type) return send(res, 404, '{"error":"not found"}');
      return send(res, 200, fs.readFileSync(full), type, rel.startsWith('vendor/') ? 'public, max-age=86400' : 'no-cache');
    } catch (e) {
      console.error(e);
      return send(res, 500, JSON.stringify({ error: String((e && e.message) || e) }));
    }
  });
  srv.on('error', (e) => {
    if (e.code === 'EADDRINUSE') console.error('Port ' + reqPort + ' is busy. Agent Office may already be running at http://' + host + ':' + reqPort + '/');
    else console.error(e);
    process.exit(1);
  });
  srv.listen(reqPort, host, () => {
    const addr = srv.address();
    const port = addr && typeof addr === 'object' ? addr.port : reqPort;
    setOkHosts(port);
    const avail = col.providers.filter((p) => p.available()).map((p) => p.label);
    console.log('Agent Office on http://' + host + ':' + port + '/');
    console.log('Found: ' + (avail.length ? avail.join(', ') : 'no agent logs yet') + (cfg._file ? '  (config: ' + cfg._file + ')' : ''));
    if (opts.open) openBrowser('http://' + host + ':' + port + '/');
  });
  return { srv, col };
}

function openBrowser(url) {
  const { spawn } = require('child_process');
  const cmd = process.platform === 'win32' ? ['cmd', ['/c', 'start', '', url]] : process.platform === 'darwin' ? ['open', [url]] : ['xdg-open', [url]];
  try { spawn(cmd[0], cmd[1], { detached: true, stdio: 'ignore', windowsHide: true }).unref(); } catch (e) { /* ignore */ }
}

module.exports = { serve, loadConfig, isDemoEnv };
