#!/usr/bin/env node
'use strict';
// agent-office [--port N] [--host H] [--config FILE] [--open] [--once]
const argv = process.argv.slice(2);
const opt = (f) => { const i = argv.indexOf(f); return i >= 0 ? argv[i + 1] : undefined; };

if (argv.includes('--help') || argv.includes('-h')) {
  console.log(`Agent Office: a local dashboard for the coding agents running on this computer.

Usage: agent-office [options]
  --port N        port to listen on (default 4777, or AO_PORT)
  --host H        address to bind (default 127.0.0.1)
  --config FILE   config file (default ./agent-office.config.json or ~/.config/agent-office/config.json)
  --open          open the dashboard in the browser
  --once          print what was found and exit`);
  process.exit(0);
}

if (argv.includes('--once')) {
  const { Collector } = require('../src/collector');
  const { loadConfig } = require('../src/server');
  const s = new Collector(loadConfig(opt('--config'))).collect();
  for (const p of s.providers) console.log((p.available ? '+ ' : '- ') + p.label + (p.available ? '  ' + p.sessions + ' sessions' : '  not found'));
  for (const w of s.workspaces) {
    console.log('\n' + w.name + (w.path ? '  ' + w.path : ''));
    for (const a of s.sessions.filter((x) => x.workspace === w.id && Date.now() - x.last < 6 * 3600e3)) {
      console.log('  ' + a.state.padEnd(8) + ' ' + a.tool.padEnd(12) + ' ' + String(a.model || '').padEnd(22) + ' ' + String(a.task).slice(0, 70));
    }
  }
  process.exit(0);
}

require('../src/server').serve({ port: opt('--port'), host: opt('--host'), config: opt('--config'), open: argv.includes('--open') });
