'use strict';
// Checks now and then whether a newer Agent Office has been released, so the dashboard can say so.
// One small anonymous GET to GitHub (falling back to the npm registry); no data about you or your agents is sent.
// Off in demo mode, with config "update_check": false, or with AO_NO_UPDATE_CHECK=1. Any failure is silent.
const fs = require('fs');
const path = require('path');

const REPO = 'zaferyalcin/agent-office';
const NPM_NAME = '@zaferyalcin/agent-office';
const EVERY = 12 * 3600e3;
const FIRST_DELAY = 5000;
const TIMEOUT = 6000;

// "v1.2.3" / "1.2.3-beta.1" -> [1, 2, 3, pre] ; null when it is not a version
function parseVersion(v) {
  const m = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?/.exec(String(v || '').trim());
  return m ? [Number(m[1]), Number(m[2]), Number(m[3]), m[4] || ''] : null;
}
// true when a is a newer version than b (a release beats a pre-release of the same number)
function isNewer(a, b) {
  const x = parseVersion(a), y = parseVersion(b);
  if (!x || !y) return false;
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] > y[i];
  if (x[3] === y[3]) return false;
  if (!x[3]) return true;
  if (!y[3]) return false;
  return x[3] > y[3];
}

function updateCheckEnabled(cfg) {
  const env = String(process.env.AO_NO_UPDATE_CHECK || '').trim().toLowerCase();
  if (env === '1' || env === 'true' || env === 'yes') return false;
  if (cfg && cfg.demo) return false;
  return !(cfg && cfg.update_check === false);
}

class UpdateChecker {
  constructor(opts) {
    opts = opts || {};
    this.current = opts.current || require('../package.json').version;
    // An explicit null turns the check off (tests rely on it never reaching the network).
    this.fetch = opts.fetch !== undefined ? opts.fetch : (typeof fetch === 'function' ? fetch : null);
    this.root = opts.root || path.resolve(__dirname, '..');
    this.latest = null; this.url = null; this.checked = 0; this.timer = null;
  }

  // How this copy was installed, so the dashboard can show the matching update command.
  how() {
    try { if (fs.existsSync(path.join(this.root, '.git'))) return 'git'; } catch (e) { /* ignore */ }
    return 'npx';
  }

  async getJSON(url) {
    const ac = typeof AbortController === 'function' ? new AbortController() : null;
    const t = ac ? setTimeout(() => ac.abort(), TIMEOUT) : null;
    try {
      const r = await this.fetch(url, { headers: { Accept: 'application/json', 'User-Agent': 'agent-office-update-check' }, signal: ac ? ac.signal : undefined });
      if (!r || !r.ok) return null;
      return await r.json();
    } catch (e) {
      return null;
    } finally { if (t) clearTimeout(t); }
  }

  async check() {
    if (!this.fetch) return null;
    let latest = null, url = null;
    const gh = await this.getJSON('https://api.github.com/repos/' + REPO + '/releases/latest');
    if (gh && parseVersion(gh.tag_name) && !gh.draft && !gh.prerelease) {
      latest = String(gh.tag_name).replace(/^v/, '');
      url = typeof gh.html_url === 'string' && gh.html_url.startsWith('https://github.com/') ? gh.html_url : 'https://github.com/' + REPO + '/releases';
    } else {
      const npm = await this.getJSON('https://registry.npmjs.org/' + NPM_NAME.replace('/', '%2F') + '/latest');
      if (npm && parseVersion(npm.version)) { latest = String(npm.version); url = 'https://github.com/' + REPO + '/releases'; }
    }
    this.checked = Date.now();
    if (latest) { this.latest = latest; this.url = url; }
    return this.info();
  }

  // What /api/state carries: null unless a newer version is known.
  info() {
    if (!this.latest || !isNewer(this.latest, this.current)) return null;
    return { current: this.current, latest: this.latest, url: this.url, how: this.how(), checked: this.checked };
  }

  start() {
    if (this.timer || !this.fetch) return this;
    const run = () => { this.check().catch(() => {}); };
    const first = setTimeout(run, FIRST_DELAY);
    if (first.unref) first.unref();
    this.timer = setInterval(run, EVERY);
    if (this.timer.unref) this.timer.unref();
    return this;
  }

  stop() { if (this.timer) clearInterval(this.timer); this.timer = null; }
}

module.exports = { UpdateChecker, isNewer, parseVersion, updateCheckEnabled, REPO, NPM_NAME };
