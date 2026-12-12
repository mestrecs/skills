'use strict';
// A follow-up review reads the PR's own changes since the last review, not the base commits merged in since.
const test = require('node:test');
const assert = require('node:assert');
const cp = require('child_process');
const fs = require('fs');
const path = require('path');
const { git, tmpDir, testEnv, GIT_ENV } = require('./_helpers.cjs');
const { followUpRange, roundInstructions } = require('../review-round.cjs');

const run = (dir) => (args) => cp.spawnSync('git', args, { cwd: dir, encoding: 'utf8', env: testEnv(GIT_ENV) });
const write = (dir, file, text) => fs.writeFileSync(path.join(dir, file), text);
const commitAll = (dir, msg) => { git(dir, ['add', '-A']); git(dir, ['commit', '-q', '-m', msg]); return git(dir, ['rev-parse', 'HEAD']); };
const changed = (dir, range) => git(dir, ['diff', '--name-only', range]).split('\n').filter(Boolean).sort();
const lines = (n, tag) => Array.from({ length: n }, (_, i) => tag + ' ' + i).join('\n') + '\n';

function world() {
  const dir = tmpDir('fur-');
  git(dir, ['init', '-q', '-b', 'main']);
  write(dir, 'shared.js', 'const a = 1;\nconst b = 2;\nconst c = 3;\n');
  commitAll(dir, 'base');
  git(dir, ['checkout', '-q', '-b', 'pr']);
  write(dir, 'own.js', 'export const own = 1;\n');
  const reviewed = commitAll(dir, 'own change');
  return { dir, reviewed };
}

function advanceMain(dir, edit) {
  git(dir, ['checkout', '-q', 'main']);
  edit();
  const sha = commitAll(dir, 'someone else');
  git(dir, ['checkout', '-q', 'pr']);
  return sha;
}

test('base merged in since the last review: only the PR\'s own change is in the range', () => {
  const { dir, reviewed } = world();
  const main = advanceMain(dir, () => write(dir, 'others.js', lines(300, 'theirs')));
  git(dir, ['merge', '-q', '--no-edit', 'main']);
  write(dir, 'own.js', 'export const own = 2;\n');
  const head = commitAll(dir, 'fix after review');

  const r = followUpRange(run(dir), reviewed, head, main);
  assert.strictEqual(r.ownOnly, true);
  assert.deepStrictEqual(changed(dir, r.range), ['own.js']);
  assert.deepStrictEqual(changed(dir, reviewed + '..' + head), ['others.js', 'own.js'], 'the old range carried the base');
});

test('a change the author made inside the merge commit stays in the range', () => {
  const { dir, reviewed } = world();
  const main = advanceMain(dir, () => write(dir, 'others.js', lines(50, 'theirs')));
  git(dir, ['merge', '-q', '--no-commit', 'main']);
  write(dir, 'own.js', 'export const own = 3; // edited during the merge\n');
  git(dir, ['add', 'own.js']);
  git(dir, ['commit', '-q', '--no-edit']);
  const head = git(dir, ['rev-parse', 'HEAD']);

  const r = followUpRange(run(dir), reviewed, head, main);
  assert.strictEqual(r.ownOnly, true);
  assert.deepStrictEqual(changed(dir, r.range), ['own.js']);
});

test('base not merged in since the last review: the plain range, as before', () => {
  const { dir, reviewed } = world();
  advanceMain(dir, () => write(dir, 'others.js', 'x\n'));
  write(dir, 'own.js', 'export const own = 4;\n');
  const head = commitAll(dir, 'fix without syncing');
  const main = git(dir, ['rev-parse', 'main']);

  const r = followUpRange(run(dir), reviewed, head, main);
  assert.deepStrictEqual(r, { range: reviewed + '..' + head, ownOnly: false });
});

test('the virtual merge conflicts: the plain range, as before', () => {
  const dir = tmpDir('fur-');
  git(dir, ['init', '-q', '-b', 'main']);
  write(dir, 'shared.js', 'const a = 1;\n');
  commitAll(dir, 'base');
  git(dir, ['checkout', '-q', '-b', 'pr']);
  write(dir, 'shared.js', 'const a = 2;\n');
  const reviewed = commitAll(dir, 'own change to shared');
  const main = advanceMain(dir, () => write(dir, 'shared.js', 'const a = 3;\n'));
  const merge = cp.spawnSync('git', ['merge', '-q', '--no-edit', 'main'], { cwd: dir, encoding: 'utf8', env: testEnv(GIT_ENV) });
  assert.notStrictEqual(merge.status, 0, 'the setup needs a real conflict');
  write(dir, 'shared.js', 'const a = 23;\n');
  git(dir, ['add', 'shared.js']);
  git(dir, ['commit', '-q', '--no-edit']);
  const head = git(dir, ['rev-parse', 'HEAD']);

  const r = followUpRange(run(dir), reviewed, head, main);
  assert.deepStrictEqual(r, { range: reviewed + '..' + head, ownOnly: false });
});

test('git cannot answer (unknown commit, failing command): the plain range', () => {
  const dir = tmpDir('fur-');
  git(dir, ['init', '-q', '-b', 'main']);
  const bad = '0'.repeat(40);
  assert.deepStrictEqual(followUpRange(run(dir), bad, bad, bad), { range: bad + '..' + bad, ownOnly: false });
  assert.deepStrictEqual(followUpRange(() => ({ status: 128, stdout: '' }), 'a', 'b', 'c'), { range: 'a..b', ownOnly: false });
  assert.deepStrictEqual(followUpRange(() => null, 'a', 'b', 'c'), { range: 'a..b', ownOnly: false });
});

test('roundInstructions: the follow-up names the range it got and says the base is left out', () => {
  const previous = { head: 'abc', text: 'VERDICT: APPROVE' };
  const out = roundInstructions(previous, null, 'base', 'head', { range: 'tree..head', baseLeftOut: true }).join('\n');
  assert.match(out, /Diff range: tree\.\.head\. Read any omitted diff with git diff tree\.\.head\./);
  assert.match(out, /left out of this diff/);
  const plain = roundInstructions(previous, null, 'base', 'head', {}).join('\n');
  assert.match(plain, /Diff range: abc\.\.head\./);
  assert.doesNotMatch(plain, /left out of this diff/);
  const first = roundInstructions(null, null, 'base', 'head', { baseLeftOut: true }).join('\n');
  assert.match(first, /Diff range: base\.\.\.head\./);
  assert.doesNotMatch(first, /left out of this diff/, 'a first review never says so');
});

// End to end: the reviewer blocks, the base moves on with a large change from someone else, the author fixes and
// delivers again. The follow-up prompt carries the author's fix and not the other pull request's file.
test('deliver: the follow-up review prompt leaves out what came from the base', () => {
  const h = require('./_helpers.cjs');
  const w = h.makeWorld();
  const engine = path.join(w.tmp, 'recording-engine.cjs');
  fs.writeFileSync(engine, `'use strict';
const fs = require('fs');
if (process.argv[2] === '--version') { console.log('fake 1'); process.exit(0); }
fs.appendFileSync(process.env.FAKE_PROMPTS, fs.readFileSync(0, 'utf8') + '\\n=====\\n');
if (process.env.FAKE_V === 'BLOCK') console.log('OWNER-QUESTION: keep the old key format?');
console.log('Looked.\\nVERDICT: ' + process.env.FAKE_V);
`);
  w.env.PARALLEL_PR_BIN_CLAUDE = engine;
  w.env.FAKE_PROMPTS = path.join(w.tmp, 'prompts.txt');
  const dir = h.newTask(w, 'crit-follow', { 'secure/key.js': 'export const key = 1;\n' });

  w.env.FAKE_V = 'BLOCK';
  const first = h.deliver(w, dir);
  assert.strictEqual(first.status, 3, first.stderr);

  fs.writeFileSync(path.join(w.repo, 'others.txt'), lines(400, 'from another pull request'));
  h.git(w.repo, ['add', 'others.txt']);
  h.git(w.repo, ['commit', '-q', '-m', 'someone else lands a big change']);
  h.git(w.repo, ['push', '-q', 'origin', 'main']);

  fs.writeFileSync(path.join(dir, 'secure', 'key.js'), 'export const key = 2; // the fix\n');
  h.git(dir, ['commit', '-q', '-am', 'answer the review']);
  w.env.FAKE_V = 'APPROVE';
  const second = h.deliver(w, dir);
  assert.strictEqual(second.status, 0, second.stderr);

  const prompts = fs.readFileSync(w.env.FAKE_PROMPTS, 'utf8').split('\n=====\n').filter((p) => p.trim());
  assert.strictEqual(prompts.length, 2, 'one first review and one follow-up');
  const followUp = prompts[1];
  assert.match(followUp, /## Follow-up review/);
  assert.match(followUp, /the fix/);
  assert.doesNotMatch(followUp, /from another pull request/, 'the base change is not in the follow-up diff');
  assert.match(followUp, /left out of this diff/);
});
