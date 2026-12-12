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

const CLOSE_GRACE_MS = 5000;

// Calls cb(status) once when the child is done. 'close' waits until every copy of the
// child's stdout and stderr is closed, and a server the CLI started (a test database,
// an MCP server) can keep a copy open long after the CLI itself exits, so 'close'
// never comes and the runner waits forever. After 'exit', give the pipes a short
// grace to drain, then stop waiting for them.
function onceDone(child, cb, graceMs) {
  let done = false;
  let timer = null;
  const finish = (status) => {
    if (done) return;
    done = true;
    if (timer) clearTimeout(timer);
    cb(status);
  };
  child.once('close', finish);
  child.once('exit', (status) => {
    const ms = graceMs ?? (Number(process.env.ENGINE_SWITCH_CLOSE_GRACE_MS) || CLOSE_GRACE_MS);
    timer = setTimeout(() => {
      for (const s of [child.stdout, child.stderr]) {
        try { if (s) s.destroy(); } catch (_) {}
      }
      finish(status);
    }, ms);
  });
}

const SLOT_LOCK = 'lock';

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code !== 'ESRCH';
  }
}

// Slots are folders named after the pid of a running helper. Slots of processes that no
// longer exist are removed and not counted.
function liveSlots(dir) {
  return fs.readdirSync(dir).filter((name) => {
    if (!/^[1-9]\d*$/.test(name)) return false;
    if (pidAlive(Number(name))) return true;
    try { fs.rmdirSync(path.join(dir, name)); } catch (_) {}
    return false;
  });
}

// Windows answers EPERM or EACCES while another process is deleting the same entry: that
// start is removing it too, so the loop looks again instead of failing.
const BUSY_REMOVE = ['ENOENT', 'EPERM', 'EACCES'];

function dropLock(lock, owner) {
  if (owner) {
    try { fs.unlinkSync(path.join(lock, owner)); } catch (err) {
      if (!BUSY_REMOVE.includes(err.code)) throw err;
    }
  }
  try { fs.rmdirSync(lock); } catch (err) {
    if (!BUSY_REMOVE.concat(['ENOTEMPTY', 'EEXIST']).includes(err.code)) throw err;
  }
}

// The lock is a folder published by rename with its owner file already inside, so it is
// never seen without an owner. A lock is free to take over only when its owner process is
// dead, never because of its age: a slow but live holder keeps it. Taking over unlinks that
// one dead owner and removes the folder only if it is empty, so it can never remove a lock
// that another start has just published (that one holds its own owner file).
function takeLock(dir, lockWaitMs, wait) {
  const lock = path.join(dir, SLOT_LOCK);
  const deadline = Date.now() + lockWaitMs;
  const candidate = fs.mkdtempSync(lock + '-');
  const owner = process.pid + '-' + path.basename(candidate);
  let published = false;
  try {
    fs.writeFileSync(path.join(candidate, owner), '');
    for (;;) {
      try {
        fs.renameSync(candidate, lock);
        published = true;
        return () => dropLock(lock, owner);
      } catch (err) {
        // Windows reports a taken name as EPERM or EACCES.
        if (!['EEXIST', 'ENOTEMPTY', 'EPERM', 'EACCES'].includes(err.code)) throw err;
      }
      let current;
      try { [current] = fs.readdirSync(lock); } catch (err) {
        if (err.code !== 'ENOENT') throw err;
      }
      const holder = current === undefined ? null : Number(String(current).split('-')[0]);
      if (holder !== null && pidAlive(holder)) {
        if (Date.now() > deadline) throw new Error('helper slot lock stayed busy for ' + lockWaitMs + ' ms');
        wait();
        continue;
      }
      dropLock(lock, current); // dead owner, or a release half done
      if (Date.now() > deadline) throw new Error('helper slot lock could not be taken within ' + lockWaitMs + ' ms');
      if (fs.existsSync(lock)) wait(); // another start is removing or has just taken it
    }
  } finally {
    if (!published) dropLock(candidate, owner);
  }
}

// Count and claim under one lock, so two helpers starting at the same moment are decided
// one after the other: never both admitted past the limit, never both refused while a slot
// is free. A refusal leaves no slot behind.
function reserveHelper(dir, limit, { lockWaitMs = 15000, wait = () => sleepSync(25) } = {}) {
  fs.mkdirSync(dir, { recursive: true });
  const unlock = takeLock(dir, lockWaitMs, wait);
  try {
    const self = String(process.pid);
    const others = liveSlots(dir).filter((name) => name !== self);
    if (others.length >= limit) throw new Error('all helper slots are occupied (limit ' + limit + ')');
    const slot = path.join(dir, self);
    fs.mkdirSync(slot, { recursive: true });
    return () => { try { fs.rmdirSync(slot); } catch (_) {} };
  } finally {
    unlock();
  }
}

module.exports = { spawnCli, spawnCliSync, killTree, onceDone, reserveHelper, _dropLock: dropLock };
