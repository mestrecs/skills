// GENERATED from shared/cli-process.cjs by scripts/sync-shared.cjs - edit shared/cli-process.cjs, then run: node scripts/sync-shared.cjs
'use strict';
const cp = require('child_process');
const fs = require('fs');
const path = require('path');

// Keep arguments out of cmd.exe. Windows npm shims just forward to a JS entry point.
function resolveCli(bin, args, opts = {}) {
  if (/\.[cm]?js$/i.test(bin)) {
    const script = path.resolve(bin);
    if (!fs.existsSync(script)) throw Object.assign(new Error('CLI script not found'), { code: 'ENOENT' });
    return { file: process.execPath, args: [script, ...args] };
  }
  if (process.platform !== 'win32') return { file: bin, args };

  const query = cp.spawnSync('where.exe', [bin], {
    encoding: 'utf8', cwd: opts.cwd, env: opts.env, windowsHide: true, timeout: 5000,
  });
  if (query.error) throw query.error;
  for (const file of (query.stdout || '').split(/\r?\n/).filter(Boolean)) {
    if (/\.(exe|com)$/i.test(file)) return { file, args };
    if (!/\.cmd$/i.test(file)) continue;
    const shim = fs.readFileSync(file, 'utf8');
    const target = /"%dp0%[\\/]([^"\r\n]+\.[cm]?js)"[ \t]+%\*/i.exec(shim);
    if (!target) continue;
    const entry = path.resolve(path.dirname(file), target[1]);
    if (fs.existsSync(entry)) return { file: process.execPath, args: [entry, ...args] };
  }
  const code = query.status === 1 ? 'ENOENT' : 'UNSUPPORTED_CLI';
  throw Object.assign(new Error(code === 'ENOENT' ? 'CLI not found: ' + bin : 'Unsupported Windows CLI launcher: ' + bin), { code });
}

function spawnCliSync(bin, args, opts = {}) {
  try {
    const cmd = resolveCli(bin, args, opts);
    return cp.spawnSync(cmd.file, cmd.args, { ...opts, windowsHide: true });
  } catch (error) {
    return { error, status: null };
  }
}

function spawnCli(bin, args, opts = {}) {
  const cmd = resolveCli(bin, args, opts);
  return cp.spawn(cmd.file, cmd.args, { ...opts, windowsHide: true, detached: process.platform !== 'win32' });
}

function killTree(child) {
  if (!child?.pid) return;
  try {
    if (process.platform === 'win32') {
      cp.spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true });
    } else {
      process.kill(-child.pid, 'SIGKILL');
    }
  } catch (_) {}
}

// Reserve before counting so overlapping starts cannot both claim the last slot.
function reserveHelper(dir, limit) {
  fs.mkdirSync(dir, { recursive: true });
  const slot = path.join(dir, String(process.pid));
  fs.mkdirSync(slot);
  const release = () => { try { fs.rmdirSync(slot); } catch (_) {} };
  try {
    const live = fs.readdirSync(dir).filter((name) => {
      if (!/^[1-9]\\d*$/.test(name)) return false;
      try {
        process.kill(Number(name), 0);
        return true;
      } catch (err) {
        if (err.code !== 'ESRCH') return true;
        try { fs.rmdirSync(path.join(dir, name)); } catch (_) {}
        return false;
      }
    });
    if (live.length <= limit) return release;
    throw new Error('all helper slots are occupied (limit ' + limit + ')');
  } catch (err) {
    release();
    throw err;
  }
}

module.exports = { spawnCli, spawnCliSync, killTree, reserveHelper };
