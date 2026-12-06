'use strict';
// Localization completeness, placeholder parity, RTL metadata and UI key coverage tests.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const PUBLIC = path.join(__dirname, '..', 'public');
const I18N_PATH = path.join(PUBLIC, 'i18n.js');

function loadI18n() {
  const win = {};
  const code = fs.readFileSync(I18N_PATH, 'utf8');
  vm.runInNewContext(code, { window: win }, { filename: I18N_PATH });
  return win;
}

function placeholdersOf(str) {
  const set = new Set();
  for (const m of String(str).matchAll(/\{([a-zA-Z0-9_]+)\}/g)) set.add(m[1]);
  return set;
}

test('every language in window.LANGS has a dictionary and Arabic is RTL', () => {
  const win = loadI18n();
  assert.ok(Array.isArray(win.LANGS) && win.LANGS.length > 0, 'window.LANGS must be a non-empty array');
  assert.ok(win.I18N && typeof win.I18N === 'object', 'window.I18N must be an object');

  for (const lang of win.LANGS) {
    assert.ok(typeof lang.id === 'string' && lang.id.length > 0, 'language entry must have an id');
    assert.ok(
      win.I18N[lang.id] && typeof win.I18N[lang.id] === 'object',
      `window.I18N must have a dictionary for "${lang.id}"`
    );
  }

  const ar = win.LANGS.find((l) => l.id === 'ar');
  assert.ok(ar, 'ar must exist in window.LANGS');
  assert.strictEqual(ar.dir, 'rtl');
});

test('every en key exists in every language, no value is empty, and placeholders match', () => {
  const win = loadI18n();
  const en = win.I18N.en;
  assert.ok(en && typeof en === 'object', 'English dictionary must exist');
  const enKeys = Object.keys(en);
  assert.ok(enKeys.length > 0, 'English dictionary must not be empty');

  for (const [langId, dict] of Object.entries(win.I18N)) {
    for (const [k, v] of Object.entries(dict)) {
      assert.strictEqual(typeof v, 'string', `${langId}.${k} must be a string`);
      assert.ok(v.trim().length > 0, `${langId}.${k} must not be empty`);
    }
  }

  for (const lang of win.LANGS) {
    const dict = win.I18N[lang.id];
    for (const key of enKeys) {
      assert.ok(
        Object.prototype.hasOwnProperty.call(dict, key),
        `language "${lang.id}" is missing key "${key}"`
      );
      const val = dict[key];
      assert.ok(typeof val === 'string' && val.trim().length > 0, `${lang.id}.${key} must be non-empty`);
      for (const ph of placeholdersOf(en[key])) {
        assert.ok(
          val.includes('{' + ph + '}'),
          `${lang.id}.${key} is missing placeholder {${ph}}`
        );
      }
    }
  }
});

test('all string-literal t(...) and api.t(...) keys in app.js and studio.js exist in en', () => {
  const win = loadI18n();
  const en = win.I18N.en;
  const T_CALL_RE = /(?<![\w$.])(?:api\.)?t\(\s*(['"])([^'"\\]+)\1\s*[,)]/g;

  for (const file of ['app.js', 'studio.js']) {
    const src = fs.readFileSync(path.join(PUBLIC, file), 'utf8');
    const keys = new Set();
    for (const m of src.matchAll(T_CALL_RE)) keys.add(m[2]);
    assert.ok(keys.size > 0, `expected to find translation keys in public/${file}`);
    for (const key of keys) {
      assert.ok(
        Object.prototype.hasOwnProperty.call(en, key),
        `key "${key}" referenced in public/${file} is missing from window.I18N.en`
      );
    }
  }
});
