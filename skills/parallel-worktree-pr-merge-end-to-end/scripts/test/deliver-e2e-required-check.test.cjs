'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const h = require('./_helpers.cjs');

// The project's own check decides about the review when the changed paths say no (review.requiredCheck).
const CHECK = "const {execFileSync:x}=require('child_process');const e=process.env;require('fs').appendFileSync(e.ASKED_LOG,[e.DELIVER_PR,e.DELIVER_BASE,(e.DELIVER_HEAD||'').length].join(' ')+'\\n');" +
  "if(/create table/i.test(x('git',['diff','origin/'+e.DELIVER_BASE+'...'+e.DELIVER_HEAD,'--','lib'],{encoding:'utf8'}))){console.log('CHECK: schema text in the diff');process.exit(1)}";

function world(requiredCheck) {
  const w = h.makeWorld({ review: { requiredFor: 'critical', criticalPaths: ['secure/**'], engines: ['claude'], maxParallel: 2, requiredCheck } });
  w.env.ASKED_LOG = path.join(w.tmp, 'asked.log');
  w.asked = () => (fs.existsSync(w.env.ASKED_LOG) ? fs.readFileSync(w.env.ASKED_LOG, 'utf8').trim().split('\n') : []);
  return w;
}

test('e2e: the check asks for a review the paths did not ask for -> reviewed before the merge, one delivery', () => {
  const w = world('node check-review.cjs');
  const dir = h.newTask(w, 'diff-critical', { 'check-review.cjs': CHECK + '\n', 'lib/fixture.js': "db('CREATE TABLE t (id int)');\n" });
  const r = h.deliver(w, dir);
  assert.strictEqual(r.status, 0, r.stderr);
  assert.match(r.stderr, /review required by the project check/);
  assert.match(r.stderr, /CHECK: schema text in the diff/);
  assert.ok(h.originFiles(w).includes('reviews/REVIEW-PR1.md'), 'the review travels with the merge');
  assert.match(w.asked()[0], /^1 main 40$/, 'the check gets the merge gate environment');
});

test('e2e: the check says no -> no review; asked once per commit', () => {
  const w = world('node check-review.cjs');
  const dir = h.newTask(w, 'diff-plain', { 'check-review.cjs': CHECK + '\n', 'lib/fixture.js': 'x\n' });
  const r = h.deliver(w, dir);
  assert.strictEqual(r.status, 0, r.stderr);
  assert.ok(!h.originFiles(w).some((f) => f.startsWith('reviews/')));
  assert.strictEqual(w.asked().length, 1);
});

test('e2e: critical paths already ask for the review -> the check does not run', () => {
  const w = world('node check-review.cjs');
  const dir = h.newTask(w, 'path-critical', { 'check-review.cjs': CHECK + '\n', 'secure/key.js': 'x\n' });
  const r = h.deliver(w, dir);
  assert.strictEqual(r.status, 0, r.stderr);
  assert.ok(h.originFiles(w).includes('reviews/REVIEW-PR1.md'));
  assert.deepStrictEqual(w.asked(), []);
});

test('e2e: a check that cannot run asks for the review', () => {
  const w = world('node missing-check.cjs');
  const dir = h.newTask(w, 'check-broken');
  const r = h.deliver(w, dir);
  assert.strictEqual(r.status, 0, r.stderr);
  assert.ok(h.originFiles(w).includes('reviews/REVIEW-PR1.md'));
});
