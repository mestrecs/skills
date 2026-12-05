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

const SLOT_LOCK = 'lock';
const STALE_LOCK_MS = 10000;

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

// Slots are folders named after the pid of a running helper. Slots of processes that no
// longer exist are removed and not counted.
function liveSlots(dir) {
  return fs.readdirSync(dir).filter((name) => {
    if (!/^[1-9]\d*$/.test(name)) return false;
    try {
      process.kill(Number(name), 0);
      return true;
    } catch (err) {
      if (err.code !== 'ESRCH') return true;
      try { fs.rmdirSync(path.join(dir, name)); } catch (_) {}
      return false;
    }
  });
}

// Count and claim under one lock (creating a folder is atomic), so two helpers starting at
// the same moment are decided one after the other: never both admitted past the limit, never
// both refused while a slot is free. A lock left by a crashed start is ignored after 10 s.
function reserveHelper(dir, limit, { lockWaitMs = 15000, wait = () => sleepSync(25) } = {}) {
  fs.mkdirSync(dir, { recursive: true });
  const lock = path.join(dir, SLOT_LOCK);
  const deadline = Date.now() + lockWaitMs;
  for (;;) {
    try {
      fs.mkdirSync(lock);
      break;
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
      let stale = false;
      let gone = false;
      try { stale = Date.now() - fs.statSync(lock).mtimeMs > STALE_LOCK_MS; } catch (_) { gone = true; }
      if (stale) {
        try { fs.rmdirSync(lock); gone = true; } catch (_) {}
      }
      if (gone) continue; // released or stale lock removed: try again at once
      if (Date.now() > deadline) throw new Error('helper slot lock stayed busy for ' + lockWaitMs + ' ms');
      wait();
    }
  }
  try {
    const self = String(process.pid);
    const others = liveSlots(dir).filter((name) => name !== self);
    if (others.length >= limit) throw new Error('all helper slots are occupied (limit ' + limit + ')');
    const slot = path.join(dir, self);
    fs.mkdirSync(slot, { recursive: true });
    return () => { try { fs.rmdirSync(slot); } catch (_) {} };
  } finally {
    try { fs.rmdirSync(lock); } catch (_) {}
  }
}

module.exports = { spawnCli, spawnCliSync, killTree, reserveHelper };
