'use strict';
// Shared helpers: process running (argument arrays, never shell strings with user input),
// machine-wide lock files with stale detection, tiny utilities. Node >= 18, no dependencies.
const fs = require('fs');
const os = require('os');
const path = require('path');
const cp = require('child_process');

const GIT_VARS = ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_PREFIX', 'GIT_COMMON_DIR',
  'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES'];

// Environment for every child process. Inherited git location variables are removed,
// otherwise a command could act on a different repository than the one we mean.
// Names are compared in upper case: Windows treats "git_dir" and "GIT_DIR" as the same variable.
function cleanEnv(extra) {
  const env = Object.assign({}, process.env);
  for (const k of Object.keys(env)) if (GIT_VARS.includes(k.toUpperCase())) delete env[k];
  return Object.assign(env, extra || {});
}

function run(cmd, args, opts) {
  const o = opts || {};
  // `unset` drops INHERITED keys only; what the caller passes in `env` always wins. Field report 2026-12-10: the
  // Codex seat rotation passed CODEX_HOME in `env` and in `unset`, the seat home was deleted again, and every seat ran
  // on the default login (out of credits) while the configured seats had quota.
  const env = cleanEnv();
  if (o.unset) for (const k of Object.keys(env)) if (o.unset.includes(k.toUpperCase())) delete env[k];
  Object.assign(env, o.env || {});
  const r = cp.spawnSync(cmd, args, {
    cwd: o.cwd,
    env,
    input: o.input,
    encoding: 'utf8',
    shell: !!o.shell,
    timeout: o.timeout,
    maxBuffer: 256 * 1024 * 1024,
    windowsHide: true,
  });
  let status = r.status;
  if (status === null || status === undefined) status = 1;
  if (r.error && r.error.code === 'ENOENT') status = 127;
  return { status, stdout: r.stdout || '', stderr: r.stderr || '', error: r.error || null };
}

function git(cwd, args, opts) {
  return run('git', args, Object.assign({ cwd }, opts || {}));
}

function gitOut(cwd, args) {
  const r = git(cwd, args);
  if (r.status !== 0) throw new Error('git ' + args.join(' ') + ' failed: ' + (r.stderr || r.stdout).trim());
  return r.stdout.trim();
}

// `gh` can be replaced by a stub script (tests) through PARALLEL_PR_GH.
function gh(args, opts) {
  const stub = process.env.PARALLEL_PR_GH;
  if (stub) return run(process.execPath, [stub].concat(args), opts);
  return run('gh', args, opts);
}

const SAFE_ARG = /^[A-Za-z0-9_.:\/=+@-]+$/;
function assertSafeArg(value, label) {
  if (typeof value !== 'string' || !SAFE_ARG.test(value)) throw new Error('unsafe value for ' + label);
  return value;
}

// AI CLIs (claude, codex, gemini). PARALLEL_PR_BIN_<NAME> points at a stub script (tests).
function engineRun(name, args, opts) {
  const stub = process.env['PARALLEL_PR_BIN_' + name.toUpperCase()];
  if (stub) return run(process.execPath, [stub].concat(args), opts);
  // On Windows the CLIs are .cmd shims; every argument we pass is validated or fixed.
  return run(name, args, Object.assign({}, opts || {}, { shell: process.platform === 'win32' }));
}

function parallelHome() {
  return process.env.PARALLEL_PR_HOME || path.join(os.homedir(), '.parallel-pr');
}

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function nowIso() {
  return new Date().toISOString();
}

function appendLog(file, obj) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, JSON.stringify(Object.assign({ ts: nowIso() }, obj)) + '\n');
  } catch (_) { /* logging must never break the work */ }
}

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === 'EPERM';
  }
}

// PURE. A lock is stale when its owner is dead, or when it is older than stuckMs.
// An unreadable lock file (being written right now) is stale only after a few seconds.
function isStaleLock(info, ctx) {
  if (!info) return ctx.fileAgeMs > 5000;
  if (!ctx.alive) return true;
  if (ctx.stuckMs > 0 && ctx.now - info.startedAt > ctx.stuckMs) return true;
  return false;
}

function removeLockUpdate(dir, owner) {
  if (owner) fs.rmSync(path.join(dir, owner), { force: true });
  try { fs.rmdirSync(dir); } catch (e) {
    if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes(e.code)) throw e;
  }
}

// Publish the update guard with its unique owner file already inside. A stale
// observer can only unlink that owner, and rmdir cannot remove a new guard.
function tryLockUpdate(file) {
  const dir = file + '.update';
  const candidate = fs.mkdtempSync(dir + '-');
  const owner = process.pid + '-' + candidate.slice(dir.length + 1);
  let published = false;
  let renameError;
  try {
    fs.writeFileSync(path.join(candidate, owner), '');
    for (let attempt = 0; attempt < 8; attempt++) {
      if (attempt > 0) sleepSync(10);
      try {
        fs.renameSync(candidate, dir);
        published = true;
        return () => removeLockUpdate(dir, owner);
      } catch (e) {
        if (!['EEXIST', 'ENOTEMPTY', 'EPERM', 'EACCES'].includes(e.code)) throw e;
        renameError = e;
      }
      let current;
      try { [current] = fs.readdirSync(dir); } catch (e) {
        if (e.code !== 'ENOENT') throw e;
        continue;
      }
      if (current && pidAlive(Number(current.split('-')[0])) &&
          fs.statSync(path.join(dir, current), { throwIfNoEntry: false })) return null;
      removeLockUpdate(dir, current);
    }
    // A Windows permission error can signal a collision. Only a live owner
    // confirms contention, so preserve the rename error if retries found none.
    throw renameError;
  } finally {
    if (!published) removeLockUpdate(candidate, owner);
  }
}

// Serialize the whole inspect/remove/create sequence with release.
function tryCreateLock(file, meta, stuckMs) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const finish = tryLockUpdate(file);
  if (!finish) return false;
  try { return createLock(file, meta, stuckMs); } finally { finish(); }
}

function createLock(file, meta, stuckMs) {
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const fd = fs.openSync(file, 'wx');
      fs.writeSync(fd, JSON.stringify(Object.assign({ pid: process.pid, startedAt: Date.now() }, meta || {})));
      fs.closeSync(fd);
      return true;
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      let info = null;
      let age = 0;
      try {
        age = Date.now() - fs.statSync(file).mtimeMs;
        info = JSON.parse(fs.readFileSync(file, 'utf8'));
      } catch (error) {
        if (error.code === 'ENOENT') continue;
        if (!(error instanceof SyntaxError)) throw error;
      }
      const alive = info ? pidAlive(info.pid) : false;
      if (isStaleLock(info, { now: Date.now(), stuckMs: stuckMs || 0, alive, fileAgeMs: age })) {
        try { fs.unlinkSync(file); } catch (error) {
          if (error.code !== 'ENOENT') throw error;
        }
        continue;
      }
      return false;
    }
  }
  return false;
}

function releaseLock(file) {
  try {
    let finish;
    while (!(finish = tryLockUpdate(file))) sleepSync(10);
    try {
      const info = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (info.pid === process.pid) fs.unlinkSync(file);
    } finally { finish(); }
  } catch (_) { /* already gone */ }
}

// Try slot-0..slot-(max-1) in a directory. Returns the lock file path or null.
function tryAcquireSlot(dir, max, meta, stuckMs) {
  for (let i = 0; i < max; i++) {
    const file = path.join(dir, 'slot-' + i + '.lock');
    if (tryCreateLock(file, meta, stuckMs)) return file;
  }
  return null;
}

// PURE. Did a LOCAL hook refuse the push (a pre-push suite, a guard)? Positive evidence only: Git's "failed to push
// some refs" with no ref line from the remote (" ! [rejected]", " ! [remote rejected]") and no "fatal:" (network,
// authentication, missing remote). A Git that prints these messages in another language is never classified.
function pushRefusedByLocalHook(output) {
  const t = String(output || '');
  return /failed to push some refs/.test(t) && !/^\s*!\s*\[/m.test(t) && !/^fatal:/m.test(t)
    && !/Permission denied|Could not read from remote|unable to access|Connection (refused|reset|timed out)|Operation timed out/i.test(t);
}

// PURE. One line that says WHO refused the push, to put before the hook's own output (a bare "failed to push some refs"
// hid a red pre-push for a whole day: the cause was in the lines above it, or on stdout).
function pushFailureCause(output) {
  const t = String(output || '');
  if (pushRefusedByLocalHook(t)) return 'the LOCAL pre-push hook refused the push, not the remote: the reason is in the hook output below (fix it, then deliver again)';
  if (/^\s*!\s*\[(remote )?rejected\]/m.test(t)) return 'the REMOTE refused the push (see the rejected line below)';
  if (/^fatal:|Permission denied|Could not read from remote|unable to access|Connection (refused|reset|timed out)|Operation timed out/im.test(t)) return 'the push did not reach the remote (network or authentication)';
  return 'cause not recognized: read the whole output below';
}

function tail(text, n) {
  return String(text).split(/\r?\n/).slice(-n).join('\n');
}

// spec: { name: 'string' | 'bool' } -> { flags, rest }
function parseFlags(argv, spec) {
  const flags = {};
  const rest = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--') && Object.prototype.hasOwnProperty.call(spec, a.slice(2))) {
      const k = a.slice(2);
      if (spec[k] === 'bool') flags[k] = true;
      else {
        if (i + 1 >= argv.length) throw new Error('missing value for ' + a);
        flags[k] = argv[++i];
      }
    } else rest.push(a);
  }
  return { flags, rest };
}

module.exports = {
  cleanEnv, run, git, gitOut, gh, engineRun, assertSafeArg, parallelHome, sleepSync, nowIso, appendLog,
  pidAlive, isStaleLock, pushRefusedByLocalHook, pushFailureCause, tryCreateLock, releaseLock, tryAcquireSlot, tail, parseFlags,
};
