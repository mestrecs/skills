'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const h = require('./_helpers.cjs');

const LEGACY_REVIEW = { requiredFor: 'critical', criticalPaths: ['secure/**'], engines: ['claude'], maxParallel: 2, singlePass: false, blockCeiling: 2 };

test('e2e: with a ceiling configured, changed code gets a follow-up, two BLOCKs require separation, and delivery logs timing', () => {
  const w = h.makeWorld({ review: LEGACY_REVIEW });
  const dir = h.newTask(w, 'ceiling', { 'secure/key.js': 'initial\n' });
  w.env.FAKE_ENGINE_VERDICT = 'BLOCK';
  w.env.FAKE_ENGINE_PROMPT = path.join(w.tmp, 'prompt.txt');
  const fix = (text) => {
    fs.writeFileSync(path.join(dir, 'secure/key.js'), text + '\n');
    h.git(dir, ['commit', '-am', text]);
  };
  assert.equal(h.deliver(w, dir).status, 3);
  fix('second version');
  assert.equal(h.deliver(w, dir).status, 3);
  const second = fs.readFileSync(w.env.FAKE_ENGINE_PROMPT, 'utf8');
  assert.match(second, /RESOLVED, PARTIAL, or OPEN/);
  assert.match(second, /P2-NEW/);
  fix('optional part removed');
  const stopped = h.deliver(w, dir);
  assert.equal(stopped.status, 3);
  assert.match(stopped.stderr, /--separated/);
  assert.equal(fs.readFileSync(w.env.FAKE_ENGINE_PROMPT, 'utf8'), second);
  const direct = h.node(w, 'review.cjs', ['--pr', '1', '--dir', dir], dir);
  assert.equal(direct.status, 6, direct.stderr);
  w.env.FAKE_ENGINE_VERDICT = 'APPROVE';
  const done = h.deliver(w, dir, ['--separated', 'moved the optional part to its own PR']);
  assert.equal(done.status, 0, done.stderr);
  assert.match(fs.readFileSync(w.env.FAKE_ENGINE_PROMPT, 'utf8'), /moved the optional part to its own PR/);
  const events = fs.readFileSync(path.join(w.home, 'queue.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
  const last = events.filter((e) => e.event === 'delivery').at(-1);
  // Each review run names the repository and the full head it read, so a merge gate can tell PRs of two repos apart.
  const runs = events.filter((e) => e.event === 'review');
  assert.ok(runs.length >= 3);
  for (const r of runs) {
    assert.equal(r.repo, last.repo);
    assert.match(r.head, /^[0-9a-f]{40}$/);
  }
  assert.equal(last.blocks, 2);
  assert.equal(last.reviewedHeads, 3);
  assert.equal(last.reviewerEngine, 'claude');
  for (const ms of [last.stagesMs.push, last.stagesMs.review, last.stagesMs.tests, last.stagesMs.merge, last.reviewerFixCommitMs]) {
    assert.ok(Number.isInteger(ms) && ms >= 0);
  }
});

test('e2e: one-pass review has no BLOCK ceiling, and a BLOCK stops the line only with the owner question', () => {
  const w = h.makeWorld();
  const dir = h.newTask(w, 'onepass', { 'secure/key.js': 'initial\n' });
  w.env.FAKE_ENGINE_VERDICT = 'BLOCK';
  const fix = (text) => {
    fs.writeFileSync(path.join(dir, 'secure/key.js'), text + '\n');
    h.git(dir, ['commit', '-am', text]);
  };
  // A BLOCK without the question is not a verdict: no review file, delivery stops with exit 3.
  const bare = h.deliver(w, dir);
  assert.equal(bare.status, 3, bare.stderr);
  assert.match(bare.stderr, /OWNER-QUESTION/);
  assert.ok(!h.git(dir, ['ls-files', 'reviews']).includes('REVIEW-PR1.md'), 'no review file was written');
  // With the question the BLOCK is written, and the stop message carries the question.
  w.env.FAKE_ENGINE_QUESTION = 'May we delete the old invoices?';
  const asked = h.deliver(w, dir);
  assert.equal(asked.status, 3);
  assert.match(asked.stderr, /OWNER-QUESTION: May we delete the old invoices\?/);
  // No ceiling: three more changed heads keep being reviewed, none of them asks for --separated.
  for (const t of ['v2', 'v3', 'v4']) {
    fix(t);
    const r = h.deliver(w, dir);
    assert.equal(r.status, 3);
    assert.doesNotMatch(r.stderr, /--separated/);
  }
  delete w.env.FAKE_ENGINE_QUESTION;
  w.env.FAKE_ENGINE_VERDICT = 'APPROVE';
  fix('v5');
  const done = h.deliver(w, dir);
  assert.equal(done.status, 0, done.stderr);
});

test('e2e: one-pass prompt tells the reviewer to fix and to ask the owner, and the follow-up looks only at the delta', () => {
  const w = h.makeWorld();
  const dir = h.newTask(w, 'prompt', { 'secure/key.js': 'initial\n' });
  w.env.FAKE_ENGINE_VERDICT = 'BLOCK';
  w.env.FAKE_ENGINE_QUESTION = 'Which rule applies?';
  w.env.FAKE_ENGINE_PROMPT = path.join(w.tmp, 'prompt.txt');
  assert.equal(h.deliver(w, dir).status, 3);
  const first = fs.readFileSync(w.env.FAKE_ENGINE_PROMPT, 'utf8');
  assert.match(first, /## One pass/);
  assert.match(first, /OWNER-QUESTION: <the question/);
  const reviewed = h.git(dir, ['rev-parse', 'HEAD~1']); // HEAD is the commit that holds the review file
  fs.writeFileSync(path.join(dir, 'secure/key.js'), 'changed\n');
  h.git(dir, ['commit', '-am', 'change']);
  assert.equal(h.deliver(w, dir).status, 3);
  const second = fs.readFileSync(w.env.FAKE_ENGINE_PROMPT, 'utf8');
  assert.match(second, /Follow-up review/);
  assert.ok(second.includes('Diff range: ' + reviewed + '..'), 'the range starts at the reviewed head');
});

test('e2e: a reviewer BLOCK without the question is dropped with its edits, and the next engine reviews', () => {
  const w = h.makeWorld({ review: { requiredFor: 'critical', criticalPaths: ['secure/**'], engines: ['claude', 'codex'], maxParallel: 2 } });
  const dir = h.newTask(w, 'next-engine', { 'secure/key.js': 'initial\n' });
  w.env.FAKE_ENGINE_VERDICT = 'BLOCK';
  w.env.FAKE_ENGINE_FIX = '1';
  w.env.PARALLEL_PR_BIN_CODEX = w.engine;
  const r = h.deliver(w, dir);
  // Both stubs answer BLOCK without a question: nothing is written and the reviewer edits are gone.
  assert.equal(r.status, 3, r.stderr);
  assert.equal(h.git(dir, ['status', '--porcelain']), '');
  assert.ok(!fs.existsSync(path.join(dir, 'reviewer-fix.txt')), 'the rejected reviewer fix was discarded');
});
