'use strict';
// Rolling 8-day history of quota window percentages, persisted to a local JSON file.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { MIN, DAY, tryJSON } = require('./util');

const INTERVAL_MS = 10 * MIN;
const KEEP_MS = 8 * DAY;
const WINDOW_LABEL = { '5h': '5-hour window', week: 'Weekly', day: 'Daily', other: 'Window' };

function defaultHistoryFile() {
  return path.join(os.homedir(), '.config', 'agent-office', 'quota-history.json');
}

function slug(s) {
  return String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
}

function quotaWindowKey(q, w, seenInCard) {
  const base = String(q.id || q.tool || 'quota') + ':' + String(w.window || 'other');
  if (!seenInCard || !seenInCard.has(base)) return base;
  const extra = slug(w.label);
  if (extra && !seenInCard.has(base + ':' + extra)) return base + ':' + extra;
  let n = 2;
  while (seenInCard.has(base + ':' + n)) n++;
  return base + ':' + n;
}

function quotaWindowLabel(q, w) {
  const winLabel = w.label || WINDOW_LABEL[w.window] || String(w.window || 'Window');
  const provLabel = q.tool && q.label && q.label !== q.tool && String(q.id || '').includes(':')
    ? q.tool + ' ' + q.label
    : (q.tool || q.label || q.id || '');
  return (provLabel ? provLabel + ' ' : '') + winLabel;
}

class QuotaHistory {
  constructor(opts) {
    opts = opts || {};
    this.persist = opts.history !== false && !opts.demo;
    this.file = opts.file || opts.history_file || defaultHistoryFile();
    this.intervalMs = typeof opts.intervalMs === 'number' && opts.intervalMs > 0 ? opts.intervalMs : INTERVAL_MS;
    this.keepMs = typeof opts.keepMs === 'number' && opts.keepMs > 0 ? opts.keepMs : KEEP_MS;
    this.series = new Map(); // key -> { key, label, points: [[ts, left_pct], ...] }
    this.lastWrite = 0;
    this.dirty = false;
    this.writeErrLogged = false;
    if (this.persist) this.load();
  }

  load() {
    let raw;
    try { raw = fs.readFileSync(this.file, 'utf8'); } catch (e) { return; }
    const data = tryJSON(raw);
    if (!data || typeof data !== 'object') return;
    const items = Array.isArray(data.quota) ? data.quota : (Array.isArray(data) ? data : null);
    if (!items) return;
    for (const item of items) {
      if (!item || typeof item !== 'object' || typeof item.key !== 'string' || !item.key) continue;
      if (!Array.isArray(item.points)) continue;
      const pts = [];
      for (const pt of item.points) {
        if (!Array.isArray(pt) || pt.length < 2) continue;
        const ts = pt[0], pct = pt[1];
        if (typeof ts !== 'number' || !Number.isFinite(ts)) continue;
        if (typeof pct !== 'number' || !Number.isFinite(pct)) continue;
        pts.push([ts, pct]);
      }
      if (!pts.length) continue;
      pts.sort((a, b) => a[0] - b[0]);
      this.series.set(item.key, {
        key: item.key,
        label: typeof item.label === 'string' && item.label ? item.label : item.key,
        points: pts,
      });
    }
  }

  prune(now) {
    const cutoff = now - this.keepMs;
    for (const [key, entry] of this.series) {
      const pts = entry.points;
      if (!pts.length) { this.series.delete(key); continue; }
      if (pts[0][0] < cutoff) {
        let k = 0;
        while (k < pts.length && pts[k][0] < cutoff) k++;
        if (k > 0) {
          pts.splice(0, k);
          this.dirty = true;
        }
        if (!pts.length) this.series.delete(key);
      }
    }
  }

  record(quotas, nowOpt) {
    const now = typeof nowOpt === 'number' ? nowOpt : Date.now();
    this.prune(now);
    for (const q of Array.isArray(quotas) ? quotas : []) {
      if (!q || !Array.isArray(q.windows)) continue;
      const seenInCard = new Set();
      for (const w of q.windows) {
        if (!w || w.left_pct == null || typeof w.left_pct !== 'number' || !Number.isFinite(w.left_pct)) continue;
        const key = quotaWindowKey(q, w, seenInCard);
        seenInCard.add(key);
        const label = quotaWindowLabel(q, w);
        let entry = this.series.get(key);
        if (!entry) {
          entry = { key, label, points: [] };
          this.series.set(key, entry);
        } else {
          entry.label = label;
        }
        const last = entry.points.length ? entry.points[entry.points.length - 1] : null;
        if (!last || now - last[0] >= this.intervalMs) {
          entry.points.push([now, w.left_pct]);
          this.dirty = true;
        }
      }
    }
    if (this.persist && this.dirty && (!this.lastWrite || now - this.lastWrite >= this.intervalMs)) {
      this.save(now);
    }
  }

  save(nowOpt) {
    if (!this.persist) return false;
    const now = typeof nowOpt === 'number' ? nowOpt : Date.now();
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      const payload = { version: 1, updated: now, quota: this.list(now) };
      fs.writeFileSync(this.file, JSON.stringify(payload), 'utf8');
      this.lastWrite = now;
      this.dirty = false;
      return true;
    } catch (e) {
      this.lastWrite = now;
      if (!this.writeErrLogged) {
        this.writeErrLogged = true;
        console.error('[history] could not write ' + this.file + ': ' + ((e && e.message) || e));
      }
      return false;
    }
  }

  list(nowOpt) {
    const cutoff = typeof nowOpt === 'number' ? nowOpt - this.keepMs : -Infinity;
    const out = [];
    for (const entry of this.series.values()) {
      const points = [];
      for (const pt of entry.points) {
        if (pt[0] >= cutoff) points.push([pt[0], pt[1]]);
      }
      if (points.length) out.push({ key: entry.key, label: entry.label, points });
    }
    return out;
  }
}

module.exports = { QuotaHistory, defaultHistoryFile, quotaWindowKey, quotaWindowLabel, WINDOW_LABEL };
