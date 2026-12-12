'use strict';
// A conflict with the base no longer ends the delivery at once: Mergiraf (when installed), then the review engine,
// try to resolve it, and what they produce is never trusted: the suite and the review gate run again on the new head.
// Real Git in temporary folders, a fake engine and a fake Mergiraf (node scripts, so this runs on Windows, Linux, macOS).
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const h = require('./_helpers.cjs');
const syncResolve = require('../sync-resolve.cjs');
const { validateConfig, mergeDeep, DEFAULTS } = require('../config.cjs');

for (const k of Object.keys(process.env)) {
  if (/^GIT_(DIR|WORK_TREE|INDEX_FILE)$/i.test(k)) delete process.env[k];
}

// FAKE_RESOLVE: ok (writes both sides), underline (both sides under a heading), markers (leaves markers), commit (commits by itself), nothing, other (edits another file), staged (edits and stages another file).
// Every run is logged to FAKE_LOG: what it was asked, and whether a merge lock existed at that moment.
const ENGINE = `'use strict';
const fs = require('fs'); const path = require('path'); const cp = require('child_process');
if (process.argv[2] === '--version') { console.log('fake 1'); process.exit(0); }
const prompt = fs.readFileSync(0, 'utf8');
const home = process.env.PARALLEL_PR_HOME;
const lockHeld = fs.readdirSync(home).some((f) => /^merge-.*\\.lock$/.test(f));
const log = (o) => fs.appendFileSync(process.env.FAKE_LOG, JSON.stringify(o) + '\\n');
if (prompt.includes('You are resolving a git merge')) {
  const lines = prompt.split('\\n');
  const start = lines.indexOf('Files in conflict:') + 1;
  const files = [];
  for (let i = start; i < lines.length && lines[i].startsWith('- '); i++) files.push(lines[i].slice(2));
  log({ kind: 'resolve', lockHeld, files, prompt });
  const mode = process.env.FAKE_RESOLVE || 'ok';
  for (const f of files) {
    if (mode === 'ok' || mode === 'commit' || mode === 'other' || mode === 'staged') fs.writeFileSync(f, 'mine\\ntheirs\\n');
    if (mode === 'underline') fs.writeFileSync(f, 'Title\\n=======\\nmine\\ntheirs\\n');
    if (mode === 'markers') fs.writeFileSync(f, '<<<<<<< HEAD\\nmine\\n=======\\ntheirs\\n>>>>>>> origin/main\\n');
  }
  if (mode === 'other' || mode === 'staged') fs.writeFileSync('check.cjs', fs.readFileSync('check.cjs', 'utf8') + '// touched\\n');
  if (mode === 'staged') cp.execFileSync('git', ['add', 'check.cjs']);
  if (mode === 'editfail') { for (const f of files) fs.writeFileSync(f, 'half done\\n'); process.exit(1); }
  if (mode === 'commit') { cp.execFileSync('git', ['add', '-A']); cp.execFileSync('git', ['commit', '--no-edit']); }
  console.log('Resolved.');
  process.exit(0);
}
log({ kind: 'review', lockHeld });
console.log('Looked at the diff.\\nVERDICT: APPROVE');
`;

const MERGIRAF = `'use strict';
const fs = require('fs');
const a = process.argv.slice(2);
if (a[0] === '--version') { console.log('mergiraf fake'); process.exit(0); }
fs.appendFileSync(process.env.FAKE_MG_LOG, JSON.stringify({ args: a, params: process.env.GIT_CONFIG_PARAMETERS || '' }) + '\\n');
if (process.env.FAKE_MG_FAIL) process.exit(1);
fs.writeFileSync(a[a.indexOf('--git') + 2], 'merged by mergiraf\\n');
process.exit(0);
`;

function world(cfg, files, moverLimit) {
  const w = h.makeWorld(Object.assign({ review: { requiredFor: 'critical', criticalPaths: ['secure/**'], engines: ['claude'], maxParallel: 2 } }, cfg || {}));
  if (moverLimit) moverSuite(w, moverLimit);
  const engine = path.join(w.tmp, 'resolver-engine.cjs');
  fs.writeFileSync(engine, ENGINE);
  w.env.PARALLEL_PR_BIN_CLAUDE = engine;
  w.log = path.join(w.tmp, 'engine-log.jsonl');
  w.env.FAKE_LOG = w.log;
  w.mgLog = path.join(w.tmp, 'mergiraf-log.jsonl');
  w.env.FAKE_MG_LOG = w.mgLog;
  const dir = h.newTask(w, 'conf', files || { 'a.txt': 'mine\n' });
  return { w, dir };
}

function useMergiraf(w) {
  const bin = path.join(w.tmp, 'mergiraf-fake.cjs');
  fs.writeFileSync(bin, MERGIRAF);
  w.env.PARALLEL_PR_BIN_MERGIRAF = bin;
}

// Someone else lands a change on the base that conflicts with the task's.
function baseMoves(w, file, content, tag) {
  const other = path.join(w.tmp, 'other-' + (tag || 'x'));
  h.git(w.tmp, ['clone', w.origin, other]);
  fs.mkdirSync(path.dirname(path.join(other, file)), { recursive: true });
  fs.writeFileSync(path.join(other, file), content);
  h.git(other, ['add', file]);
  h.git(other, ['commit', '-m', 'other change ' + (tag || '')]);
  h.git(other, ['push', 'origin', 'HEAD:main']);
}

const readLines = (file) => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
const queue = (w) => readLines(path.join(w.home, 'queue.jsonl'));
const resolves = (w) => queue(w).filter((e) => e.event === 'sync-resolve');
const engineRuns = (w, kind) => readLines(w.log).filter((e) => e.kind === kind);
const onMain = (w, file) => h.git(w.origin, ['show', 'main:' + file]);
const noMergeInProgress = (dir) => assert.throws(() => h.git(dir, ['rev-parse', '-q', '--verify', 'MERGE_HEAD']), 'no merge in progress');
const cleanTree = (dir) => assert.strictEqual(h.git(dir, ['status', '--porcelain']).replace(/\?\? node_modules/, '').trim(), '', 'worktree left clean');

test('a) no conflict: nothing is resolved, nothing changes', () => {
  const { w, dir } = world();
  baseMoves(w, 'other.txt', 'unrelated\n');
  const r = h.deliver(w, dir);
  assert.strictEqual(r.status, 0, r.stderr);
  assert.strictEqual(resolves(w).length, 0);
  assert.strictEqual(readLines(w.log).length, 0, 'no engine run');
  assert.strictEqual(queue(w).find((e) => e.event === 'delivery').syncResolvedBy, undefined);
});

test('b) Mergiraf resolves it: merge done, event with method mergiraf, nothing written to the repository', () => {
  const { w, dir } = world();
  useMergiraf(w);
  baseMoves(w, 'a.txt', 'theirs\n');
  const r = h.deliver(w, dir);
  assert.strictEqual(r.status, 0, r.stderr);
  assert.strictEqual(onMain(w, 'a.txt'), 'merged by mergiraf');
  const [ev, ...rest] = resolves(w);
  assert.strictEqual(rest.length, 0);
  assert.deepStrictEqual([ev.method, ev.files, ev.ok], ['mergiraf', 1, true]);
  assert.strictEqual(typeof ev.ms, 'number');
  assert.strictEqual(queue(w).find((e) => e.event === 'delivery').syncResolvedBy, 'mergiraf');
  assert.strictEqual(engineRuns(w, 'resolve').length, 0, 'the engine was not needed');
  assert.strictEqual(h.runs(w), 1, 'the suite ran on the merged head');
  // the driver ran for that one command, from an attributes file in the system temp folder that is gone now
  const call = readLines(w.mgLog)[0];
  assert.deepStrictEqual(call.args.slice(0, 2), ['merge', '--git']);
  const m = /'core\.attributesFile'='([^']+)'/.exec(call.params);
  assert.ok(m, 'the attributes file was given to git with -c: ' + call.params);
  assert.ok(!path.resolve(m[1]).startsWith(path.resolve(w.repo)) && !path.resolve(m[1]).startsWith(path.resolve(w.wtRoot)), 'outside the repository and the worktree');
  assert.ok(!fs.existsSync(m[1]), 'temporary attributes file removed');
  assert.ok(!/mergiraf/i.test(fs.readFileSync(path.join(w.repo, '.git', 'config'), 'utf8')), 'repository config untouched');
});

test('b2) Mergiraf fails, the engine takes over from git\'s own conflict', () => {
  const { w, dir } = world();
  useMergiraf(w);
  w.env.FAKE_MG_FAIL = '1';
  baseMoves(w, 'a.txt', 'theirs\n');
  const r = h.deliver(w, dir);
  assert.strictEqual(r.status, 0, r.stderr);
  assert.deepStrictEqual(resolves(w).map((e) => [e.method, e.ok]), [['mergiraf', false], ['engine', true]]);
  assert.strictEqual(onMain(w, 'a.txt'), 'mine\ntheirs');
  assert.strictEqual(queue(w).find((e) => e.event === 'delivery').syncResolvedBy, 'engine');
});

test('c) no Mergiraf: the engine resolves it, the suite and the review run again on the merge commit', () => {
  const { w, dir } = world(null, { 'secure/key.js': 'mine\n' });
  // a review that approved the head BEFORE the merge: it must not carry over to the resolved merge
  const before = h.git(dir, ['rev-parse', 'HEAD']);
  fs.mkdirSync(path.join(dir, 'reviews'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'reviews', 'REVIEW-PR1.md'), 'VERDICT: APPROVE\nREVIEWED-HEAD: ' + before + '\n\nfine\n');
  h.git(dir, ['add', 'reviews/REVIEW-PR1.md']);
  h.git(dir, ['commit', '-m', 'review record']);
  baseMoves(w, 'secure/key.js', 'theirs\n');
  const r = h.deliver(w, dir);
  assert.strictEqual(r.status, 0, r.stderr);
  assert.strictEqual(onMain(w, 'secure/key.js'), 'mine\ntheirs');
  assert.ok(!/^(<<<<<<< |=======$|>>>>>>> )/m.test(onMain(w, 'secure/key.js')), 'no markers');
  const merges = h.git(w.origin, ['rev-list', '--merges', 'main']).split('\n').filter(Boolean);
  assert.strictEqual(merges.length, 1, 'one merge commit, the resolution');
  assert.strictEqual(engineRuns(w, 'resolve').length, 1);
  assert.deepStrictEqual(engineRuns(w, 'resolve')[0].files, ['secure/key.js']);
  assert.strictEqual(engineRuns(w, 'review').length, 1, 'the review ran again after the resolution');
  assert.strictEqual(h.runs(w), 1, 'the suite ran on the resolved head');
  const events = queue(w).map((e) => e.event);
  const at = (name) => events.indexOf(name);
  assert.ok(at('sync-resolve') >= 0 && at('sync-resolve') < at('ran') && at('ran') < at('review'), 'resolve, then suite, then review: ' + events);
  const rec = onMain(w, 'reviews/REVIEW-PR1.md').split('\n')[1].replace('REVIEWED-HEAD: ', '');
  assert.notStrictEqual(rec, before, 'the report is for the resolved head, not the old one');
  h.git(w.origin, ['merge-base', '--is-ancestor', merges[0], rec]);
  const [ev] = resolves(w);
  assert.deepStrictEqual([ev.method, ev.files, ev.ok], ['engine', 1, true]);
  assert.strictEqual(queue(w).find((e) => e.event === 'delivery').syncResolvedBy, 'engine');
});

test('d) the engine leaves a conflict marker: merge aborted, exit 5, no merge in progress', () => {
  const { w, dir } = world();
  w.env.FAKE_RESOLVE = 'markers';
  baseMoves(w, 'a.txt', 'theirs\n');
  const before = h.git(dir, ['rev-parse', 'HEAD']);
  const r = h.deliver(w, dir);
  assert.strictEqual(r.status, 5, r.stderr);
  assert.match(r.stderr, /conflict markers left in a\.txt/);
  noMergeInProgress(dir);
  cleanTree(dir);
  assert.strictEqual(h.git(dir, ['rev-parse', 'HEAD']), before);
  assert.deepStrictEqual(resolves(w).map((e) => [e.method, e.ok]), [['engine', false]]);
  assert.strictEqual(h.ghState(w).prs.length, 0, 'nothing was published');
});

test('d2) a marker-looking line that all three versions already had is not a leftover (heading underline)', () => {
  assert.strictEqual(syncResolve.markerCount('Title\n=======\ntext\n'), 1);
  const { w, dir } = world(null, { 'a.txt': 'Title\n=======\nmine\n' });
  baseMoves(w, 'a.txt', 'Title\n=======\ntheirs\n');
  w.env.FAKE_RESOLVE = 'underline';
  const r = h.deliver(w, dir);
  assert.strictEqual(r.status, 0, r.stderr);
  assert.match(onMain(w, 'a.txt'), /^Title\n=======\nmine\ntheirs/);
});

test('d3) the engine commits by itself, or edits (even stages) another file: undone, exit 5', () => {
  for (const mode of ['commit', 'other', 'staged', 'nothing']) {
    const { w, dir } = world();
    w.env.FAKE_RESOLVE = mode;
    baseMoves(w, 'a.txt', 'theirs\n');
    const before = h.git(dir, ['rev-parse', 'HEAD']);
    const r = h.deliver(w, dir);
    assert.strictEqual(r.status, 5, mode + ': ' + r.stderr);
    if (mode === 'staged') assert.match(r.stderr, /staged files outside the conflict/);
    assert.strictEqual(h.git(dir, ['rev-parse', 'HEAD']), before, mode + ': head back where it was');
    noMergeInProgress(dir);
    cleanTree(dir);
  }
});

test('e) both switches off: the old stop, the engine is never asked', () => {
  const { w, dir } = world({ sync: { mergiraf: false, engineResolve: false } });
  useMergiraf(w);
  baseMoves(w, 'a.txt', 'theirs\n');
  const r = h.deliver(w, dir);
  assert.strictEqual(r.status, 5, r.stderr);
  assert.match(r.stderr, /conflict with main: resolve it in the worktree and run again/);
  assert.strictEqual(readLines(w.log).length, 0, 'no engine run');
  assert.strictEqual(readLines(w.mgLog).length, 0, 'no Mergiraf run');
  assert.strictEqual(resolves(w).length, 0);
  noMergeInProgress(dir);
  cleanTree(dir);
});

test('e2) only the engine switched off: Mergiraf still tries, and a failure stops with exit 5', () => {
  const { w, dir } = world({ sync: { mergiraf: true, engineResolve: false } });
  useMergiraf(w);
  w.env.FAKE_MG_FAIL = '1';
  baseMoves(w, 'a.txt', 'theirs\n');
  const r = h.deliver(w, dir);
  assert.strictEqual(r.status, 5, r.stderr);
  assert.strictEqual(readLines(w.mgLog).length, 1);
  assert.strictEqual(readLines(w.log).length, 0, 'no engine run');
  noMergeInProgress(dir);
  cleanTree(dir);
});

test('e3) only Mergiraf switched off: the engine resolves', () => {
  const { w, dir } = world({ sync: { mergiraf: false, engineResolve: true } });
  useMergiraf(w);
  baseMoves(w, 'a.txt', 'theirs\n');
  const r = h.deliver(w, dir);
  assert.strictEqual(r.status, 0, r.stderr);
  assert.strictEqual(readLines(w.mgLog).length, 0, 'Mergiraf not run');
  assert.deepStrictEqual(resolves(w).map((e) => e.method), ['engine']);
});

test('f) the repository\'s hook refuses the merge commit: merge aborted, exit 5', () => {
  const { w, dir } = world();
  const hook = '#!/bin/sh\necho "BLOCKED: the project does not allow this merge" >&2\nexit 1\n';
  for (const name of ['pre-commit', 'pre-merge-commit']) {
    fs.writeFileSync(path.join(w.repo, '.git', 'hooks', name), hook);
    fs.chmodSync(path.join(w.repo, '.git', 'hooks', name), 0o755);
  }
  baseMoves(w, 'a.txt', 'theirs\n');
  const before = h.git(dir, ['rev-parse', 'HEAD']);
  const r = h.deliver(w, dir);
  assert.strictEqual(r.status, 5, r.stderr);
  assert.match(r.stderr, /merge commit was refused[\s\S]*BLOCKED/);
  assert.strictEqual(h.git(dir, ['rev-parse', 'HEAD']), before);
  noMergeInProgress(dir);
  cleanTree(dir);
});

// The suite pushes a conflicting change to the base the first `limit` times it runs: the base moves into a conflict
// after the first sync, while the delivery waits for the merge lock.
function moverSuite(w, limit) {
  // hoisted: world() calls it before newTask, so the task's worktree already carries the test command
  const mover = path.join(w.tmp, 'mover.cjs');
  const counter = path.join(w.tmp, 'mover-count');
  fs.writeFileSync(mover, `'use strict';
const fs = require('fs'); const path = require('path'); const cp = require('child_process');
const counter = ${JSON.stringify(counter)}; const origin = ${JSON.stringify(w.origin)};
const n = fs.existsSync(counter) ? Number(fs.readFileSync(counter, 'utf8')) : 0;
if (n < ${limit}) {
  fs.writeFileSync(counter, String(n + 1));
  const other = path.join(${JSON.stringify(w.tmp)}, 'late-' + n);
  const git = (cwd, ...a) => cp.execFileSync('git', a, { cwd, encoding: 'utf8' });
  git(${JSON.stringify(w.tmp)}, 'clone', origin, other);
  fs.writeFileSync(path.join(other, 'a.txt'), 'late-' + n + '\\n');
  git(other, 'commit', '-am', 'late change ' + n);
  git(other, 'push', 'origin', 'HEAD:main');
}
`);
  const file = path.join(w.repo, '.parallel-pr.json');
  const patch = { testCommand: 'node "' + mover.replace(/\\/g, '/') + '"' };
  fs.writeFileSync(file, JSON.stringify(Object.assign(JSON.parse(fs.readFileSync(file, 'utf8')), patch), null, 2));
  h.git(w.repo, ['commit', '-am', 'test command moves the base']);
  h.git(w.repo, ['push', 'origin', 'main']);
}

test('g) a conflict met under the merge lock: the lock is let go before the engine, and the delivery restarts once', () => {
  const { w, dir } = world(null, null, 1);
  const r = h.deliver(w, dir);
  assert.strictEqual(r.status, 0, r.stderr);
  const runs = engineRuns(w, 'resolve');
  assert.strictEqual(runs.length, 1, 'one resolution');
  assert.strictEqual(runs[0].lockHeld, false, 'the merge lock was not held while the engine worked');
  assert.strictEqual((r.stderr.match(/delivering again from the top/g) || []).length, 1, 'restarted once');
  assert.strictEqual(queue(w).find((e) => e.event === 'delivery').syncRestarts, 1);
  assert.strictEqual(onMain(w, 'a.txt'), 'mine\ntheirs');
  assert.strictEqual(h.runs(w), 2, 'the suite ran again after the resolution');
});

test('g2) a base that keeps moving into conflicts: one restart at most, then exit 5', () => {
  const { w, dir } = world(null, null, 5);
  const r = h.deliver(w, dir);
  assert.strictEqual(r.status, 5, r.stderr);
  assert.match(r.stderr, /while waiting for the merge lock/);
  assert.strictEqual((r.stderr.match(/delivering again from the top/g) || []).length, 1, 'restarted once, not again');
  assert.ok(engineRuns(w, 'resolve').every((e) => e.lockHeld === false), 'never under the lock');
  assert.strictEqual(h.runs(w), 2, 'two suite runs: the first pass and the one after the restart');
  noMergeInProgress(dir);
  cleanTree(dir);
  assert.ok(!fs.readdirSync(w.home).some((f) => /^merge-.*\.lock$/.test(f)), 'merge lock released');
});

test('pure pieces: markers, the Mergiraf command line, the prompt, the switches', () => {
  assert.strictEqual(syncResolve.markerCount('a\n<<<<<<< HEAD\nb\n=======\nc\n>>>>>>> origin/main\n'), 3);
  assert.strictEqual(syncResolve.markerCount('a ======= b\n<<<<<<<x\n'), 0);
  const args = syncResolve.mergirafGitArgs('mergiraf', '/tmp/x/attributes');
  assert.deepStrictEqual(args, ['-c', 'merge.mergiraf.name=mergiraf',
    '-c', 'merge.mergiraf.driver=mergiraf merge --git %O %A %B -s %S -x %X -y %Y -p %P -l %L',
    '-c', 'core.attributesFile=/tmp/x/attributes']);
  const p = syncResolve.enginePrompt({ base: 'main', branch: 'pr/x', files: ['a.txt', 'b/c.js'] });
  assert.match(p, /origin\/main is being merged into the branch pr\/x/);
  assert.match(p, /- a\.txt\n- b\/c\.js\n/);
  assert.match(p, /Do not run git commit, git merge, git rebase, git reset, git checkout or git push/);
  assert.strictEqual(syncResolve.autoResolveEnabled({}), true);
  assert.strictEqual(syncResolve.autoResolveEnabled({ sync: { mergiraf: false, engineResolve: false } }), false);
  assert.strictEqual(syncResolve.autoResolveEnabled({ sync: { mergiraf: false, engineResolve: true } }), true);
});

test('config: sync defaults to on and must be booleans', () => {
  assert.deepStrictEqual(DEFAULTS.sync, { mergiraf: true, engineResolve: true });
  const valid = mergeDeep(DEFAULTS, { repo: 'acme/widgets' });
  assert.deepStrictEqual(validateConfig(valid), []);
  assert.deepStrictEqual(validateConfig(mergeDeep(valid, { sync: { mergiraf: false } })), []);
  assert.ok(validateConfig(mergeDeep(valid, { sync: { mergiraf: 'no' } })).length);
  assert.ok(validateConfig(mergeDeep(valid, { sync: { engineResolve: 1 } })).length);
  assert.ok(validateConfig(Object.assign({}, valid, { sync: null })).length);
});

test('review gate: a conflict resolved in a PR file is never excused, even when the PR\'s net change looks the same', () => {
  const { reviewGate } = require('../deliver.cjs');
  const { w, dir } = world(null, { 'a.txt': 'x\n', 'secure/key.js': 'mine\n' });
  const before = h.git(dir, ['rev-parse', 'HEAD']);
  fs.mkdirSync(path.join(dir, 'reviews'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'reviews', 'REVIEW-PR7.md'), 'VERDICT: APPROVE\nREVIEWED-HEAD: ' + before + '\n\nfine\n');
  h.git(dir, ['add', 'reviews/REVIEW-PR7.md']);
  h.git(dir, ['commit', '-m', 'review record']);
  baseMoves(w, 'secure/key.js', 'theirs\n');
  baseMoves(w, 'unrelated.txt', 'u\n', 'y');
  h.git(dir, ['fetch', 'origin']);
  assert.throws(() => h.git(dir, ['merge', '--no-edit', 'origin/main']), /CONFLICT|merge/);
  // resolved so that the PR's own change in the file is still the single added line "mine"
  fs.writeFileSync(path.join(dir, 'secure', 'key.js'), 'mine\ntheirs\n');
  h.git(dir, ['add', 'secure/key.js']);
  h.git(dir, ['commit', '--no-edit']);
  const g = reviewGate(dir, { baseBranch: 'main' }, 7);
  assert.strictEqual(g.ok, false, 'a resolved conflict needs a new review');
  assert.match(g.reason, /secure\/key\.js/);
});

test('a conflicted submodule pointer stops at once: no Mergiraf, no engine, merge aborted', () => {
  const os = require('os');
  const cp = require('child_process');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sync-gitlink-'));
  const saved = { home: process.env.PARALLEL_PR_HOME, claude: process.env.PARALLEL_PR_BIN_CLAUDE, mg: process.env.PARALLEL_PR_BIN_MERGIRAF, log: process.env.FAKE_LOG, mgLog: process.env.FAKE_MG_LOG };
  try {
    const g = (d, a) => cp.execFileSync('git', a, { cwd: d, encoding: 'utf8', env: h.testEnv({}) }).trim();
    const origin = path.join(tmp, 'origin.git');
    g(tmp, ['init', '-q', '--bare', '-b', 'main', origin]);
    const dir = path.join(tmp, 'work');
    g(tmp, ['clone', '-q', origin, dir]);
    const pin = (d, sha, msg) => { g(d, ['update-index', '--add', '--cacheinfo', '160000,' + sha + ',lib']); g(d, ['commit', '-qm', msg]); };
    pin(dir, '1'.repeat(40), 'base');
    g(dir, ['push', '-q', 'origin', 'HEAD:main']);
    g(dir, ['checkout', '-qb', 'feat']);
    pin(dir, '2'.repeat(40), 'mine');
    const other = path.join(tmp, 'other');
    g(tmp, ['clone', '-q', origin, other]);
    pin(other, '3'.repeat(40), 'theirs');
    g(other, ['push', '-q', 'origin', 'HEAD:main']);
    g(dir, ['fetch', '-q', 'origin', 'main']);
    const pre = g(dir, ['rev-parse', 'HEAD']);
    assert.notStrictEqual(cp.spawnSync('git', ['merge', '--no-edit', 'origin/main'], { cwd: dir, env: h.testEnv({}) }).status, 0, 'the pointers conflict');
    process.env.PARALLEL_PR_HOME = path.join(tmp, 'home');
    fs.mkdirSync(process.env.PARALLEL_PR_HOME);
    const engine = path.join(tmp, 'engine.cjs');
    fs.writeFileSync(engine, ENGINE);
    process.env.PARALLEL_PR_BIN_CLAUDE = engine;
    process.env.FAKE_LOG = path.join(tmp, 'engine-log.jsonl');
    const mg = path.join(tmp, 'mergiraf.cjs');
    fs.writeFileSync(mg, MERGIRAF);
    process.env.PARALLEL_PR_BIN_MERGIRAF = mg;
    process.env.FAKE_MG_LOG = path.join(tmp, 'mg-log.jsonl');
    const cfg = mergeDeep(DEFAULTS, { repo: 't', review: { engines: ['claude'] } });
    const r = syncResolve.resolveConflict({ dir, base: 'main', cfg, record: {}, files: syncResolve.unmergedFiles(dir), maxWaitMs: 1000 });
    assert.strictEqual(r.ok, false);
    assert.match(r.reason, /submodule pointer is in conflict \(lib\)/);
    assert.strictEqual(fs.existsSync(process.env.FAKE_LOG), false, 'the engine was never asked');
    assert.strictEqual(fs.existsSync(process.env.FAKE_MG_LOG), false, 'Mergiraf was never run');
    assert.strictEqual(g(dir, ['rev-parse', 'HEAD']), pre);
    assert.strictEqual(syncResolve.mergeInProgress(dir), false);
  } finally {
    for (const [k, v] of Object.entries({ PARALLEL_PR_HOME: saved.home, PARALLEL_PR_BIN_CLAUDE: saved.claude, PARALLEL_PR_BIN_MERGIRAF: saved.mg, FAKE_LOG: saved.log, FAKE_MG_LOG: saved.mgLog })) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('an engine that edited the conflict and then failed stops the rotation: the next engine never writes over it', () => {
  const { w, dir } = world({ review: { requiredFor: 'critical', criticalPaths: ['secure/**'], engines: ['claude', 'gemini'], maxParallel: 2 } });
  w.env.PARALLEL_PR_BIN_GEMINI = w.env.PARALLEL_PR_BIN_CLAUDE;
  w.env.FAKE_RESOLVE = 'editfail';
  baseMoves(w, 'a.txt', 'theirs\n');
  const before = h.git(dir, ['rev-parse', 'HEAD']);
  const r = h.deliver(w, dir);
  assert.strictEqual(r.status, 5, r.stderr);
  assert.strictEqual(engineRuns(w, 'resolve').length, 1, 'one engine ran, the second was not handed the half-edited files');
  assert.strictEqual(h.git(dir, ['rev-parse', 'HEAD']), before);
  noMergeInProgress(dir);
  cleanTree(dir);
});
