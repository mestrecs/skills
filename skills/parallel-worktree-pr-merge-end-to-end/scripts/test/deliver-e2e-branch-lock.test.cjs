'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const h = require('./_helpers.cjs');
const deliver = require('../deliver.cjs');

const DEAD_PID = 2147483646;
const REPO = 'acme/widgets';
// the lock lives in the world's own home, never in the real one
const deliveryLockFile = (w, branch) => {
  process.env.PARALLEL_PR_HOME = w.home;
  return deliver.deliveryLockFile(REPO, branch);
};

test('e2e: a second delivery of the same branch exits 7 at once, naming the owner', () => {
  const w = h.makeWorld();
  const dir = h.newTask(w, 'twice');
  const lock = deliveryLockFile(w, 'pr/twice');
  fs.writeFileSync(lock, JSON.stringify({ pid: process.pid, startedAt: Date.now() }));
  const before = h.mainSha(w);
  const second = h.deliver(w, dir);
  assert.strictEqual(second.status, 7, second.stderr);
  assert.match(second.stderr, new RegExp('another delivery of pr/twice is running \\(pid ' + process.pid + '\\); wait for it'));
  assert.strictEqual(h.mainSha(w), before);
  assert.strictEqual(h.runs(w), 0, 'no test run started');
  assert.ok(fs.existsSync(lock), 'the owner keeps its lock');
});

test('e2e: a lock left by a dead process is taken over and released after the merge', () => {
  const w = h.makeWorld();
  const dir = h.newTask(w, 'stale');
  const lock = deliveryLockFile(w, 'pr/stale');
  fs.writeFileSync(lock, JSON.stringify({ pid: DEAD_PID, startedAt: Date.now() }));
  const r = h.deliver(w, dir);
  assert.strictEqual(r.status, 0, r.stderr);
  assert.ok(!fs.existsSync(lock), 'lock released');
});

test('e2e: the lock is released when the delivery stops, and other branches are not blocked', () => {
  const w = h.makeWorld();
  const busy = h.newTask(w, 'busy');
  const other = h.newTask(w, 'other', { 'other.txt': 'o\n' });
  fs.writeFileSync(deliveryLockFile(w, 'pr/busy'), JSON.stringify({ pid: process.pid, startedAt: Date.now() }));
  assert.strictEqual(h.deliver(w, busy).status, 7);
  const ok = h.deliver(w, other);
  assert.strictEqual(ok.status, 0, ok.stderr);
  assert.ok(!fs.existsSync(deliveryLockFile(w, 'pr/other')));
  // a delivery that stops early (dirty tree) still frees its lock
  const dirty = h.newTask(w, 'dirty', { 'dirty.txt': 'd\n' });
  fs.writeFileSync(require('path').join(dirty, 'loose.txt'), 'x\n');
  assert.strictEqual(h.deliver(w, dirty).status, 2);
  assert.ok(!fs.existsSync(deliveryLockFile(w, 'pr/dirty')), 'lock released after a stop');
});
