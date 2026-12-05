'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const h = require('./_helpers.cjs');

const DEAD_PID = 2147483646;

test('e2e: merge lock held by a live delivery (exit 7); a dead owner is taken over', () => {
  const w = h.makeWorld();
  const lock = path.join(w.home, 'merge-acme__widgets.lock');
  fs.writeFileSync(lock, JSON.stringify({ pid: process.pid, startedAt: Date.now() }));
  const dir = h.newTask(w, 'locked');
  const before = h.mainSha(w);
  const busy = h.deliver(w, dir);
  assert.strictEqual(busy.status, 7, busy.stderr);
  assert.strictEqual(h.mainSha(w), before);
  fs.writeFileSync(lock, JSON.stringify({ pid: DEAD_PID, startedAt: Date.now() }));
  const free = h.deliver(w, dir);
  assert.strictEqual(free.status, 0, free.stderr);
  assert.ok(!fs.existsSync(lock), 'lock released after merging');
});

test('e2e: cleanup removes only merged branches', () => {
  const w = h.makeWorld();
  const merged = h.newTask(w, 'clean-merged', { 'm.txt': '1\n' });
  // simulate a merge done on the hosting side: base now contains the branch, the PR is "merged"
  h.git(merged, ['push', '-u', 'origin', 'pr/clean-merged']);
  h.git(w.origin, ['update-ref', 'refs/heads/main', h.git(merged, ['rev-parse', 'HEAD'])]);
  fs.writeFileSync(w.state, JSON.stringify({ prs: [{ number: 1, head: 'pr/clean-merged', state: 'merged' }], calls: [] }));
  const open = h.newTask(w, 'clean-open', { 'open.txt': '1\n' });
  const fresh = h.node(w, 'worktree.cjs', ['new', 'clean-fresh']).stdout.trim();
  const r = h.node(w, 'cleanup.cjs', []);
  assert.strictEqual(r.status, 0, r.stderr);
  assert.ok(!fs.existsSync(merged), 'merged work removed');
  assert.ok(fs.existsSync(path.join(w.repo, 'node_modules', 'dep.txt')), 'dependencies of the main checkout intact');
  assert.ok(fs.existsSync(open), 'unmerged work kept');
  assert.ok(fs.existsSync(fresh), 'a brand-new empty branch is not mistaken for merged');
});
