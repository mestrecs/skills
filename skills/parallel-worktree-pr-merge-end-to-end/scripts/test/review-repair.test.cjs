'use strict';
// Field report (2026-12-12): in two days 31 finished reviews were thrown away because the repository's own commit or
// push hook rejected the reviewer's edits (a new item missing from a list the project checks, a form the project
// forbids). Each one cost a whole new review round. Now the engine that reviewed gets the check's output and fixes
// its own edits in the same pass, at most review.repairAttempts times.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const h = require('./_helpers.cjs');
const review = require('../review.cjs');
const { validateConfig: validate, DEFAULTS } = require('../config.cjs');

// A reviewer that fixes a file the wrong way (BAD) and approves; asked to repair, it writes what the check wants.
const ENGINE = `'use strict';
const fs = require('fs');
if (process.argv[2] === '--version') { console.log('fake 1'); process.exit(0); }
const prompt = fs.readFileSync(0, 'utf8');
fs.appendFileSync(process.env.FAKE_PROMPTS, prompt + '\\n=====\\n');
fs.mkdirSync('secure', { recursive: true });
if (prompt.includes('rejected your edits')) {
  if (!process.env.FAKE_REPAIR_NOOP) fs.writeFileSync('secure/reviewer.txt', 'GOOD\\n');
  console.log('Corrected.');
  process.exit(0);
}
fs.writeFileSync('secure/reviewer.txt', 'BAD\\n');
console.log('Fixed one thing.\\nVERDICT: APPROVE');
`;

const COMMIT_HOOK = '#!/bin/sh\n'
  + 'if git show :secure/reviewer.txt 2>/dev/null | grep -q BAD; then\n'
  + '  echo "BLOCKED: secure/reviewer.txt says BAD; the project wants GOOD" >&2\n'
  + '  exit 1\n'
  + 'fi\n'
  + 'exit 0\n';

const PUSH_HOOK = '#!/bin/sh\n'
  + 'if git show HEAD:secure/reviewer.txt 2>/dev/null | grep -q BAD; then\n'
  + '  echo "not ok 7 - list check: secure/reviewer.txt says BAD; the project wants GOOD" >&2\n'
  + '  exit 1\n'
  + 'fi\n'
  + 'exit 0\n';

function world(hooks, reviewOverrides) {
  const w = h.makeWorld(reviewOverrides ? {
    review: Object.assign({ requiredFor: 'critical', criticalPaths: ['secure/**'], engines: ['claude'], maxParallel: 2 }, reviewOverrides),
  } : undefined);
  const engine = path.join(w.tmp, 'repair-engine.cjs');
  fs.writeFileSync(engine, ENGINE);
  w.env.PARALLEL_PR_BIN_CLAUDE = engine;
  w.prompts = path.join(w.tmp, 'prompts.txt');
  w.env.FAKE_PROMPTS = w.prompts;
  const dir = h.newTask(w, 'crit-repair', { 'secure/key.js': 'x\n' });
  // Hooks go in after the author's commit: only the reviewer's edits meet them.
  const hooksDir = path.join(w.repo, '.git', 'hooks');
  for (const [name, body] of Object.entries(hooks)) {
    fs.writeFileSync(path.join(hooksDir, name), body);
    fs.chmodSync(path.join(hooksDir, name), 0o755);
  }
  return { w, dir };
}

const repairs = (w) => {
  const f = path.join(w.home, 'queue.jsonl');
  if (!fs.existsSync(f)) return [];
  return fs.readFileSync(f, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((e) => e.event === 'review-repair');
};
const onMain = (w, file) => h.git(w.origin, ['show', 'main:' + file]).trim();

test('check output: no color codes, no line-ending warnings, no blank lines, the end kept', () => {
  const raw = "warning: in the working copy of 'a.js', LF will be replaced by CRLF the next time Git touches it\n"
    + 'warning: LF will be replaced by CRLF in b.js.\n\n'
    + '\x1b[31m[guard] BLOCKED: a.js:3 filters by one company\x1b[0m\n'
    + 'warning: something else that matters\n';
  assert.strictEqual(review.cleanCheckOutput(raw), '[guard] BLOCKED: a.js:3 filters by one company\nwarning: something else that matters');
  const long = Array.from({ length: 200 }, (_, i) => 'line ' + i).join('\n');
  const out = review.cleanCheckOutput(long).split('\n');
  assert.strictEqual(out.length, 80);
  assert.strictEqual(out[79], 'line 199', 'the end is kept: the reason comes last');
  assert.ok(review.cleanCheckOutput('x'.repeat(9000)).length <= 6000);
});

test('a push refused by the remote is not repaired; a push refused by a local hook is', () => {
  assert.ok(review.pushRejectedByRemote(' ! [rejected]        HEAD -> pr/x (fetch first)\nerror: failed to push some refs'));
  assert.ok(review.pushRejectedByRemote(' ! [remote rejected] HEAD -> pr/x (protected branch hook declined)'));
  assert.ok(review.pushRejectedByRemote(' ! [rejected] HEAD -> pr/x (non-fast-forward)'));
  assert.ok(!review.pushRejectedByRemote("[pre-push] FAILED: npm test\nnot ok 3 - list check\nerror: failed to push some refs to 'origin'"));
});

test('repairAttempts: default 2, 0 turns it off, the config accepts 0 to 5 only', () => {
  assert.strictEqual(review.repairAttempts({}), 2);
  assert.strictEqual(review.repairAttempts({ repairAttempts: 0 }), 0);
  assert.strictEqual(DEFAULTS.review.repairAttempts, 2);
  const withValue = (v) => validate(Object.assign({}, DEFAULTS, { repo: 'acme/widgets', review: Object.assign({}, DEFAULTS.review, { repairAttempts: v }) }));
  assert.deepStrictEqual(withValue(0).filter((e) => /repairAttempts/.test(e)), []);
  assert.deepStrictEqual(withValue(5).filter((e) => /repairAttempts/.test(e)), []);
  assert.ok(withValue(6).some((e) => /repairAttempts/.test(e)));
  assert.ok(withValue(1.5).some((e) => /repairAttempts/.test(e)));
});

test('the repair prompt carries the stage, the verdict, the files and the check output', () => {
  const p = review.repairPrompt({ number: '12', stage: 'commit hook', output: 'BLOCKED: a.js', verdict: 'APPROVE', changed: ['a.js'] });
  assert.match(p, /pull request #12/);
  assert.match(p, /commit hook rejected your edits/);
  assert.match(p, /your verdict: APPROVE/);
  assert.match(p, /Files you changed: a\.js/);
  assert.match(p, /BLOCKED: a\.js/);
  assert.match(p, /Do not remove or weaken a test, a check or a hook/);
});

test('e2e: the commit hook rejects the reviewer fix, the reviewer repairs it, the delivery merges', () => {
  const { w, dir } = world({ 'pre-commit': COMMIT_HOOK });
  const r = h.deliver(w, dir);
  assert.strictEqual(r.status, 0, r.stderr);
  assert.strictEqual(onMain(w, 'secure/reviewer.txt'), 'GOOD', 'the repaired fix landed');
  const ev = repairs(w);
  assert.deepStrictEqual(ev.map((e) => [e.stage, e.attempt]), [['commit hook', 1]]);
  const prompts = fs.readFileSync(w.prompts, 'utf8');
  assert.match(prompts, /BLOCKED: secure\/reviewer\.txt says BAD/, 'the reviewer saw the hook output');
  assert.doesNotMatch(prompts, /will be replaced by/, 'without Git line-ending noise');
});

test('e2e: the push hook rejects the reviewer fix, the reviewer repairs it, the report names the repaired head', () => {
  const { w, dir } = world({ 'pre-push': PUSH_HOOK });
  const r = h.deliver(w, dir);
  assert.strictEqual(r.status, 0, r.stderr);
  assert.strictEqual(onMain(w, 'secure/reviewer.txt'), 'GOOD');
  assert.deepStrictEqual(repairs(w).map((e) => [e.stage, e.attempt]), [['push hook', 1]]);
  const report = review.parseReviewFile(onMain(w, 'reviews/REVIEW-PR1.md'));
  assert.strictEqual(report.verdict, 'APPROVE');
  assert.strictEqual(h.git(w.origin, ['show', report.head + ':secure/reviewer.txt']).trim(), 'GOOD', 'the report was written for the repaired code');
  const reports = h.git(w.origin, ['log', '--format=%s', 'main']).split(/\r?\n/).filter((s) => /^review: PR 1 /.test(s));
  assert.deepStrictEqual(reports, ['review: PR 1 APPROVE'], 'the refused report commit was taken back, not left in the history');
});

test('e2e: a repair that does not fix it stops after the attempts, with the hook reason shown', () => {
  const { w, dir } = world({ 'pre-commit': COMMIT_HOOK });
  w.env.FAKE_REPAIR_NOOP = '1';
  const r = h.deliver(w, dir);
  assert.strictEqual(r.status, 3, r.stderr);
  assert.match(r.stderr, /BLOCKED: secure\/reviewer\.txt says BAD/);
  assert.deepStrictEqual(repairs(w).map((e) => e.attempt), [1, 2]);
});

test('e2e: review.repairAttempts 0 keeps the old stop, now with the hook reason instead of Git warnings', () => {
  const { w, dir } = world({ 'pre-commit': COMMIT_HOOK }, { repairAttempts: 0 });
  const r = h.deliver(w, dir);
  assert.strictEqual(r.status, 3, r.stderr);
  assert.match(r.stderr, /BLOCKED: secure\/reviewer\.txt says BAD/);
  assert.deepStrictEqual(repairs(w), []);
});
