'use strict';
// Opens an existing folder in the OS file manager or in a terminal window.
// Always spawns executables directly with argv arrays (never builds a shell command string from the path).
const childProcess = require('child_process');

const SPAWN_OPTS = { detached: true, stdio: 'ignore', windowsHide: false };

function commandsFor(targetPath, what, platform) {
  const plat = platform || process.platform;
  if (what !== 'folder' && what !== 'terminal') return [];
  if (plat === 'win32') {
    if (what === 'folder') return [['explorer.exe', [targetPath]]];
    return [
      ['wt.exe', ['-d', targetPath]],
      // fallback: a detached console gets its own window; the folder is passed as cwd, never re-parsed by cmd
      ['cmd.exe', ['/K'], { cwd: targetPath }],
    ];
  }
  if (plat === 'darwin') {
    if (what === 'folder') return [['open', [targetPath]]];
    return [['open', ['-a', 'Terminal', targetPath]]];
  }
  if (what === 'folder') return [['xdg-open', [targetPath]]];
  return [
    ['x-terminal-emulator', ['--working-directory=' + targetPath]],
    ['gnome-terminal', ['--working-directory=' + targetPath]],
  ];
}

function openPath(targetPath, what, opts) {
  opts = opts || {};
  const spawnFn = opts.spawn || childProcess.spawn;
  const platform = opts.platform || process.platform;
  const cmds = commandsFor(targetPath, what, platform);
  if (!cmds.length) throw new Error('unsupported target: ' + what);

  const launch = (idx) => {
    const [cmd, args, extra] = cmds[idx];
    let child;
    try {
      child = spawnFn(cmd, args, extra ? { ...SPAWN_OPTS, ...extra } : SPAWN_OPTS);
    } catch (e) {
      if (idx + 1 < cmds.length) return launch(idx + 1);
      return null;
    }
    if (child && typeof child.on === 'function') {
      child.on('error', () => {
        if (idx + 1 < cmds.length) launch(idx + 1);
      });
    }
    if (child && typeof child.unref === 'function') child.unref();
    return child;
  };
  return launch(0);
}

module.exports = { openPath, commandsFor, SPAWN_OPTS };
