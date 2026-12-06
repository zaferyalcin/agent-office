// Antigravity CLI reader: conversations in ~/.gemini/antigravity-cli/brain, optional runner job folders.
// Read only. Wrapped by antigravity.js, which maps its nodes onto the shared session shape.
'use strict';
const fs = require('fs');
const path = require('path');
const http = require('http');
const os = require('os');
const { exec } = require('child_process');

function defaultConfig() {
  return {
    brain: process.env.AGY_BRAIN || path.join(os.homedir(), '.gemini', 'antigravity-cli', 'brain'),
    out: process.env.AGY_OUT || '',
    usageCmd: process.env.AGY_USAGE_CMD || 'agy usage',
    noUsage: !!process.env.AGY_NO_USAGE,
  };
}
const CFG = {
  get brain() { return defaultConfig().brain; },
  get out() { return defaultConfig().out; },
  get usageCmd() { return defaultConfig().usageCmd; },
  get noUsage() { return defaultConfig().noUsage; },
};
const SEC = 1e3, MIN = 60e3, HOUR = 3600e3;
const TAIL_FIRST = 5 * 1024 * 1024;   // files bigger than this: first read only the tail
const HEAD_BYTES = 256 * 1024;        // ...plus this much of the head (first prompt)
// unfinished and silent this long: no longer "stalled" (no alert), reported as failed / abandoned
const abandonedAfter = () => (Number(process.env.AGY_ABANDON_MIN) || 90) * 60e3;
const BUILTIN_TYPES = new Set(['self', 'research', 'image-generator']);
const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

// ---------------------------------------------------------------- small helpers
const oneLine = (s) => String(s == null ? '' : s).replace(/\s+/g, ' ').trim();
const cut = (s, n) => { s = String(s == null ? '' : s); return s.length > n ? s.slice(0, n - 1) + '\u2026' : s; };
const short = (s, n) => cut(oneLine(s), n);
const stripBom = (s) => (s.charCodeAt(0) === 0xfeff ? s.slice(1) : s);
function tryJSON(s) { try { return JSON.parse(s); } catch (e) { return undefined; } }
function readText(f, max) {
  try {
    if (!max) return stripBom(fs.readFileSync(f, 'utf8'));
    const fd = fs.openSync(f, 'r');
    try { const b = Buffer.alloc(max); const n = fs.readSync(fd, b, 0, max, 0); return stripBom(b.slice(0, n).toString('utf8')); }
    finally { fs.closeSync(fd); }
  } catch (e) { return null; }
}
function readJSONFile(f) { const t = readText(f); return t == null ? null : tryJSON(t.trim()) || null; }
function statOrNull(f) { try { return fs.statSync(f); } catch (e) { return null; } }
function listDir(d) { try { return fs.readdirSync(d, { withFileTypes: true }); } catch (e) { return null; } }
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
function family(m) {
  m = String(m || '').toLowerCase();
  if (m.startsWith('claude')) return 'claude';
  if (m.startsWith('gpt') || m.startsWith('o1') || m.startsWith('o3') || m.startsWith('o4')) return 'gpt';
  if (m.startsWith('gemini') || /neon|carbon|hydrogen/.test(m)) return 'gemini';
  return 'other';
}
// tool-call args arrive as an object whose values are JSON-encoded strings
function decodeArgs(args) {
  const out = {};
  if (!args || typeof args !== 'object') return out;
  for (const k of Object.keys(args)) {
    const v = args[k];
    if (typeof v === 'string') { const d = tryJSON(v); out[k] = d === undefined ? v : d; } else out[k] = v;
  }
  return out;
}
function firstString(o) { for (const k in o) if (typeof o[k] === 'string' && o[k]) return o[k]; return ''; }
function argShort(name, a) {
  switch (name) {
    case 'read_file': case 'write_file': case 'edit_file': case 'view_file':
      return a.Path || a.TargetFile || a.AbsolutePath || a.File || firstString(a);
    case 'run_command': return (a.BypassSandbox === true || a.BypassSandbox === 'true' ? '[unsandboxed] ' : '') + (a.CommandLine || '');
    case 'invoke_subagent': return (a.TypeName || '?') + (a.Role ? ' \u00b7 ' + a.Role : '') + ': ' + oneLine(a.Prompt || '');
    case 'send_message': return '\u2192 ' + String(a.Recipient || '').slice(0, 8) + ': ' + oneLine(a.Message || '');
    case 'search_web': return a.query || '';
    case 'manage_task': case 'manage_subagents': return [a.Action, a.TaskId, Array.isArray(a.ConversationIds) ? a.ConversationIds.join(',') : ''].filter(Boolean).join(' ');
    case 'update_steps': return Array.isArray(a.steps) ? a.steps.length + ' steps' : '';
    case 'schedule': return a.DurationSeconds ? a.DurationSeconds + ' s: ' + oneLine(a.Prompt || '') : oneLine(a.Prompt || a.CronExpression || '');
    default: return firstString(a);
  }
}
function stripTimes(content) {
  // GENERIC results start with one or two "Created At / Completed At" pairs
  return content.replace(/^(?:Created At: \S+\s*\nCompleted At: \S+\s*\n?)+/, '');
}
function cleanUserText(c) {
  const m = /<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/.exec(c);
  if (m) return m[1];
  return c.replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/g, '').replace(/<\/?[A-Z_]+>/g, '').trim();
}
function parseSystemMessage(c) {
  const m = /\[Message\] timestamp=(\S+) sender=(\S+) priority=\S+ content=([\s\S]*)/.exec(c);
  if (!m) return { text: c.replace(/<\/?SYSTEM_MESSAGE>/g, '').replace(/^The following is a [\s\S]*?attention to\.\s*/, '') };
  return { sender: m[2], mts: Date.parse(m[1]) || 0, text: m[3].replace(/\s*<\/SYSTEM_MESSAGE>\s*$/, '') };
}

// ---------------------------------------------------------------- transcript parsing (compact steps)
function compactStep(o, lineOff, lineLen) {
  const s = {
    i: typeof o.step_index === 'number' ? o.step_index : -1,
    type: o.type || '?', st: o.status || '', ts: Date.parse(o.created_at) || 0,
    off: lineOff, ll: lineLen,
  };
  if (o.model) s.model = o.model;
  if (o.input_tokens || o.cache_read_tokens || o.output_tokens) {
    s.tin = o.input_tokens || 0; s.tc = o.cache_read_tokens || 0; s.tout = o.output_tokens || 0;
  }
  const content = typeof o.content === 'string' ? o.content : '';
  s.len = content.length;
  if (Array.isArray(o.truncated_fields) && o.truncated_fields.length) s.trunc = 1;
  if (s.type === 'GENERIC') {
    const m = /^Created At: (\S+)\s*\nCompleted At: (\S+)/.exec(content);
    if (m) { const a = Date.parse(m[1]), b = Date.parse(m[2]); if (a && b) { s.t0 = a; s.dur = Math.max(0, b - a); } }
    const body = stripTimes(content);
    if (s.st === 'ERROR' || /^Encountered error/.test(body)) s.err = 1;
    const c = /Created the following subagent:\s*\{[\s\S]*?"conversationId":\s*"([0-9a-f-]{36})"/.exec(body);
    if (c) s.child = c[1];
    s.text = cut(body.trim(), 300);
  } else if (s.type === 'USER_INPUT') {
    const t = cleanUserText(content); s.text = cut(t, 300); s.big = cut(t, 4096);
  } else if (s.type === 'SYSTEM_MESSAGE') {
    const p = parseSystemMessage(content);
    if (p.sender) s.sender = p.sender;
    s.text = cut(p.text, 300); s.big = cut(p.text, 4096);
  } else if (s.type === 'PLANNER_RESPONSE') {
    s.text = cut(content.trim(), 300);
    if (o.thinking) s.think = cut(oneLine(o.thinking), 200);
    if (Array.isArray(o.tool_calls) && o.tool_calls.length) {
      s.calls = o.tool_calls.map((tc) => {
        const a = decodeArgs(tc.args), c = { n: tc.name || '?', a: short(argShort(tc.name, a), 220) };
        if (tc.name === 'write_file' || tc.name === 'edit_file') {
          c.file = a.Path || a.TargetFile || '';
          c.op = tc.name === 'write_file' && !(a.Overwrite === true || a.Overwrite === 'true' || a.Append === true || a.Append === 'true') ? 'created' : 'edited';
        }
        if (tc.name === 'run_command') c.cmd = cut(oneLine(a.CommandLine || ''), 400);
        if (tc.name === 'invoke_subagent') { c.big = cut(String(a.Prompt || ''), 4096); c.role = a.Role || ''; c.type = a.TypeName || ''; }
        if (tc.name === 'send_message') { c.to = a.Recipient || ''; c.big = cut(String(a.Message || ''), 4096); }
        return c;
      });
    } else if (content) s.big = cut(content.trim(), 4096);
  } else {
    s.text = cut(content.trim(), 300);
  }
  return s;
}

class Transcript {
  constructor(id, file) {
    this.id = id; this.file = file;
    this.size = 0; this.mtimeMs = 0; this.offset = 0; this.rest = null;
    this.map = new Map(); this.steps = []; this.partial = false; this.badLines = 0; this.version = 0;
    this.error = null;
  }
  // Read only bytes appended since the last call. A trailing half-written line is kept for next time.
  update() {
    const st = statOrNull(this.file);
    if (!st) { this.error = 'missing'; return false; }
    this.error = null;
    if (st.size === this.size && st.mtimeMs === this.mtimeMs) return false;
    if (st.size < this.offset) { // rewritten / truncated: start over
      this.offset = 0; this.rest = null; this.map.clear(); this.partial = false;
    }
    let fd;
    try { fd = fs.openSync(this.file, 'r'); } catch (e) { this.error = e.code; return false; }
    try {
      if (this.offset === 0 && st.size > TAIL_FIRST) {
        // huge file, first read: head (for the first prompt) + tail
        const hb = Buffer.alloc(Math.min(HEAD_BYTES, st.size));
        fs.readSync(fd, hb, 0, hb.length, 0);
        const lastNl = hb.lastIndexOf(10);
        if (lastNl > 0) this._ingest(hb.slice(0, lastNl + 1), 0, false);
        const start = st.size - TAIL_FIRST;
        const tb = Buffer.alloc(TAIL_FIRST);
        fs.readSync(fd, tb, 0, TAIL_FIRST, start);
        const nl = tb.indexOf(10);
        this.partial = true;
        this.offset = start + nl + 1;
        this.rest = null;
        this._ingest(tb.slice(nl + 1), this.offset, true);
      } else if (st.size > this.offset) {
        const len = st.size - this.offset, b = Buffer.alloc(len);
        let got = 0; while (got < len) { const n = fs.readSync(fd, b, got, len - got, this.offset + got); if (!n) break; got += n; }
        this._ingest(b.slice(0, got), this.offset, true);
      }
    } catch (e) { this.error = e.code || String(e); }
    finally { fs.closeSync(fd); }
    this.size = st.size; this.mtimeMs = st.mtimeMs;
    this.steps = [...this.map.values()].sort((a, b) => a.i - b.i);
    // token-bearing steps without a model field inherit the model of the step before them
    let lastModel = null;
    for (const s of this.steps) { if (s.model) lastModel = s.model; else if (s.tin != null && lastModel) s.model = lastModel; }
    this.version++;
    return true;
  }
  _ingest(buf, base, advance) {
    let data = buf, dataBase = base;
    if (advance && this.rest && this.rest.length) { data = Buffer.concat([this.rest, buf]); dataBase = base - this.rest.length; }
    let pos = 0;
    for (;;) {
      const nl = data.indexOf(10, pos);
      if (nl < 0) break;
      this._line(data, pos, nl, dataBase);
      pos = nl + 1;
    }
    let rest = data.slice(pos);
    // a final line without "\n" that already parses is complete (writer may not end with a newline)
    if (rest.length && this._line(data, pos, data.length, dataBase, true)) { pos = data.length; rest = Buffer.alloc(0); }
    // offset = end of the bytes read so far; the unfinished tail is kept in `rest` and prepended next time
    if (advance) { this.rest = rest.length ? Buffer.from(rest) : null; this.offset = dataBase + data.length; }
  }
  _line(data, a, b, base, quiet) {
    let end = b; if (end > a && data[end - 1] === 13) end--;
    if (end <= a) return false;
    const o = tryJSON(data.toString('utf8', a, end));
    if (!o || typeof o !== 'object') { if (!quiet) this.badLines++; return false; }
    const s = compactStep(o, base + a, end - a);
    if (s.i < 0) s.i = this.map.size ? Math.max(...this.map.keys()) + 1 : 0;
    this.map.set(s.i, s);
    return true;
  }
}

// ---------------------------------------------------------------- conversation summary
function summarize(tr) {
  const steps = tr.steps;
  const sum = {
    first: 0, last: 0, steps: steps.length, maxIndex: steps.length ? steps[steps.length - 1].i : -1,
    tokens: { in: 0, cache: 0, out: 0 }, models: {}, tools: {}, files: new Map(), commands: [],
    firstUser: null, firstSys: null, finalText: null, lastStep: null, lastResult: null,
    spawned: [], sentTo: {}, partial: tr.partial, pendingRunning: false,
  };
  const cmdSet = new Set();
  for (const s of steps) {
    if (s.ts) { if (!sum.first || s.ts < sum.first) sum.first = s.ts; if (s.ts > sum.last) sum.last = s.ts; }
    if (s.t0 && s.dur != null && s.t0 + s.dur > sum.last) sum.last = s.t0 + s.dur;
    if (s.tin != null) {
      sum.tokens.in += s.tin; sum.tokens.cache += s.tc; sum.tokens.out += s.tout;
      const m = s.model || 'unknown', mm = sum.models[m] || (sum.models[m] = { in: 0, cache: 0, out: 0 });
      mm.in += s.tin; mm.cache += s.tc; mm.out += s.tout;
    }
    if (!sum.firstUser && s.type === 'USER_INPUT') sum.firstUser = s;
    if (!sum.firstSys && s.type === 'SYSTEM_MESSAGE' && s.sender && UUID_RE.test(s.sender)) sum.firstSys = s;
    if (s.calls) for (const c of s.calls) {
      sum.tools[c.n] = (sum.tools[c.n] || 0) + 1;
      if (c.file) { const prev = sum.files.get(c.file); sum.files.set(c.file, prev === 'created' ? 'created' : c.op); }
      if (c.cmd && !cmdSet.has(c.cmd)) { cmdSet.add(c.cmd); sum.commands.push(c.cmd); }
      if (c.n === 'send_message' && c.to) sum.sentTo[c.to] = { ts: s.ts, big: c.big };
    }
    if (s.child) sum.spawned.push({ child: s.child, i: s.i });
    if (s.type === 'GENERIC') sum.lastResult = s;
    if (s.type === 'PLANNER_RESPONSE' && !s.calls && s.big) sum.finalText = { ts: s.ts, big: s.big };
  }
  // the model reported for a conversation: the one that produced most output tokens
  let best = null, bestOut = -1;
  for (const m in sum.models) if (sum.models[m].out > bestOut) { best = m; bestOut = sum.models[m].out; }
  sum.model = best;
  sum.lastStep = steps.length ? steps[steps.length - 1] : null;
  return sum;
}

// ---------------------------------------------------------------- collector
class Collector {
  constructor(cfg) {
    const base = defaultConfig();
    this.cfg = { ...base };
    if (cfg) {
      for (const k of Object.keys(cfg)) {
        if (cfg[k] !== undefined) this.cfg[k] = cfg[k];
      }
    }
    this.transcripts = new Map();   // id -> Transcript
    this.summaries = new Map();     // id -> {version, sum}
    this.subMeta = new Map();       // childId -> {parent, typeName, role, state, spawnStepIndex}
    this.subDirCache = new Map();   // parentId -> {mtimeMs, files}
    this.runCache = new Map();      // folder -> {sig, data}
    this.quota = { checked: 0, tried: 0, groups: [], error: null };
    this.quotaBusy = false;
    this.cache = null; this.cacheTs = 0;
  }

  // ---- agy usage (at most once a minute, async, never blocks a request)
  refreshQuota(force) {
    if (this.cfg.noUsage || this.quotaBusy) return;
    if (!force && Date.now() - this.quota.tried < MIN) return;
    this.quotaBusy = true; this.quota.tried = Date.now();
    exec(this.cfg.usageCmd, { timeout: 45 * SEC, windowsHide: true, maxBuffer: 1 << 20 }, (err, stdout, stderr) => {
      this.quotaBusy = false;
      const groups = parseUsage(String(stdout || ''));
      if (groups.length) { this.quota.groups = groups; this.quota.checked = Date.now(); this.quota.error = null; }
      else this.quota.error = short((err && err.message) || stderr || 'no output from agy usage', 200);
    });
  }

  scanBrain() {
    const ents = listDir(this.cfg.brain);
    if (!ents) return false;
    const seen = new Set();
    for (const e of ents) {
      if (!e.isDirectory() || !UUID_RE.test(e.name)) continue;
      const id = e.name;
      const dir = path.join(this.cfg.brain, id);
      let tr = this.transcripts.get(id);
      if (!tr && this.cfg.windowMs) {
        // conversations untouched for longer than the window are never parsed
        const tst = statOrNull(path.join(dir, '.system_generated', 'logs', 'transcript.jsonl'));
        if (!tst || tst.mtimeMs < Date.now() - this.cfg.windowMs) continue;
      }
      seen.add(id);
      if (!tr) { tr = new Transcript(id, path.join(dir, '.system_generated', 'logs', 'transcript.jsonl')); this.transcripts.set(id, tr); }
      tr.update();
      this.scanSubagents(id, path.join(dir, '.system_generated', 'subagents'));
    }
    for (const id of [...this.transcripts.keys()]) if (!seen.has(id)) { this.transcripts.delete(id); this.summaries.delete(id); }
    return true;
  }
  scanSubagents(parent, dir) {
    const st = statOrNull(dir);
    if (!st) return;
    const c = this.subDirCache.get(parent);
    if (c && c.mtimeMs === st.mtimeMs && Date.now() - c.read < 15 * SEC) return;
    const ents = listDir(dir) || [];
    for (const e of ents) {
      if (!e.name.endsWith('.json')) continue;
      const j = readJSONFile(path.join(dir, e.name));
      if (!j || !j.conversationId) continue;
      const d = j.subagentDescriptor || {};
      this.subMeta.set(j.conversationId, { parent, typeName: d.typeName || '', role: d.role || '', state: j.state || '', spawn: j.spawnStepIndex });
    }
    this.subDirCache.set(parent, { mtimeMs: st.mtimeMs, read: Date.now() });
  }
  summary(id) {
    const tr = this.transcripts.get(id); if (!tr) return null;
    const c = this.summaries.get(id);
    if (c && c.version === tr.version) return c.sum;
    const sum = summarize(tr); this.summaries.set(id, { version: tr.version, sum }); return sum;
  }

  // ---- agy-out runner folders: <stamp>-<agent>/{status.json, run.json, task.md, response.md}
  scanRuns() {
    if (!this.cfg.out) return [];
    const ents = listDir(this.cfg.out);
    if (!ents) return null;
    const runs = [];
    for (const e of ents) {
      if (!e.isDirectory()) continue;
      const m = /^(\d{8})-(\d{6})-(.+)$/.exec(e.name);
      if (!m) continue;
      const dir = path.join(this.cfg.out, e.name);
      const sSt = statOrNull(path.join(dir, 'status.json')), rSt = statOrNull(path.join(dir, 'run.json')), tSt = statOrNull(path.join(dir, 'task.md'));
      const sig = [sSt && sSt.mtimeMs, rSt && rSt.mtimeMs, tSt && tSt.mtimeMs].join('|');
      const c = this.runCache.get(e.name);
      if (c && c.sig === sig) { runs.push(c.data); continue; }
      const d = m[1], t = m[2];
      const started = new Date(+d.slice(0, 4), +d.slice(4, 6) - 1, +d.slice(6, 8), +t.slice(0, 2), +t.slice(2, 4), +t.slice(4, 6)).getTime();
      const status = readJSONFile(path.join(dir, 'status.json'));
      const run = readJSONFile(path.join(dir, 'run.json'));
      const taskTxt = readText(path.join(dir, 'task.md'), 16384);
      const data = {
        folder: e.name, dir, agent: (status && status.agent) || m[3], started,
        status, run, conv: (run && run.conversation_id) || null,
        task: taskTitle(taskTxt), updated: status && status.updated ? Date.parse(status.updated) || 0 : 0,
      };
      this.runCache.set(e.name, { sig, data });
      runs.push(data);
    }
    return runs;
  }

  collect(force) {
    const now = Date.now();
    if (!force && this.cache && now - this.cacheTs < 1000) return this.cache;
    const brainOk = this.scanBrain();
    const runs = this.scanRuns();
    if (brainOk) this.refreshQuota();
    const agents = this.build(runs || [], now);
    const state = {
      now, version: 2,
      sources: {
        brain_ok: brainOk, agyout_ok: runs != null, usage_ok: !this.quota.error && !!this.quota.checked,
        brain: this.cfg.brain, agyout: this.cfg.out,
        usage_error: this.quota.error, bad_lines: [...this.transcripts.values()].reduce((n, t) => n + t.badLines, 0),
      },
      quota: { checked: this.quota.checked, groups: this.quota.groups, error: this.quota.error },
      
      agents,
      ...aggregate(agents, this, now),
    };
    this.cache = state; this.cacheTs = now;
    return state;
  }

  build(runs, now) {
    const nodes = new Map();
    const runByConv = new Map(), runByFolder = new Map();
    for (const r of runs) { r.used = false; runByFolder.set(r.folder, r); if (r.conv) runByConv.set(r.conv, r); }
    // conversations
    for (const [id] of this.transcripts) {
      const sum = this.summary(id);
      if (!sum || (!sum.steps && this.transcripts.get(id).error)) continue;
      const n = baseNode(id, sum);
      const meta = this.subMeta.get(id);
      const firstText = sum.firstUser ? sum.firstUser.big || sum.firstUser.text : '';
      // runner job? (run.json, else the first prompt names its agy-out folder)
      let run = runByConv.get(id);
      if (!run && firstText) {
        const m = /agy-out[\\/]+(\d{8}-\d{6}-[^\\/\s]+)[\\/]/.exec(firstText);
        if (m && runByFolder.has(m[1])) { run = runByFolder.get(m[1]); if (!run.conv) run.conv = id; }
      }
      if (meta) {
        n.parent = meta.parent; n.kind = BUILTIN_TYPES.has(meta.typeName) ? 'inline' : 'subagent';
        n.name = meta.typeName || 'subagent'; n.role = meta.role; n.sub_state = meta.state;
      } else if (sum.firstSys && !sum.firstUser) {
        n.parent = sum.firstSys.sender.split('/')[0]; n.kind = 'inline'; n.name = 'subagent';
      } else if (run) {
        n.kind = 'runner'; n.name = run.agent; n.out = run.dir; n.run = run; run.used = true;
      } else if (/you are the producer/i.test(firstText)) {
        n.kind = 'producer'; n.name = 'producer';
      } else { n.kind = 'session'; n.name = 'agy session'; }
      // task title
      if (n.kind === 'runner' && run.task) n.task = run.task;
      else if (n.kind === 'producer') { const m = /TASKS-([\w.-]+?)\.md/i.exec(firstText); n.task = m ? 'Producer: ' + m[1] : short(firstText, 160); }
      else if (sum.firstSys && n.parent) n.task = (n.role ? n.role + ' \u2014 ' : '') + short(firstLine(sum.firstSys.big || sum.firstSys.text), 160);
      else n.task = short(firstLine(firstText), 160);
      nodes.set(id, n);
    }
    // runner folders without a transcript (yet)
    for (const r of runs) {
      if (r.used || (r.conv && nodes.has(r.conv))) continue;
      const id = 'run:' + r.folder;
      nodes.set(id, {
        id, name: r.agent, kind: 'runner', role: '', model: null, models: {}, parent: null, children: [],
        started: r.started, last: Math.max(r.updated || 0, r.started), steps: (r.status && r.status.steps) || 0,
        task: r.task || r.folder, tokens: { in: 0, cache: 0, out: 0 }, tools: {}, n_files: 0, n_commands: 0,
        out: r.dir, run: r, partial: false, no_transcript: true,
      });
      if (r.run && r.run.usage) { const u = r.run.usage; nodes.get(id).tokens = { in: u.input_tokens || 0, cache: u.cache_read_tokens || 0, out: u.output_tokens || 0 }; }
    }
    // children links
    for (const n of nodes.values()) if (n.parent && !nodes.has(n.parent)) n.parent_missing = n.parent;
    for (const n of nodes.values()) if (n.parent && nodes.has(n.parent)) nodes.get(n.parent).children.push(n.id);
    // edge labels
    for (const n of nodes.values()) {
      if (!n.parent || !nodes.has(n.parent)) continue;
      const meta = this.subMeta.get(n.id);
      n.edge_label = n.role || (meta && meta.role) || short(firstLine(n.task), 60);
    }
    // state (children first so parents can see them)
    const order = topoOrder(nodes);
    for (const n of order) deriveState(n, nodes, now);
    // roll-ups
    const rateCut = now - 5 * MIN;
    for (const n of order) {
      const own = n.tokens; const tree = { in: own.in, cache: own.cache, out: own.out };
      n.rate_per_min = Math.round(this.windowTokens(n.id, rateCut) / 5);
      let rt = n.rate_per_min;
      for (const c of n.children) { const k = nodes.get(c); tree.in += k.tokens_tree.in; tree.cache += k.tokens_tree.cache; tree.out += k.tokens_tree.out; rt += k.rate_per_min_tree; }
      n.tokens_tree = tree; n.rate_per_min_tree = rt;
    }
    const list = [...nodes.values()].map((n) => { delete n.run; delete n._sum; return n; });
    list.sort((a, b) => b.last - a.last);
    return list;
  }
  windowTokens(id, from) {
    const tr = this.transcripts.get(id); if (!tr) return 0;
    let n = 0; const st = tr.steps;
    for (let k = st.length - 1; k >= 0; k--) { const s = st[k]; if (s.ts && s.ts < from) break; if (s.tin != null) n += s.tin + s.tc + s.tout; }
    return n;
  }

  // ---- on-demand detail for the inspector
  trace(id, limit) {
    this.collect();
    const node = this.cache.agents.find((a) => a.id === id);
    if (!node) return null;
    const tr = this.transcripts.get(id);
    const res = { id, total: 0, rows: [], task_full: null, result: null, files: [], commands: [], messages: [], events: [], extra: [] };
    const runDir = node.out || null;
    if (runDir) {
      res.events = readEvents(path.join(this.cfg.out, 'events.log'), runDir).concat(readEvents(path.join(runDir, 'events.log'), null));
      res.task_full = readText(path.join(runDir, 'task.md'), 8192);
      const resp = readText(path.join(runDir, 'response.md'), 8192);
      if (resp && resp.trim()) res.result = resp;
      const err = readText(path.join(runDir, 'stderr.log'), 4096);
      if (err && err.trim()) res.extra.push({ title: 'stderr.log', text: err });
    }
    if (node.kind === 'producer' && this.cfg.out) {
      for (const f of ['producer-log.md', 'producer-report.md']) {
        const t = tailText(path.join(this.cfg.out, f), 6144);
        if (t != null) res.extra.push({ title: f, text: t });
      }
    }
    if (!tr) return res;
    const sum = this.summary(id);
    const rows = buildRows(tr.steps, this);
    res.total = rows.length;
    res.rows = limit === 'all' ? rows : rows.slice(-(Number(limit) || 20));
    res.files = [...sum.files].map(([p, op]) => ({ path: p, op })).slice(0, 300);
    res.commands = sum.commands.slice(-200);
    res.partial = tr.partial;
    // messages with the parent (task in, notes, result out) and with children
    const msgs = [];
    const inbox = readInbox(path.join(this.cfg.brain, id, '.system_generated', 'messages'));
    if (node.parent) {
      for (const m of inbox) if (m.sender && m.sender.split('/')[0] === node.parent) msgs.push({ dir: 'in', peer: node.parent, ts: m.ts, text: m.text });
      for (const s of tr.steps) if (s.calls) for (const c of s.calls) if (c.n === 'send_message' && c.to === node.parent) msgs.push({ dir: 'out', peer: node.parent, ts: s.ts, text: c.big || c.a });
    } else if (sum.firstUser) {
      msgs.push({ dir: 'in', peer: null, ts: sum.firstUser.ts, text: sum.firstUser.big || sum.firstUser.text });
    }
    for (const c of node.children) {
      for (const s of tr.steps) if (s.calls) for (const k of s.calls) if (k.to === c) msgs.push({ dir: 'to-child', peer: c, ts: s.ts, text: k.big || k.a });
      for (const m of inbox) if (m.sender && m.sender.split('/')[0] === c) msgs.push({ dir: 'from-child', peer: c, ts: m.ts, text: m.text });
    }
    msgs.sort((a, b) => a.ts - b.ts);
    res.messages = msgs.slice(-60);
    if (!res.task_full) { const first = msgs.find((m) => m.dir === 'in'); res.task_full = first ? first.text : (sum.firstSys ? sum.firstSys.big : null); }
    if (!res.result) {
      const outs = msgs.filter((m) => m.dir === 'out');
      if (outs.length && (!sum.finalText || outs[outs.length - 1].ts >= sum.finalText.ts - 60 * SEC)) res.result = outs[outs.length - 1].text;
      else if (sum.finalText) res.result = sum.finalText.big;
    }
    return res;
  }
  expand(id, i) {
    const tr = this.transcripts.get(id); if (!tr) return null;
    const s = tr.map.get(i); if (!s) return null;
    let o = null;
    try {
      const fd = fs.openSync(tr.file, 'r');
      try { const b = Buffer.alloc(s.ll); fs.readSync(fd, b, 0, s.ll, s.off); o = tryJSON(b.toString('utf8')); } finally { fs.closeSync(fd); }
    } catch (e) { /* fall through */ }
    if (o && s.trunc) {
      // the compact log cut this step; the full log has it
      const full = path.join(path.dirname(tr.file), 'transcript_full.jsonl');
      const st = statOrNull(full);
      if (st && st.size < 200 * 1024 * 1024) {
        const txt = readText(full) || '';
        const key = '"step_index":' + i + ',';
        for (const line of txt.split('\n')) if (line.includes(key)) { const f = tryJSON(line); if (f && f.step_index === i) { o = f; break; } }
      }
    }
    if (!o) return null;
    let text = typeof o.content === 'string' ? o.content : '';
    if (o.type === 'GENERIC') text = stripTimes(text);
    if (o.type === 'USER_INPUT') text = cleanUserText(text);
    if (o.type === 'SYSTEM_MESSAGE') text = parseSystemMessage(text).text;
    if (Array.isArray(o.tool_calls) && o.tool_calls.length) {
      text += (text ? '\n\n' : '') + o.tool_calls.map((c) => {
        const a = decodeArgs(c.args);
        return '\u25b8 ' + c.name + '\n' + Object.keys(a).map((k) => '  ' + k + ': ' + (typeof a[k] === 'string' ? a[k] : JSON.stringify(a[k]))).join('\n');
      }).join('\n\n');
    }
    if (o.thinking) text = '[thinking]\n' + o.thinking + '\n\n' + text;
    return { i, text: cut(text, 20480), len: text.length };
  }
}

function firstLine(s) {
  const lines = String(s || '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  return lines[0] || '';
}
// task.md title: "Task: ..." line, else the line after a "## Task" heading, else the first line that is not boilerplate
function taskTitle(txt) {
  if (!txt) return null;
  const raw = txt.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const plain = (l) => l.replace(/^#+\s*/, '').trim();
  for (const l of raw) { const m = /^#*\s*task:\s*(.+)/i.exec(l); if (m) return short(m[1], 160); }
  for (let k = 0; k < raw.length - 1; k++) {
    if (/^#+\s*(your |the )?task\s*$/i.test(raw[k])) { const nx = raw.slice(k + 1).find((l) => !/^#/.test(l)); if (nx) return short(nx, 160); }
  }
  for (const l of raw) { const p = plain(l); if (/^(task for |your role|role$|rules?\b|context\b|```)/i.test(p)) continue; return short(p, 160); }
  return null;
}
function baseNode(id, sum) {
  return {
    id, name: '', kind: '', role: '', model: sum.model, models: sum.models, parent: null, children: [],
    started: sum.first, last: sum.last, steps: sum.steps, task: '',
    tokens: sum.tokens, tools: sum.tools, n_files: sum.files.size, n_commands: sum.commands.length,
    partial: sum.partial, _sum: sum,
  };
}
function topoOrder(nodes) {
  const out = [], seen = new Set();
  const visit = (n, depth) => {
    if (seen.has(n.id) || depth > 50) return; seen.add(n.id);
    for (const c of n.children) visit(nodes.get(c), depth + 1);
    out.push(n);
  };
  for (const n of nodes.values()) visit(n, 0);
  return out;
}
// State rules (first match wins), see README: failed / done / stalled / idle / working.
function deriveState(n, nodes, now) {
  const sum = n._sum, run = n.run, rs = run && run.status && run.status.state;
  if (run && run.updated > n.last) n.last = run.updated;
  if (run && run.status) n.note = run.status.note || '';
  const age = now - (n.last || n.started || 0);
  const last = sum && sum.lastStep;
  let state, why = '';
  if (rs === 'failed') { state = 'failed'; why = 'runner reported failed'; }
  else if (rs === 'stalled') { state = 'stalled'; why = 'runner reported stalled'; }
  else if (rs === 'done') { state = 'done'; why = 'runner reported done'; }
  else if (last && last.type === 'PLANNER_RESPONSE' && last.st === 'CANCELED') { state = 'done'; why = 'canceled'; }
  else if (last && last.type === 'PLANNER_RESPONSE' && !last.calls && last.st !== 'RUNNING') { state = 'done'; why = 'final answer'; }
  else if (last && last.err && age > 2 * MIN) { state = 'failed'; why = 'last step is an error'; }
  else if (age <= MIN) state = 'working';
  else if (last && last.st === 'RUNNING' && age < 30 * MIN) { state = 'working'; why = 'tool call in progress'; }
  else if (age <= 10 * MIN) { state = 'idle'; why = 'no step for ' + Math.round(age / SEC) + ' s'; }
  else if (age <= abandonedAfter()) { state = 'stalled'; why = 'no step for ' + Math.round(age / MIN) + ' min'; }
  else { state = 'failed'; why = 'abandoned: no final answer'; }
  // an orchestrator that answered but still has live children is waiting on them
  if (state === 'done' && why === 'final answer' && n.children.length) {
    const live = n.children.map((c) => nodes.get(c)).filter((c) => c.state === 'working' || c.state === 'idle');
    if (live.length) { state = live.some((c) => c.state === 'working') ? 'working' : 'idle'; why = 'waiting on ' + live.length + ' subagent' + (live.length > 1 ? 's' : ''); }
  }
  n.state = state; n.state_why = why;
  n.ended = state === 'done' || state === 'failed' ? n.last : null;
  if (sum && sum.finalText && state === 'done') n.result_short = short(sum.finalText.big, 240);
}

function buildRows(steps, col) {
  // one row per tool call (duration and result from its GENERIC step), plus prompts, messages and answers
  const rows = []; const queue = [];
  let prevTs = 0; const first = steps.length ? steps[0].ts : 0;
  for (const s of steps) {
    if (s.type === 'PLANNER_RESPONSE') {
      const think = s.ts && prevTs ? Math.max(0, s.ts - prevTs) : null;
      const tok = s.tin != null ? { tin: s.tin, tc: s.tc, tout: s.tout } : {};
      if (s.calls && s.calls.length) {
        s.calls.forEach((c, k) => {
          const r = { key: s.i + '.' + k, i: s.i, ts: s.ts, kind: c.n === 'invoke_subagent' ? 'sub' : 'tool', tool: c.n, arg: c.a, model: s.model, think_ms: k === 0 ? think : null };
          if (k === 0) { Object.assign(r, tok); if (s.text) r.text = s.text; }
          rows.push(r); queue.push(r);
        });
      } else {
        rows.push({ key: s.i + '', i: s.i, ts: s.ts, kind: s.st === 'CANCELED' ? 'err' : 'answer', tool: s.st === 'CANCELED' ? 'canceled' : 'answer', text: s.text, len: s.len, model: s.model, think_ms: think, ...tok });
      }
    } else if (s.type === 'GENERIC') {
      const r = queue.shift();
      if (r) { r.ri = s.i; r.dur = s.dur; r.res = s.text; r.rlen = s.len; if (s.err) { r.err = 1; } if (s.child) r.child = s.child; if (s.st === 'RUNNING') r.running = 1; }
      else rows.push({ key: s.i + '', i: s.i, ts: s.ts, kind: s.err ? 'err' : 'res', tool: s.err ? 'error' : 'result', res: s.text, rlen: s.len, ri: s.i, dur: s.dur });
    } else if (s.type === 'USER_INPUT') {
      rows.push({ key: s.i + '', i: s.i, ts: s.ts, kind: 'in', tool: 'task in', text: s.text, len: s.len });
    } else if (s.type === 'SYSTEM_MESSAGE') {
      rows.push({ key: s.i + '', i: s.i, ts: s.ts, kind: 'msg', tool: 'message', from: s.sender || 'system', text: s.text, len: s.len });
    } else {
      rows.push({ key: s.i + '', i: s.i, ts: s.ts, kind: 'res', tool: s.type.toLowerCase(), text: s.text, len: s.len });
    }
    if (s.ts) prevTs = s.ts;
  }
  for (const r of rows) r.off = first && r.ts ? r.ts - first : 0;
  return rows;
}
function readInbox(dir) {
  const ents = listDir(dir); if (!ents) return [];
  const out = [];
  for (const e of ents) {
    if (!e.name.endsWith('.json') || e.name === 'read.json') continue;
    const j = readJSONFile(path.join(dir, e.name));
    if (!j || typeof j.content !== 'string') continue;
    out.push({ sender: j.sender || '', ts: Date.parse(j.timestamp) || 0, text: cut(j.content, 8192) });
  }
  return out.sort((a, b) => a.ts - b.ts);
}
function readEvents(file, filterDir) {
  const t = tailText(file, 64 * 1024); if (!t) return [];
  const out = [];
  for (const line of t.split(/\r?\n/)) {
    const c = line.split('\t'); if (c.length < 3) continue;
    if (filterDir && c[4] && path.normalize(c[4]).toLowerCase() !== path.normalize(filterDir).toLowerCase()) continue;
    out.push({ ts: Date.parse(c[0]) || 0, agent: c[1], state: c[2], note: c[3] || '', out: c[4] || '' });
  }
  return out.slice(-40);
}
function producerFiles(outDir) {
  const r = {};
  for (const f of ['producer-log.md', 'producer-report.md']) {
    const st = statOrNull(path.join(outDir, f));
    r[f] = st ? { exists: true, mtime: st.mtimeMs, size: st.size } : { exists: false };
  }
  return r;
}
function parseUsage(txt) {
  const groups = new Map();
  for (const line of txt.split(/\r?\n/)) {
    const c = line.split('\t').map((x) => x.trim());
    if (c.length < 3) continue;
    const pct = parseFloat(String(c[2]).replace('%', ''));
    if (!isFinite(pct)) continue;
    const g = groups.get(c[0]) || { name: c[0], left_pct: 100, limits: [] };
    g.limits.push({ name: c[1], pct, reset: c[3] || null });
    g.left_pct = Math.min(g.left_pct, pct);
    groups.set(c[0], g);
  }
  return [...groups.values()];
}

function aggregate(agents, col, now) {
  const day = new Date(now); day.setHours(0, 0, 0, 0);
  const dayStart = day.getTime(), BIN = 10 * MIN, NB = 36, binStart = Math.floor((now - 6 * HOUR) / BIN) * BIN + BIN;
  const bins = []; for (let k = 0; k < NB; k++) bins.push({ t: binStart + k * BIN - BIN, claude: 0, gpt: 0, gemini: 0, other: 0 });
  let today = 0; const byModel = {};
  for (const [, tr] of col.transcripts) {
    for (let k = tr.steps.length - 1; k >= 0; k--) {
      const s = tr.steps[k];
      if (s.ts && s.ts < Math.min(dayStart, binStart - BIN)) break;
      if (s.tin == null) continue;
      const tot = s.tin + s.tc + s.tout;
      if (s.ts >= dayStart) {
        today += tot;
        const m = s.model || 'unknown', b = byModel[m] || (byModel[m] = { in: 0, cache: 0, out: 0, total: 0 });
        b.in += s.tin; b.cache += s.tc; b.out += s.tout; b.total += tot;
      }
      const bi = Math.floor((s.ts - (binStart - BIN)) / BIN);
      if (bi >= 0 && bi < NB) bins[bi][family(s.model)] += tot;
    }
  }
  const real = agents.filter((a) => a.kind);
  return {
    totals: {
      working: real.filter((a) => a.state === 'working').length,
      idle: real.filter((a) => a.state === 'idle').length,
      stalled: real.filter((a) => a.state === 'stalled').map((a) => a.id),
      tokens_today: today,
      rate_per_min: real.filter((a) => !a.parent || !agents.some((b) => b.id === a.parent)).reduce((n, a) => n + a.rate_per_min_tree, 0),
      conversations: col.transcripts.size,
    },
    by_model_today: byModel,
    series: { bin_min: 10, bins },
  };
}

module.exports = { CFG, defaultConfig, Collector, Transcript, compactStep, summarize, parseUsage, buildRows, taskTitle };
