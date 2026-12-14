'use strict';
// Turns token counts into an estimated cost at each model's API list price (USD per 1M tokens).
// This is what the same tokens would cost on the vendor's API. People on a subscription are not billed it.
//
// Price fields, all per 1M tokens:
//   in     uncached input            cache  cache read (cache hit)
//   out    output (incl. thinking)   cw5    cache write, 5 min (default: in x 1.25)
//                                    cw1h   cache write, 1 hour (default: in x 2)
//   long   { over, ...fields }  prices for a request whose prompt (input + cache reads) is over `over` tokens
//   from   'YYYY-MM-DD'         list of later prices: [{ from, ...fields }], used for requests on or after that day
//
// Checked against the vendors' price pages on 2026-12-14:
//   https://platform.claude.com/docs/en/about-claude/pricing
//   https://developers.openai.com/docs/pricing (and the model pages)
//   https://ai.google.dev/gemini-api/docs/pricing
// Prices change; add or correct any model with "prices" in the config file, which wins over this table.

const PRICES_CHECKED = '2026-12-14';

const CLAUDE_OPUS_45 = { in: 5, cw5: 6.25, cw1h: 10, cache: 0.5, out: 25 };
const CLAUDE_OPUS_4 = { in: 15, cw5: 18.75, cw1h: 30, cache: 1.5, out: 75 };
const CLAUDE_SONNET_4 = { in: 3, cw5: 3.75, cw1h: 6, cache: 0.3, out: 15 };
const CLAUDE_10_50 = { in: 10, cw5: 12.5, cw1h: 20, cache: 0.25, out: 50 };
const CLAUDE_8_40 = { in: 8, cw5: 10, cw1h: 16, cache: 0.2, out: 40 };
const GPT_5 = { in: 1.25, cache: 0.125, out: 10 };
const GPT_52 = { in: 1.75, cache: 0.175, out: 14 };
const GEMINI_FLASH_38 = { in: 0.75, cache: 0.075, out: 3.75, from: [{ from: '2027-01-01', in: 1.5, cache: 0.15, out: 7.5 }] };
const GEMINI_PRO_3 = { in: 2, cache: 0.2, out: 12, long: { over: 200000, in: 4, cache: 0.4, out: 18 } };

// keys are normalized model ids (see normalize())
const BUILT_IN = {
  // Anthropic
  'claude-fable-5-2': CLAUDE_8_40,
  'claude-mythos-5-2': CLAUDE_8_40,
  'claude-fable-5-1': CLAUDE_10_50,
  'claude-mythos-5-1': CLAUDE_10_50,
  'claude-fable-5': { in: 10, cw5: 12.5, cw1h: 20, cache: 1, out: 50 },
  'claude-mythos-5': { in: 10, cw5: 12.5, cw1h: 20, cache: 1, out: 50 },
  'claude-opus-5-5': { in: 4, cw5: 5, cw1h: 8, cache: 0.2, out: 20 },
  'claude-opus-5': CLAUDE_OPUS_45,
  'claude-opus-4-8': CLAUDE_OPUS_45,
  'claude-opus-4-7': CLAUDE_OPUS_45,
  'claude-opus-4-6': CLAUDE_OPUS_45,
  'claude-opus-4-5': CLAUDE_OPUS_45,
  'claude-opus-4-1': CLAUDE_OPUS_4,
  'claude-opus-4': CLAUDE_OPUS_4,
  'claude-sonnet-5-5': { in: 2, cw5: 2.5, cw1h: 4, cache: 0.1, out: 10 },
  'claude-sonnet-5': { in: 2, cw5: 2.5, cw1h: 4, cache: 0.2, out: 10 },
  'claude-sonnet-4-6': CLAUDE_SONNET_4,
  'claude-sonnet-4-5': CLAUDE_SONNET_4,
  'claude-sonnet-4': CLAUDE_SONNET_4,
  'claude-haiku-5-5': { in: 0.1, cw5: 0.125, cw1h: 0.2, cache: 0.01, out: 0.5, long: { over: 100000, in: 0.5, cw5: 0.625, cw1h: 1, cache: 0.05, out: 2.5 } },
  'claude-haiku-4-5': { in: 1, cw5: 1.25, cw1h: 2, cache: 0.1, out: 5 },
  // OpenAI
  'gpt-6-3-astra': { in: 8, cache: 0.4, out: 40 },
  'gpt-6-2-sol': { in: 2, cache: 0.1, out: 10 },
  'gpt-6-1-terra': { in: 1, cache: 0.05, out: 5 },
  'gpt-6-luna': { in: 0.1, cache: 0.01, out: 0.5 },
  'gpt-5-5': { in: 5, cache: 0.5, out: 30, long: { over: 272000, in: 10, cache: 1, out: 45 } },
  'gpt-5-3-codex': GPT_52,
  'gpt-5-2-codex': GPT_52,
  'gpt-5-2': GPT_52,
  'gpt-5-1-codex': GPT_5,
  'gpt-5-1': GPT_5,
  'gpt-5-codex': GPT_5,
  'gpt-5': GPT_5,
  'gpt-5-mini': { in: 0.25, cache: 0.025, out: 2 },
  'gpt-5-nano': { in: 0.05, cache: 0.005, out: 0.4 },
  // Google
  'gemini-4-argon': { in: 2, cache: 0.1, out: 10, from: [{ from: '2026-12-01', in: 4, cache: 0.2, out: 20 }] },
  'gemini-3-8-flash': GEMINI_FLASH_38,
  'gemini-3-6-flash': GEMINI_FLASH_38,
  'gemini-3-5-flash-lite': { in: 0.3, cache: 0.03, out: 2.5 },
  'gemini-3-1-flash-lite': { in: 0.25, cache: 0.025, out: 1.5 },
  'gemini-3-1-pro': GEMINI_PRO_3,
  'gemini-3-pro': GEMINI_PRO_3,
  'gemini-3-flash': { in: 0.5, cache: 0.05, out: 3 },
  'gemini-2-5-pro': { in: 1.25, cache: 0.125, out: 10, long: { over: 200000, in: 2.5, cache: 0.25, out: 15 } },
  'gemini-2-5-flash': { in: 0.3, cache: 0.03, out: 2.5 },
};

// suffixes that name a mode or a release channel of the same model and price, not a different model
const NEUTRAL = new Set(['preview', 'latest', 'thinking', 'high', 'low', 'medium', 'minimal', 'max', 'xhigh', 'customtools', 'exp', '1m', 'fast']);

function normalize(model) {
  let m = String(model || '').trim().toLowerCase();
  if (!m) return '';
  m = m.replace(/\[[^\]]*\]$/, '');                 // claude-opus-5-5[1m]
  m = m.replace(/^.*\//, '');                       // models/gemini-2.5-pro, anthropic/claude-...
  m = m.replace(/^(?:[a-z]{2}\.)?anthropic\./, ''); // us.anthropic.claude-...
  m = m.replace(/-v\d+(?::\d+)?$/, '');             // ...-v1:0
  m = m.replace(/@\d{8}$/, '').replace(/-\d{8}$/, '').replace(/-\d{4}-\d{2}-\d{2}$/, ''); // dated snapshots
  m = m.replace(/(\d)\.(\d)/g, '$1-$2').replace(/[\s_.]+/g, '-');
  return m;
}

function cleanPrice(p) {
  if (!p || typeof p !== 'object') return null;
  const num = (v) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : undefined);
  const base = (x) => {
    const o = { in: num(x.in != null ? x.in : x.input), out: num(x.out != null ? x.out : x.output) };
    if (o.in === undefined || o.out === undefined) return null;
    const c = num(x.cache != null ? x.cache : x.cache_read);
    o.cache = c !== undefined ? c : o.in * 0.1;
    const w5 = num(x.cw5 != null ? x.cw5 : x.cache_write);
    o.cw5 = w5 !== undefined ? w5 : o.in * 1.25;
    const w1 = num(x.cw1h != null ? x.cw1h : x.cache_write_1h);
    o.cw1h = w1 !== undefined ? w1 : o.in * 2;
    return o;
  };
  const out = base(p);
  if (!out) return null;
  if (p.long && typeof p.long === 'object' && num(p.long.over)) {
    const l = base(p.long);
    if (l) out.long = { over: p.long.over, ...l };
  }
  if (Array.isArray(p.from)) {
    out.from = p.from
      .map((x) => { const d = x && Date.parse(x.from + 'T00:00:00'); const b = x && base(x); if (!d || !b) return null; const l = x.long && num(x.long.over) ? base(x.long) : null; return { at: d, ...b, long: l ? { over: x.long.over, ...l } : undefined }; })
      .filter(Boolean).sort((a, b) => a.at - b.at);
  }
  return out;
}

class Pricing {
  // overrides: { "<model id>": { in, out, cache?, cw5?, cw1h?, long?, from? } }. A value of null removes a price.
  constructor(overrides) {
    this.table = new Map();
    for (const [k, v] of Object.entries(BUILT_IN)) this.table.set(k, cleanPrice(v));
    if (overrides && typeof overrides === 'object' && !Array.isArray(overrides)) {
      for (const [k, v] of Object.entries(overrides)) {
        const key = normalize(k); if (!key) continue;
        if (v === null || v === false) { this.table.set(key, null); continue; }
        const p = cleanPrice(v); if (p) this.table.set(key, p);
      }
    }
    this.memo = new Map();
  }

  find(model) {
    if (this.memo.has(model)) return this.memo.get(model);
    let id = normalize(model), hit = null;
    if (id && !id.startsWith('claude-') && /^(opus|sonnet|haiku|fable|mythos)-/.test(id)) id = 'claude-' + id;
    for (let k = 0; id && k < 6; k++) {
      if (this.table.has(id)) { hit = this.table.get(id); break; }
      const cut = id.lastIndexOf('-');
      if (cut < 0 || !NEUTRAL.has(id.slice(cut + 1))) break;
      id = id.slice(0, cut);
    }
    if (this.memo.size > 500) this.memo.clear();
    this.memo.set(model, hit);
    return hit;
  }

  // USD for one request, or null when the model has no price. `tin` is all uncached input; cw5 and cw1h are
  // the parts of it that were written to the cache.
  cost(model, tin, tcache, tout, cw5, cw1h, ts) {
    const p0 = this.find(model);
    if (!p0) return null;
    let p = p0;
    if (p0.from && ts) for (const x of p0.from) if (ts >= x.at) p = { ...x, long: x.long || p0.long };
    const prompt = (tin || 0) + (tcache || 0);
    if (p.long && prompt > p.long.over) p = p.long;
    const w5 = Math.max(0, cw5 || 0), w1 = Math.max(0, cw1h || 0);
    const plain = Math.max(0, (tin || 0) - w5 - w1);
    return (plain * p.in + w5 * p.cw5 + w1 * p.cw1h + (tcache || 0) * p.cache + (tout || 0) * p.out) / 1e6;
  }
}

module.exports = { Pricing, normalize, BUILT_IN, PRICES_CHECKED };
