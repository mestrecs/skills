'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const h = require('./_helpers.cjs');
const c = require('../common.cjs');

const DEAD_PID = 2147483646;

test('isStaleLock: dead owner, stuck owner, fresh live owner, half-written file', () => {
  const now = 1_000_000;
  assert.strictEqual(c.isStaleLock({ pid: 1, startedAt: now }, { now, stuckMs: 0, alive: false, fileAgeMs: 0 }), true, 'dead pid is stale');
  assert.strictEqual(c.isStaleLock({ pid: 1, startedAt: now - 20 * 60000 }, { now, stuckMs: 15 * 60000, alive: true, fileAgeMs: 0 }), true, 'alive but stuck is stale');
  assert.strictEqual(c.isStaleLock({ pid: 1, startedAt: now - 1000 }, { now, stuckMs: 15 * 60000, alive: true, fileAgeMs: 0 }), false, 'fresh and alive is kept');
  assert.strictEqual(c.isStaleLock(null, { now, stuckMs: 0, alive: false, fileAgeMs: 100 }), false, 'file still being written');
  assert.strictEqual(c.isStaleLock(null, { now, stuckMs: 0, alive: false, fileAgeMs: 60000 }), true, 'old garbage file');
});

test('tryCreateLock: live owner blocks, dead owner is taken over, only the owner releases', () => {
  const dir = h.tmpDir('ppr-lock-');
  const file = path.join(dir, 'x.lock');
  assert.strictEqual(c.tryCreateLock(file, {}, 0), true);
  assert.strictEqual(c.tryCreateLock(file, {}, 0), false, 'we are alive, lock is busy');
  fs.writeFileSync(file, JSON.stringify({ pid: DEAD_PID, startedAt: Date.now() }));
  assert.strictEqual(c.tryCreateLock(file, {}, 0), true, 'dead pid: taken over');
  assert.strictEqual(JSON.parse(fs.readFileSync(file, 'utf8')).pid, process.pid);
  fs.writeFileSync(file, JSON.stringify({ pid: process.pid, startedAt: Date.now() - 3600_000 }));
  assert.strictEqual(c.tryCreateLock(file, {}, 60_000), true, 'alive but older than stuckMs: taken over');
  fs.writeFileSync(file, JSON.stringify({ pid: DEAD_PID, startedAt: Date.now() }));
  c.releaseLock(file);
  assert.ok(fs.existsSync(file), 'a lock owned by someone else is not released by us');
});

test('tryAcquireSlot: respects the number of slots', () => {
  const dir = h.tmpDir('ppr-slots-');
  const a = c.tryAcquireSlot(dir, 2, {}, 0);
  const b = c.tryAcquireSlot(dir, 2, {}, 0);
  assert.ok(a && b && a !== b);
  assert.strictEqual(c.tryAcquireSlot(dir, 2, {}, 0), null);
});

test('tryCreateLock retries twice-released update guards', (t) => {
  const dir = h.tmpDir('ppr-lock-released-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'merge.lock');
  const rename = fs.renameSync;
  let attempts = 0;
  fs.renameSync = (source, target) => {
    if (target === file + '.update' && ++attempts <= 2) {
      // The competitor released the guard before readdir can inspect it.
      throw Object.assign(new Error('update guard collision'), { code: 'EEXIST' });
    }
    rename(source, target);
  };
  try { assert.equal(c.tryCreateLock(file, {}, 0), true); }
  finally { fs.renameSync = rename; }
  assert.equal(attempts, 3);
  c.releaseLock(file);
});

test('tryCreateLock: only one stale-lock contender enters the critical section', (t) => {
  const dir = h.tmpDir('ppr-lock-race-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'merge.lock');
  fs.writeFileSync(file, JSON.stringify({ pid: DEAD_PID, startedAt: Date.now() }));
  const guard = file + '.update';
  fs.mkdirSync(guard);
  fs.writeFileSync(path.join(guard, DEAD_PID + '-crashed'), '');

  // Pause the first contender just before removing the stale owner. The second
  // must be excluded even though it would otherwise observe that same stale lock.
  const unlink = fs.unlinkSync;
  let competing;
  fs.unlinkSync = (target) => {
    if (target === file && competing === undefined) {
      fs.unlinkSync = unlink;
      competing = c.tryCreateLock(file, { contender: 'second' }, 0);
    }
    return unlink(target);
  };
  let acquired;
  try { acquired = c.tryCreateLock(file, { contender: 'first' }, 0); }
  finally { fs.unlinkSync = unlink; }
  assert.deepStrictEqual([acquired, competing], [true, false]);
  assert.strictEqual(JSON.parse(fs.readFileSync(file, 'utf8')).contender, 'first');
  c.releaseLock(file);
  assert.strictEqual(c.tryCreateLock(file, {}, 0), true);
});

test('cleanEnv drops inherited git location variables', () => {
  const previous = process.env.GIT_DIR;
  process.env.GIT_DIR = '/nowhere';
  try {
    assert.strictEqual(c.cleanEnv().GIT_DIR, undefined);
    assert.strictEqual(c.cleanEnv({ A: '1' }).A, '1');
  } finally {
    if (previous === undefined) delete process.env.GIT_DIR;
    else process.env.GIT_DIR = previous;
  }
});

test('cleanEnv drops every spelling of a git location variable', () => {
  const previous = process.env.git_work_tree;
  process.env.git_work_tree = '/nowhere';
  try {
    const env = c.cleanEnv();
    assert.deepStrictEqual(Object.keys(env).filter((k) => k.toUpperCase() === 'GIT_WORK_TREE'), []);
  } finally {
    if (previous === undefined) delete process.env.git_work_tree;
    else process.env.git_work_tree = previous;
  }
});

test('assertSafeArg rejects shell metacharacters', () => {
  assert.strictEqual(c.assertSafeArg('gpt-5.1', 'm'), 'gpt-5.1');
  assert.throws(() => c.assertSafeArg('x; rm -rf /', 'm'));
});

test('parseFlags: values, booleans, leftovers', () => {
  const r = c.parseFlags(['--a', '1', '--b', 'x', 'y'], { a: 'string', b: 'bool' });
  assert.deepStrictEqual(r.flags, { a: '1', b: true });
  assert.deepStrictEqual(r.rest, ['x', 'y']);
  assert.throws(() => c.parseFlags(['--a'], { a: 'string' }));
});
