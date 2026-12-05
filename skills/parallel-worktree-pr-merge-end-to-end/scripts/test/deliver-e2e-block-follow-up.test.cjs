'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const h = require('./_helpers.cjs');

test('e2e: changed code gets a follow-up, two BLOCKs require separation, and delivery logs timing', () => {
  const w = h.makeWorld();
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
  assert.equal(last.blocks, 2);
  assert.equal(last.reviewedHeads, 3);
  assert.equal(last.reviewerEngine, 'claude');
  for (const ms of [last.stagesMs.push, last.stagesMs.review, last.stagesMs.tests, last.stagesMs.merge, last.reviewerFixCommitMs]) {
    assert.ok(Number.isInteger(ms) && ms >= 0);
  }
});
