'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const h = require('./_helpers.cjs');

test('e2e: ordinary change is tested, merged with match-head-commit, worktree cleaned', () => {
  const w = h.makeWorld();
  const dir = h.newTask(w, 'happy');
  const head = h.git(dir, ['rev-parse', 'HEAD']);
  const r = h.deliver(w, dir);
  assert.strictEqual(r.status, 0, r.stderr);
  assert.ok(h.originFiles(w).includes('feature.txt'), 'change reached the base branch');
  assert.strictEqual(h.mainSha(w), head);
  const st = h.ghState(w);
  assert.ok(st.calls.some((c) => c === 'MATCH ' + head + ' HAVE ' + head), 'merge used --match-head-commit with the tested head');
  assert.ok(!fs.existsSync(dir), 'worktree removed');
  assert.strictEqual(h.git(w.repo, ['branch', '--list', 'pr/happy']), '', 'local branch deleted');
  assert.strictEqual(h.runs(w), 1, 'suite ran once');
  assert.ok(fs.existsSync(path.join(w.repo, 'node_modules', 'dep.txt')), 'main checkout dependencies intact');
});

test('e2e: docs only goes straight to base when configured, without a PR', () => {
  const w = h.makeWorld({ docsDirectToBase: true });
  const dir = h.newTask(w, 'docs', { 'docs/guide.md': '# hi\n' });
  const r = h.deliver(w, dir);
  assert.strictEqual(r.status, 0, r.stderr);
  assert.ok(h.originFiles(w).includes('docs/guide.md'));
  assert.strictEqual(h.ghState(w).prs.length, 0);
});

test('e2e: post-merge command failure after a real merge is exit 1', () => {
  const w = h.makeWorld({ deploy: { mode: 'command', command: 'node -e "process.exit(9)"' } });
  const dir = h.newTask(w, 'deploy-fails');
  const r = h.deliver(w, dir);
  assert.strictEqual(r.status, 1, r.stderr);
  assert.ok(h.originFiles(w).includes('feature.txt'), 'it was merged');
});
