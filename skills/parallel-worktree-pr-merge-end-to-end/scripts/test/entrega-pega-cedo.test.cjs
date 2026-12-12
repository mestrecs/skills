'use strict';
// Field report (2026-12-12): each delivery of a busy repository took 3 to 10 tries, and every try cost a whole suite.
// The causes were seen late: a push refused by the pre-push hook arrived as a bare "failed to push some refs", the
// quick check never looked at the reviewer's commits, and a scratch folder of the reviewer rode along in a PR.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const h = require('./_helpers.cjs');
const common = require('../common.cjs');
const review = require('../review.cjs');

test('push failure: says whether the local hook, the remote or the network refused it', () => {
  const hook = "[pre-push] FAILED: npm test\nnot ok 3 - list check\nerror: failed to push some refs to 'https://example.invalid/r.git'";
  assert.match(common.pushFailureCause(hook), /LOCAL pre-push hook/);
  assert.match(common.pushFailureCause(" ! [rejected] HEAD -> pr/x (fetch first)\nerror: failed to push some refs to 'origin'"), /REMOTE/);
  assert.match(common.pushFailureCause("fatal: unable to access 'https://example.invalid/r.git/'"), /network or authentication/);
  assert.match(common.pushFailureCause('something odd'), /not recognized/);
  assert.strictEqual(review.pushRefusedByLocalHook, common.pushRefusedByLocalHook);
});

test('commitLeftovers never takes the reviewer scratch folders (.review-*) into a fix commit', () => {
  const w = h.makeWorld();
  fs.mkdirSync(path.join(w.repo, '.review-db'));
  fs.writeFileSync(path.join(w.repo, '.review-db', 'big.bin'), 'x'.repeat(1000));
  fs.writeFileSync(path.join(w.repo, 'fixed.txt'), 'fixed\n');
  const prev = [process.env.GIT_AUTHOR_NAME, process.env.GIT_AUTHOR_EMAIL, process.env.GIT_COMMITTER_NAME, process.env.GIT_COMMITTER_EMAIL];
  Object.assign(process.env, { GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' });
  try { assert.strictEqual(review.commitLeftovers(w.repo, []), true); } finally {
    ['GIT_AUTHOR_NAME', 'GIT_AUTHOR_EMAIL', 'GIT_COMMITTER_NAME', 'GIT_COMMITTER_EMAIL'].forEach((k, i) => { if (prev[i] === undefined) delete process.env[k]; else process.env[k] = prev[i]; });
  }
  const changed = h.git(w.repo, ['show', '--name-only', '--format=', 'HEAD']).trim().split(/\r?\n/);
  assert.deepStrictEqual(changed, ['fixed.txt']);
});

test('e2e: the quick check runs again on the head the reviewer left, before the suite and the push', () => {
  const w = h.makeWorld({ quickCheckCommand: 'node quick.cjs' });
  w.env.FAKE_ENGINE_FIX = '1';
  const before = h.mainSha(w);
  const dir = h.newTask(w, 'crit-quick', {
    'secure/key.js': 'x\n',
    'quick.cjs': "const fs=require('fs');if(fs.existsSync('reviewer-fix.txt')){console.log('QUICK: reviewer-fix.txt is not allowed');process.exit(1);}\n",
  });
  const r = h.deliver(w, dir);
  assert.strictEqual(r.status, 6, r.stderr);
  assert.match(r.stderr, /quick check failed after the review commits/);
  assert.match(r.stderr, /QUICK: reviewer-fix\.txt/);
  assert.strictEqual(h.mainSha(w), before);
});
