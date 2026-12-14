'use strict';
// Small shared helpers. Everything here is synchronous, read-only and dependency free.
const fs = require('fs');
const path = require('path');

const SEC = 1e3, MIN = 60e3, HOUR = 3600e3, DAY = 24 * HOUR;

const oneLine = (s) => String(s == null ? '' : s).replace(/\s+/g, ' ').trim();
const cut = (s, n) => { s = String(s == null ? '' : s); return s.length > n ? s.slice(0, n - 1) + '…' : s; };
const short = (s, n) => cut(oneLine(s), n);
const stripBom = (s) => (s.charCodeAt(0) === 0xfeff ? s.slice(1) : s);
function tryJSON(s) { try { return JSON.parse(s); } catch (e) { return undefined; } }
function statOrNull(f) { try { return fs.statSync(f); } catch (e) { return null; } }
function listDir(d) { try { return fs.readdirSync(d, { withFileTypes: true }); } catch (e) { return null; } }
function readText(f, max) {
  try {
    if (!max) return stripBom(fs.readFileSync(f, 'utf8'));
    const fd = fs.openSync(f, 'r');
    try { const b = Buffer.alloc(max); const n = fs.readSync(fd, b, 0, max, 0); return stripBom(b.slice(0, n).toString('utf8')); }
    finally { fs.closeSync(fd); }
  } catch (e) { return null; }
}
function readJSONFile(f) { const t = readText(f); return t == null ? null : tryJSON(t.trim()) || null; }
function tailText(f, bytes) {
  const st = statOrNull(f); if (!st) return null;
  try {
    const fd = fs.openSync(f, 'r');
    try {
      const n = Math.min(bytes, st.size), b = Buffer.alloc(n);
      fs.readSync(fd, b, 0, n, st.size - n);
      let s = b.toString('utf8'); if (n < st.size) s = s.slice(s.indexOf('\n') + 1);
      return stripBom(s);
    } finally { fs.closeSync(fd); }
  } catch (e) { return null; }
}
function firstLine(s) {
  const lines = String(s || '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  return lines[0] || '';
}

// Incremental JSONL reader: each update() reads only the bytes appended since the last call and
// hands every complete line to onLine(text, offset, length). A half-written last line is kept for next time.
// `filter` (optional) is a cheap substring test run before the caller parses the line.
class JsonlTail {
  constructor(file, opts) {
    this.file = file; this.size = 0; this.mtimeMs = 0; this.offset = 0; this.rest = null;
    this.maxFirst = (opts && opts.maxFirst) || 0; // first read: only the last N bytes of a larger file
    this.partial = false; this.error = null;
    // optional: a regex tested against the first 64 bytes of each line; matching lines are skipped unread
    this.skipHead = (opts && opts.skipHead) || null;
    // optional: lines longer than maxLine go to onBig(buffer, start, end) instead of being decoded
    this.maxLine = (opts && opts.maxLine) || 0; this.onBig = (opts && opts.onBig) || null;
  }
  // returns false when nothing changed, 'reset' when the file was rewritten (caller must clear its state), true otherwise
  update(onLine) {
    const st = statOrNull(this.file);
    if (!st) { this.error = 'missing'; return false; }
    this.error = null;
    if (st.size === this.size && st.mtimeMs === this.mtimeMs) return false;
    let result = true;
    if (st.size < this.offset) { this.offset = 0; this.rest = null; this.partial = false; result = 'reset'; }
    let fd;
    try { fd = fs.openSync(this.file, 'r'); } catch (e) { this.error = e.code; return false; }
    try {
      let start = this.offset, skipFirst = false;
      if (start === 0 && this.maxFirst && st.size > this.maxFirst) { start = st.size - this.maxFirst; this.partial = true; skipFirst = true; }
      // read in 1 MB chunks so a large file never needs one large buffer
      const CHUNK = 1 << 20, buf = Buffer.alloc(Math.min(CHUNK, Math.max(1, st.size - start)));
      let carry = skipFirst ? null : this.rest, carryBase = skipFirst ? start : start - (this.rest ? this.rest.length : 0);
      let pos = start;
      while (pos < st.size) {
        const n = fs.readSync(fd, buf, 0, Math.min(buf.length, st.size - pos), pos);
        if (!n) break;
        let data = carry ? Buffer.concat([carry, buf.subarray(0, n)]) : buf.subarray(0, n);
        let p = 0;
        if (skipFirst) { const nl = data.indexOf(10); if (nl < 0) { carry = null; carryBase = pos + n; pos += n; continue; } p = nl + 1; skipFirst = false; }
        for (;;) {
          const nl = data.indexOf(10, p); if (nl < 0) break;
          let end = nl; if (end > p && data[end - 1] === 13) end--;
          if (end > p && !(this.skipHead && this.skipHead.test(data.toString('latin1', p, Math.min(end, p + 64))))) {
            if (this.onBig && end - p > this.maxLine) this.onBig(data, p, end);
            else onLine(data.toString('utf8', p, end), carryBase + p, end - p);
          }
          p = nl + 1;
        }
        carry = p < data.length ? Buffer.from(data.subarray(p)) : null;
        carryBase += p;
        pos += n;
      }
      if (carry && tryJSON(carry.toString('utf8'))) { onLine(carry.toString('utf8'), carryBase, carry.length); carry = null; carryBase = st.size; }
      this.rest = carry;
      this.offset = st.size;
    } catch (e) { this.error = e.code || String(e); }
    finally { fs.closeSync(fd); }
    this.size = st.size; this.mtimeMs = st.mtimeMs;
    return result;
  }
  readAt(off, len) {
    try {
      const fd = fs.openSync(this.file, 'r');
      try { const b = Buffer.alloc(len); fs.readSync(fd, b, 0, len, off); return b.toString('utf8'); } finally { fs.closeSync(fd); }
    } catch (e) { return null; }
  }
}

// Model name -> vendor. Unknown names land in "other" and still get their own row in the UI.
function vendorOf(model) {
  const m = String(model || '').toLowerCase();
  if (!m) return 'other';
  if (m.includes('claude') || /^(opus|sonnet|haiku|fable)/.test(m)) return 'anthropic';
  if (/^(gpt|o\d|codex|chatgpt|davinci)/.test(m) || m.includes('gpt-')) return 'openai';
  if (m.includes('gemini') || m.includes('gemma') || /neon|carbon|hydrogen/.test(m)) return 'google';
  if (m.includes('grok')) return 'xai';
  if (m.includes('mistral') || m.includes('codestral') || m.includes('devstral')) return 'mistral';
  if (m.includes('deepseek')) return 'deepseek';
  if (m.includes('qwen')) return 'qwen';
  if (m.includes('llama')) return 'meta';
  return 'other';
}

// Rolling token samples kept per session: [ts, model, total, in, cache, out, cw5?, cw1h?]. Only the last `keepMs`
// are kept. `in` includes cache writes; cw5 and cw1h (5-minute and 1-hour cache writes) are the parts of it that a
// vendor prices differently, added only when known.
class Samples {
  constructor() { this.list = []; }
  add(ts, model, tin, tcache, tout, cw5, cw1h) {
    if (!ts) return;
    const x = [ts, model || 'unknown', tin + tcache + tout, tin, tcache, tout];
    if (cw5 || cw1h) x.push(cw5 || 0, cw1h || 0);
    this.list.push(x);
  }
  prune(from) {
    if (!this.list.length || this.list[0][0] >= from) return;
    this.list.sort((a, b) => a[0] - b[0]);
    let k = 0; while (k < this.list.length && this.list[k][0] < from) k++;
    this.list.splice(0, k);
  }
}

// Where the Claude desktop app keeps its logs and data, derived from the home folder (not from %APPDATA%,
// so a test home stays isolated). Store installs on Windows keep data under AppData\Local\Claude-Data\claude_*.
function claudeAppDirs(home) {
  const logs = [], data = [];
  if (process.platform === 'win32') {
    const local = path.join(home, 'AppData', 'Local'), roaming = path.join(home, 'AppData', 'Roaming');
    logs.push(path.join(local, 'Claude', 'Logs'), path.join(roaming, 'Claude', 'logs'));
    for (const d of listDir(path.join(local, 'Claude-Data')) || []) if (d.isDirectory()) data.push(path.join(local, 'Claude-Data', d.name));
    data.push(path.join(roaming, 'Claude'));
  } else if (process.platform === 'darwin') {
    logs.push(path.join(home, 'Library', 'Logs', 'Claude'));
    data.push(path.join(home, 'Library', 'Application Support', 'Claude'));
  } else {
    logs.push(path.join(home, '.config', 'Claude', 'logs'));
    data.push(path.join(home, '.config', 'Claude'));
  }
  return { logs, data };
}

module.exports = {
  SEC, MIN, HOUR, DAY, oneLine, cut, short, stripBom, tryJSON, statOrNull, listDir, readText, readJSONFile,
  tailText, firstLine, JsonlTail, vendorOf, Samples, claudeAppDirs, path,
};
