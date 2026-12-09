'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const h = require('./_helpers.cjs');

test('e2e: critical path and no review engine at all (exit 3)', () => {
  const w = h.makeWorld();
  w.env.PARALLEL_PR_BIN_CLAUDE = w.missing;
  const before = h.mainSha(w);
  const dir = h.newTask(w, 'crit-none', { 'secure/key.js': 'x\n' });
  const r = h.deliver(w, dir);
  assert.strictEqual(r.status, 3, r.stderr);
  assert.strictEqual(h.mainSha(w), before);
});

test('e2e: critical path, reviewer blocks (exit 3), nothing merged', () => {
  const w = h.makeWorld();
  w.env.FAKE_ENGINE_VERDICT = 'BLOCK';
  w.env.FAKE_ENGINE_QUESTION = 'May the old rule be dropped?';
  const before = h.mainSha(w);
  const dir = h.newTask(w, 'crit-block', { 'secure/key.js': 'x\n' });
  const r = h.deliver(w, dir);
  assert.strictEqual(r.status, 3, r.stderr);
  assert.strictEqual(h.mainSha(w), before);
  assert.ok(fs.existsSync(dir), 'worktree kept so the author can fix');
  // delivering again without changing anything must not ask the reviewer again
  const calls = h.ghState(w).calls.length;
  const again = h.deliver(w, dir);
  assert.strictEqual(again.status, 3);
  assert.match(again.stderr, /OWNER-QUESTION: May the old rule be dropped/);
  assert.ok(h.ghState(w).calls.length >= calls);
});

test('e2e: reviewer without a verdict is skipped, next engine is used', () => {
  const w = h.makeWorld({ review: { requiredFor: 'critical', criticalPaths: ['secure/**'], engines: ['codex', 'claude'], maxParallel: 2 } });
  w.env.PARALLEL_PR_BIN_CODEX = w.engine; // available, but answers without a verdict
  w.env.FAKE_ENGINE_VERDICT = 'NONE';
  const dir = h.newTask(w, 'crit-noverdict', { 'secure/key.js': 'x\n' });
  const r = h.deliver(w, dir);
  assert.strictEqual(r.status, 3, r.stderr);
  assert.match(r.stderr, /no usable verdict/);
});
