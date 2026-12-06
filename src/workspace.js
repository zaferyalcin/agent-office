'use strict';
// Turns a working directory into a workspace: the git repository it belongs to (worktrees of one repository
// share a workspace), the branch checked out there, and a display name. Results are cached for a short while.
const path = require('path');
const { readText, statOrNull } = require('./util');

const cache = new Map(); // dir -> { at, info }
const TTL = 15e3;

function norm(p) {
  if (!p) return '';
  let s = path.resolve(String(p));
  if (process.platform === 'win32') s = s.replace(/\//g, '\\');
  return s.replace(/[\\/]+$/, '') || s;
}
const key = (p) => (process.platform === 'win32' ? p.toLowerCase() : p);

function readHead(gitDir) {
  const head = readText(path.join(gitDir, 'HEAD'), 512);
  if (!head) return '';
  const m = /^ref:\s*refs\/heads\/(.+)$/m.exec(head.trim());
  return m ? m[1].trim() : head.trim().slice(0, 8); // detached: short sha
}

// Walks up from `dir` looking for .git (a folder, or a file pointing at a worktree's git dir).
function gitInfo(dir) {
  let cur = dir;
  for (let i = 0; i < 40 && cur; i++) {
    const g = path.join(cur, '.git');
    const st = statOrNull(g);
    if (st && st.isDirectory()) return { top: cur, common: cur, branch: readHead(g) };
    if (st && st.isFile()) {
      const t = readText(g, 1024) || '';
      const m = /gitdir:\s*(.+)/.exec(t);
      if (m) {
        const gd = path.resolve(cur, m[1].trim());
        // <repo>/.git/worktrees/<name>  ->  <repo>
        const wm = /^(.*)[\\/]\.git[\\/]worktrees[\\/][^\\/]+$/.exec(gd);
        const commonDirFile = readText(path.join(gd, 'commondir'), 512);
        let common = wm ? wm[1] : cur;
        if (!wm && commonDirFile) common = path.dirname(path.resolve(gd, commonDirFile.trim()));
        return { top: cur, common, branch: readHead(gd) };
      }
    }
    const up = path.dirname(cur);
    if (up === cur) break;
    cur = up;
  }
  return null;
}

// { id, name, path, branch, top }
function resolveWorkspace(dir) {
  const d = norm(dir);
  if (!d || d.length < 3) return null;
  const k = key(d);
  const c = cache.get(k);
  if (c && Date.now() - c.at < TTL) return c.info;
  let info;
  const st = statOrNull(d);
  const probe = st && st.isDirectory() ? d : path.dirname(d);
  const g = gitInfo(probe);
  if (g) info = { id: key(norm(g.common)), name: path.basename(g.common), path: norm(g.common), top: norm(g.top), branch: g.branch, git: true };
  else info = { id: k, name: path.basename(d) || d, path: d, top: d, branch: '' };
  cache.set(k, { at: Date.now(), info });
  if (cache.size > 2000) cache.clear();
  return info;
}

// Folders that belong to the agent tools themselves, never to the work.
const os = require('os');
const INTERNAL_DIRS = ['.gemini', '.claude', '.codex', '.cursor', 'AppData'];
function internalPrefixes() {
  const home = os.homedir();
  return INTERNAL_DIRS.map((d) => path.join(home, d).toLowerCase());
}

// Picks the most likely working folder from a list of absolute paths a session touched.
// Paths may carry trailing text (they come from free-form tool arguments), so each is shortened to the
// longest prefix that exists. Folders inside a git repository count five times as much as loose folders.
function guessDir(paths) {
  const internal = internalPrefixes();
  const isInternal = (p) => {
    const lp = (process.platform === 'win32' ? p.replace(/\//g, '\\') : p).toLowerCase();
    return internal.some((d) => lp.startsWith(d));
  };
  const counts = new Map(), done = new Map();
  for (let p of paths) {
    if (!p || !/^([a-zA-Z]:[\\/]|\/)/.test(p)) continue;
    p = p.replace(/[\s.,;:)\]}'"`]+$/, '');
    if (p.length < 4 || isInternal(p)) continue;
    let top = done.get(p);
    if (top === undefined) {
      let q = p, st = statOrNull(q);
      for (let i = 0; !st && i < 12 && q.length > 3; i++) { q = path.dirname(q); st = statOrNull(q); }
      top = null;
      if (st && q.length > 3) {
        const w = resolveWorkspace(st.isDirectory() ? q : path.dirname(q));
        if (w && w.top.length > 3) top = w;
      }
      done.set(p, top);
    }
    if (!top) continue;
    const c = counts.get(top.top) || { n: 0, top: top.top };
    c.n += top.git ? 1 : 0.2; counts.set(top.top, c);
  }
  let best = null;
  for (const c of counts.values()) if (!best || c.n > best.n) best = c;
  return best ? best.top : '';
}

module.exports = { resolveWorkspace, guessDir, norm };
