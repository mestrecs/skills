'use strict';
// Field report: the delivery record lacked branch/head when it stopped before a PR, and a failed review engine left no reason.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const h = require('./_helpers.cjs');
const r = require('../review.cjs');

test('e2e: a delivery that stops before the PR still logs branch and head', () => {
  const w = h.makeWorld();
  const dir = h.newTask(w, 'logged', { FAIL: 'x\n', 'feature.txt': 'y\n' });
  const res = h.deliver(w, dir);
  assert.strictEqual(res.status, 6, res.stderr);
  const rec = fs.readFileSync(path.join(w.home, 'queue.jsonl'), 'utf8').trim().split('\n').map(JSON.parse)
    .filter((e) => e.event === 'delivery').at(-1);
  assert.strictEqual(rec.branch, h.git(dir, ['rev-parse', '--abbrev-ref', 'HEAD']));
  assert.strictEqual(rec.head, h.git(dir, ['rev-parse', 'HEAD']));
  assert.strictEqual(rec.pr, undefined);
  assert.ok(rec.stopReason && rec.stopReason.length <= 300, 'stop reason missing: ' + JSON.stringify(rec));
  assert.ok(res.stderr.replace(/\s+/g, ' ').includes(rec.stopReason.slice(0, 40)), rec.stopReason);
});

test('engineErrorTail: short, from the end, and without secrets', () => {
  const fake = 'ghp_' + 'a1B2c3D4e5F6g7H8i9J0k1L2';
  const res = { status: 1, stdout: '', stderr: 'x'.repeat(500) + '\nAuth failed with token ' + fake + ' and Bearer abc.def-123\nout of credits' };
  const tail = r.engineErrorTail(res);
  assert.ok(tail.length <= 300);
  assert.match(tail, /out of credits$/);
  assert.ok(!tail.includes(fake));
  assert.ok(!/Bearer abc/.test(tail));
  assert.strictEqual(r.engineErrorTail({ status: 1 }), '');
});

test('stopReason: from the start, at most 300 characters, without secrets', () => {
  const { stopReason } = require('../deliver.cjs');
  const fake = 'ghp_' + 'a1B2c3D4e5F6g7H8i9J0k1L2';
  const reason = stopReason(new Error('merge gate refused (gate.cjs):\n  body lacks the owner line, token ' + fake + '\n' + 'x'.repeat(500)));
  assert.match(reason, /^merge gate refused \(gate\.cjs\): body lacks the owner line/);
  assert.ok(reason.length <= 300);
  assert.ok(!reason.includes(fake));
  assert.strictEqual(stopReason(undefined), '');
});
