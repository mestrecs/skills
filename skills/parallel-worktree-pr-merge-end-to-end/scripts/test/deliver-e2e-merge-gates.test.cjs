'use strict';
const test = require('node:test');
const assert = require('node:assert');
const h = require('./_helpers.cjs');

test('e2e: critical path, reviewer approves: review file travels with the merge', () => {
  const w = h.makeWorld();
  const dir = h.newTask(w, 'crit-ok', { 'secure/key.js': 'x\n' });
  const r = h.deliver(w, dir);
  assert.strictEqual(r.status, 0, r.stderr);
  assert.ok(h.originFiles(w).includes('secure/key.js'));
  assert.ok(h.originFiles(w).includes('reviews/REVIEW-PR1.md'), 'review record merged');
  const rec = h.git(w.origin, ['show', 'main:reviews/REVIEW-PR1.md']).split('\n');
  assert.strictEqual(rec[0], 'VERDICT: APPROVE');
  assert.match(rec[1], /^REVIEWED-HEAD: [0-9a-f]{40}$/);
  assert.strictEqual(h.runs(w), 1, 'a review file does not trigger a second suite run');
});

test('e2e: squash delivery waits for green checks before merging', () => {
  const w = h.makeWorld();
  const dir = h.newTask(w, 'checks');
  w.env.FAKE_CHECKS_FAIL = '1';
  const failed = h.deliver(w, dir, ['--wait-for-checks', '--squash']);
  assert.equal(failed.status, 4, failed.stderr);
  assert.ok(!h.ghState(w).calls.includes('pr merge'));
  delete w.env.FAKE_CHECKS_FAIL;
  const done = h.deliver(w, dir, ['--wait-for-checks', '--squash', '--author-email', 'ci@users.noreply.github.com']);
  assert.equal(done.status, 0, done.stderr);
  const { calls } = h.ghState(w);
  assert.ok(calls.lastIndexOf('pr checks') < calls.indexOf('pr merge'));
  assert.ok(calls.includes('SQUASH'));
  assert.ok(calls.includes('AUTHOR ci@users.noreply.github.com'));
});

test('e2e: reviewer fix commit means the suite runs again before merge', () => {
  const w = h.makeWorld();
  w.env.FAKE_ENGINE_FIX = '1';
  const dir = h.newTask(w, 'crit-fix', { 'secure/key.js': 'x\n' });
  const r = h.deliver(w, dir);
  assert.strictEqual(r.status, 0, r.stderr);
  assert.ok(h.originFiles(w).includes('reviewer-fix.txt'), 'the fix was merged');
  assert.strictEqual(h.runs(w), 2, 'tests ran again after the reviewer changed code');
});
