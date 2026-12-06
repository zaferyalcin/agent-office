#!/usr/bin/env node
'use strict';
// agent-office [--port N] [--host H] [--config FILE] [--open] [--once] [--demo]
const argv = process.argv.slice(2);
const opt = (f) => { const i = argv.indexOf(f); return i >= 0 ? argv[i + 1] : undefined; };

if (argv.includes('--help') || argv.includes('-h')) {
  console.log(`Agent Office: a local dashboard for the coding agents running on this computer.

Usage: agent-office [options]
  --port N        port to listen on (default 4777, or AO_PORT)
  --host H        address to bind (default 127.0.0.1)
  --config FILE   config file (default: ./agent-office.config.json, then ~/.config/agent-office/config.json)
  --open          open the dashboard in the browser
  --once          print what was found and exit
  --demo          run with generated fictional data (or AO_DEMO=1)`);
  process.exit(0);
}

const hasConfig = argv.includes('--config');
const configArg = opt('--config');
const demoFlag = argv.includes('--demo');
if (hasConfig && !configArg) {
  console.error('Error: --config requires a file path');
  process.exit(1);
}

if (argv.includes('--once')) {
  const { Collector } = require('../src/collector');
  const { loadConfig, isDemoEnv } = require('../src/server');
  const demo = demoFlag || isDemoEnv();
  let cfg;
  try { cfg = demo && !hasConfig ? { demo: true } : loadConfig(configArg); }
  catch (e) { console.error('Error: ' + ((e && e.message) || e)); process.exit(1); }
  if (demo) cfg = { ...cfg, demo: true };
  const s = new Collector(cfg).collect();
  if (s.demo) console.log('[demo mode — fictional data]');
  for (const p of s.providers) console.log((p.available ? '+ ' : '- ') + p.label + (p.available ? '  ' + p.sessions + ' sessions' : '  not found'));
  for (const w of s.workspaces) {
    console.log('\n' + w.name + (w.path ? '  ' + w.path : ''));
    for (const a of s.sessions.filter((x) => (x.workspace || '~') === w.id && s.now - x.last < 6 * 3600e3)) {
      console.log('  ' + a.state.padEnd(8) + ' ' + a.tool.padEnd(12) + ' ' + String(a.model || '').padEnd(22) + ' ' + String(a.task).slice(0, 70));
    }
  }
  process.exit(0);
}

try {
  require('../src/server').serve({ port: opt('--port'), host: opt('--host'), config: configArg, open: argv.includes('--open'), demo: demoFlag });
} catch (e) {
  console.error('Error: ' + ((e && e.message) || e));
  process.exit(1);
}
