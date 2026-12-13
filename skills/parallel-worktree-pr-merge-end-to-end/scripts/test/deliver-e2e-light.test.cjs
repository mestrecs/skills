'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const h = require('./_helpers.cjs');

const deliverNoBody = (w, dir, extra) => h.node(w, 'deliver.cjs', ['--dir', dir, '--max-wait', '1'].concat(extra || []));
const lastDelivery = (w) => fs.readFileSync(path.join(w.home, 'queue.jsonl'), 'utf8').trim().split('\n').map(JSON.parse)
  .filter((e) => e.event === 'delivery').at(-1);

// ---------- PR text written by the program ----------

test('e2e: without --body the delivery writes the PR text from the diff, with the engine lines', () => {
  const w = h.makeWorld();
  w.env.FAKE_ENGINE_WHY = 'Visitors could not export their data.';
  const dir = h.newTask(w, 'auto-body', { 'src/export.js': 'function buildExport() { return 1; }\n', 'src/export.test.js': 'ok\n' });
  const r = deliverNoBody(w, dir);
  assert.strictEqual(r.status, 0, r.stderr);
  const pr = h.ghState(w).prs[0];
  assert.match(pr.body, /\*\*Why:\*\* Visitors could not export their data\./);
  assert.match(pr.body, /\*\*Files \(2\):\*\*/);
  assert.match(pr.body, /\*\*Functions touched:\*\* `buildExport`/);
  assert.match(pr.body, /\*\*Tests touched:\*\* `src\/export\.test\.js`/);
  assert.match(pr.body, /\*\*Review:\*\* not required/);
  assert.strictEqual(lastDelivery(w).bodyEngine, 'claude');
});

test('e2e: when no engine answers the PR text still goes out, and delivery does not wait', () => {
  const w = h.makeWorld();
  w.env.PARALLEL_PR_BIN_CLAUDE = w.missing;
  const dir = h.newTask(w, 'no-engine');
  const r = deliverNoBody(w, dir);
  assert.strictEqual(r.status, 0, r.stderr);
  assert.match(h.ghState(w).prs[0].body, /\*\*Why:\*\* \(not written/);
  assert.strictEqual(lastDelivery(w).bodyEngine, null);
});

test('e2e: a body written by the author is kept as it is', () => {
  const w = h.makeWorld();
  const dir = h.newTask(w, 'own-body');
  const r = h.deliver(w, dir);
  assert.strictEqual(r.status, 0, r.stderr);
  assert.strictEqual(h.ghState(w).prs[0].body, 'What and why.\n');
});

test('e2e: the PR text names the review paths and the review runs only for them', () => {
  const w = h.makeWorld();
  const dir = h.newTask(w, 'risky', { 'secure/pay.js': 'function pay() {}\n' });
  const r = deliverNoBody(w, dir);
  assert.strictEqual(r.status, 0, r.stderr);
  assert.match(h.ghState(w).prs[0].body, /\*\*Review:\*\* required, touches review paths: `secure\/pay\.js`/);
  assert.ok(h.originFiles(w).includes('reviews/REVIEW-PR1.md'), 'a review was written');
  const w2 = h.makeWorld();
  const dir2 = h.newTask(w2, 'plain', { 'src/plain.js': 'function plain() {}\n' });
  assert.strictEqual(deliverNoBody(w2, dir2).status, 0);
  assert.ok(!h.originFiles(w2).includes('reviews/REVIEW-PR1.md'), 'no review for a change outside the review paths');
});

// ---------- focused tests ----------

const FOCUS = { focusedTests: { command: 'node check.cjs {tests}' } };
const withFocus = (extra) => h.makeWorld(Object.assign({}, FOCUS, extra || {}));

// The suite goes red when src/calc.js says BREAK (the seed check only knew the FAIL marker).
function breakableSuite(w, focusedCommand) {
  const line = "process.exit(fs.existsSync('FAIL') || (fs.existsSync(f) && fs.readFileSync(f, 'utf8').includes('BREAK')) ? 1 : 0);";
  fs.writeFileSync(path.join(w.repo, 'check.cjs'), "const fs = require('fs'); const f = 'src/calc.js';\n" + line + '\n');
  if (focusedCommand) {
    const cfgFile = path.join(w.repo, '.parallel-pr.json');
    const cfg = JSON.parse(fs.readFileSync(cfgFile, 'utf8'));
    cfg.focusedTests = { command: focusedCommand };
    fs.writeFileSync(cfgFile, JSON.stringify(cfg, null, 2));
  }
  h.git(w.repo, ['commit', '-am', 'breakable suite']);
  h.git(w.repo, ['push', 'origin', 'main']);
}

test('e2e: a change with a linked test runs the focused tests first and the whole suite once before the merge', () => {
  const w = withFocus();
  const dir = h.newTask(w, 'focused', { 'src/calc.js': 'module.exports = 1;\n', 'src/calc.test.js': 'ok\n' });
  const r = h.deliver(w, dir);
  assert.strictEqual(r.status, 0, r.stderr);
  assert.match(r.stderr, /focused tests for 2 changed file\(s\)/);
  assert.strictEqual(h.runs(w), 2, 'one focused run and one whole-suite run');
  const rec = lastDelivery(w);
  assert.strictEqual(rec.focused, true);
  assert.ok(Number.isInteger(rec.stagesMs.focusedTests) && Number.isInteger(rec.stagesMs.tests));
  assert.ok(h.originFiles(w).includes('src/calc.js'));
});

test('e2e: a changed file with no linked test runs the whole suite only', () => {
  const w = withFocus();
  const dir = h.newTask(w, 'no-test', { 'src/lonely.js': 'module.exports = 1;\n' });
  const r = h.deliver(w, dir);
  assert.strictEqual(r.status, 0, r.stderr);
  assert.match(r.stderr, /whole suite: no test is linked to src\/lonely\.js/);
  assert.strictEqual(h.runs(w), 1);
  assert.strictEqual(lastDelivery(w).focused, false);
});

test('e2e: a manifest change always runs the whole suite', () => {
  const w = withFocus();
  const dir = h.newTask(w, 'manifest', { 'src/calc.js': 'x\n', 'src/calc.test.js': 'ok\n', 'tsconfig.json': '{}\n' });
  const r = h.deliver(w, dir);
  assert.strictEqual(r.status, 0, r.stderr);
  assert.match(r.stderr, /tsconfig\.json changes how the suite runs/);
  assert.strictEqual(h.runs(w), 1);
});

test('e2e: red focused tests stop the delivery before the whole suite and before any push', () => {
  const w = withFocus();
  breakableSuite(w);
  const dir = h.newTask(w, 'focused-red', { 'src/calc.js': 'BREAK\n', 'src/calc.test.js': 'ok\n' });
  const r = h.deliver(w, dir);
  assert.strictEqual(r.status, 6, r.stderr);
  assert.match(r.stderr, /focused tests are red/);
  assert.strictEqual(h.runs(w), 1);
  assert.ok(!h.originFiles(w).includes('src/calc.js'));
});

test('e2e: the whole suite after the focused run is what the gate trusts: red there stops the merge', () => {
  const w = withFocus();
  // The focused command always passes; only the whole suite sees the break.
  breakableSuite(w, 'node -e "process.exit(0)" {tests}');
  const dir = h.newTask(w, 'whole-red', { 'src/calc.js': 'BREAK\n', 'src/calc.test.js': 'ok\n' });
  const r = h.deliver(w, dir);
  assert.strictEqual(r.status, 6, r.stderr);
  assert.match(r.stderr, /tests are red on the final head/);
  assert.ok(!h.originFiles(w).includes('src/calc.js'), 'nothing merged');
  assert.strictEqual(h.runs(w), 2);
});

// ---------- defect log ----------

test('e2e: a fix gets its defect-log entry, awaiting proof, and --proof makes it FIXED', () => {
  const w = h.makeWorld({ defectLogAuto: true });
  const dir = h.newTask(w, 'bug', { 'src/charge.js': 'x\n' });
  const r = h.node(w, 'deliver.cjs', ['--dir', dir, '--title', 'fix: stop the double charge', '--max-wait', '1']);
  assert.strictEqual(r.status, 0, r.stderr);
  assert.match(r.stderr, /defect log DEF-1 written, AWAITING-PROOF/);
  const log = h.git(w.origin, ['show', 'main:docs/DEFECTS.md']);
  assert.match(log, /## DEF-1: fix: stop the double charge/);
  assert.match(log, /\*\*Status:\*\* AWAITING-PROOF/);
  assert.match(log, /\*\*Files:\*\* `src\/charge\.js`/);

  const w2 = h.makeWorld({ defectLogAuto: true });
  const dir2 = h.newTask(w2, 'bug2', { 'src/charge.js': 'x\n' });
  const r2 = h.node(w2, 'deliver.cjs', ['--dir', dir2, '--title', 'fix: stop the double charge', '--proof', 'ran the job twice in staging, one charge', '--max-wait', '1']);
  assert.strictEqual(r2.status, 0, r2.stderr);
  const log2 = h.git(w2.origin, ['show', 'main:docs/DEFECTS.md']);
  assert.match(log2, /\*\*Status:\*\* FIXED/);
  assert.match(log2, /\*\*Proof:\*\* ran the job twice in staging, one charge/);
});

test('e2e: the defect log stays off by default and ignores changes that are not fixes', () => {
  const w = h.makeWorld();
  const dir = h.newTask(w, 'off', { 'src/a.js': 'x\n' });
  assert.strictEqual(h.node(w, 'deliver.cjs', ['--dir', dir, '--title', 'fix: something', '--max-wait', '1']).status, 0);
  assert.ok(!h.originFiles(w).includes('docs/DEFECTS.md'));
  const w2 = h.makeWorld({ defectLogAuto: true });
  const dir2 = h.newTask(w2, 'feat', { 'src/a.js': 'x\n' });
  assert.strictEqual(h.node(w2, 'deliver.cjs', ['--dir', dir2, '--title', 'feat: something', '--max-wait', '1']).status, 0);
  assert.ok(!h.originFiles(w2).includes('docs/DEFECTS.md'));
});

test('e2e: promote turns an entry into FIXED only with a proof', () => {
  const w = h.makeWorld({ defectLogAuto: true });
  const dir = h.newTask(w, 'bug3', { 'src/charge.js': 'x\n' });
  assert.strictEqual(h.node(w, 'deliver.cjs', ['--dir', dir, '--title', 'fix: x', '--max-wait', '1']).status, 0);
  h.git(w.repo, ['pull', 'origin', 'main']);
  const none = h.node(w, 'defect-log.cjs', ['promote', 'DEF-1']);
  assert.strictEqual(none.status, 2);
  const ok = h.node(w, 'defect-log.cjs', ['promote', 'DEF-1', '--proof', 'checked where it runs']);
  assert.strictEqual(ok.status, 0, ok.stderr);
  assert.match(fs.readFileSync(path.join(w.repo, 'docs', 'DEFECTS.md'), 'utf8'), /\*\*Status:\*\* FIXED/);
});

// ---------- submodule pointer ----------

const OLD = 'a'.repeat(40);
const NEW = 'b'.repeat(40);

// A gh that answers for the submodule's repository and hands everything else to the shared fake.
function pointerWorld(prState) {
  const w = h.makeWorld({ submodules: [{ path: 'api', repo: 'acme/api' }] });
  h.git(w.repo, ['update-index', '--add', '--cacheinfo', '160000,' + OLD + ',api']);
  h.git(w.repo, ['commit', '-m', 'add the api pointer']);
  h.git(w.repo, ['push', 'origin', 'main']);
  const wrapper = path.join(w.tmp, 'gh-with-api.cjs');
  const shared = path.join(w.tmp, 'fake-gh.cjs');
  fs.writeFileSync(wrapper, [
    "'use strict';",
    "const cp = require('child_process');",
    "const a = process.argv.slice(2);",
    "if (a[0] === 'pr' && a[1] === 'view' && a.includes('acme/api')) { console.log(JSON.stringify({ state: '" + prState + "', mergeCommit: { oid: '" + NEW + "' } })); process.exit(0); }",
    "if (a[0] === 'api' && /^repos\\/acme\\/api\\/compare\\//.test(a[1])) { console.log(JSON.stringify({ status: 'ahead' })); process.exit(0); }",
    "const r = cp.spawnSync(process.execPath, [" + JSON.stringify(shared) + '].concat(a), { stdio: \'inherit\' });',
    "process.exit(r.status === null ? 1 : r.status);",
  ].join(String.fromCharCode(10)));
  w.env.PARALLEL_PR_GH = wrapper;
  return w;
}

test('e2e: a cited merged pull request of a submodule moves the pointer before the tests', () => {
  const w = pointerWorld('MERGED');
  const dir = h.newTask(w, 'pointer', { 'src/uses-api.js': 'x\n' });
  const r = h.node(w, 'deliver.cjs', ['--dir', dir, '--title', 'feat: use the new api call (acme/api#7)', '--max-wait', '1']);
  assert.strictEqual(r.status, 0, r.stderr);
  assert.match(r.stderr, /pointer api for acme\/api#7/);
  assert.match(h.git(w.origin, ['ls-tree', 'main', 'api']), new RegExp('^160000 commit ' + NEW));
  assert.deepStrictEqual(lastDelivery(w).pointers, ['api']);
  assert.match(h.git(w.origin, ['log', '--format=%s', 'main']), /chore\(api\): point to acme\/api#7/);
});

test('e2e: a pull request that is not merged yet leaves the pointer alone, and delivery goes on', () => {
  const w = pointerWorld('OPEN');
  const dir = h.newTask(w, 'pointer-open', { 'src/uses-api.js': 'x\n' });
  const r = h.node(w, 'deliver.cjs', ['--dir', dir, '--title', 'feat: use it (acme/api#7)', '--max-wait', '1']);
  assert.strictEqual(r.status, 0, r.stderr);
  assert.match(r.stderr, /not merged yet/);
  assert.match(h.git(w.origin, ['ls-tree', 'main', 'api']), new RegExp('^160000 commit ' + OLD));
});

test('e2e: nothing is cited, nothing moves', () => {
  const w = pointerWorld('MERGED');
  const dir = h.newTask(w, 'pointer-none', { 'src/plain.js': 'x\n' });
  const r = h.deliver(w, dir);
  assert.strictEqual(r.status, 0, r.stderr);
  assert.match(h.git(w.origin, ['ls-tree', 'main', 'api']), new RegExp('^160000 commit ' + OLD));
});

// followBase: the pointer goes to the head of the submodule's branch when that head contains the merge commit, so the
// parent never points to an older commit than its branch already has (a merge commit can be behind by the time it ships).
const TIP = 'c'.repeat(40);
function followBaseWorld(tipHasMerge) {
  const w = h.makeWorld({ submodules: [{ path: 'api', repo: 'acme/api', followBase: 'main' }] });
  h.git(w.repo, ['update-index', '--add', '--cacheinfo', '160000,' + OLD + ',api']);
  h.git(w.repo, ['commit', '-m', 'add the api pointer']);
  h.git(w.repo, ['push', 'origin', 'main']);
  const wrapper = path.join(w.tmp, 'gh-follow.cjs');
  const shared = path.join(w.tmp, 'fake-gh.cjs');
  fs.writeFileSync(wrapper, [
    "'use strict';",
    "const cp = require('child_process');",
    "const a = process.argv.slice(2);",
    "if (a[0] === 'pr' && a[1] === 'view' && a.includes('acme/api')) { console.log(JSON.stringify({ state: 'MERGED', mergeCommit: { oid: '" + NEW + "' } })); process.exit(0); }",
    "if (a[0] === 'api' && a[1] === 'repos/acme/api/commits/main') { console.log(JSON.stringify({ sha: '" + TIP + "' })); process.exit(0); }",
    "if (a[0] === 'api' && a[1] === 'repos/acme/api/compare/" + NEW + "..." + TIP + "') { console.log(JSON.stringify({ status: '" + (tipHasMerge ? 'ahead' : 'diverged') + "' })); process.exit(0); }",
    "if (a[0] === 'api' && /^repos\\/acme\\/api\\/compare\\//.test(a[1])) { console.log(JSON.stringify({ status: 'ahead' })); process.exit(0); }",
    "const r = cp.spawnSync(process.execPath, [" + JSON.stringify(shared) + '].concat(a), { stdio: \'inherit\' });',
    "process.exit(r.status === null ? 1 : r.status);",
  ].join(String.fromCharCode(10)));
  w.env.PARALLEL_PR_GH = wrapper;
  return w;
}

test('e2e: followBase moves the pointer to the head of the branch that contains the cited merge', () => {
  const w = followBaseWorld(true);
  const dir = h.newTask(w, 'pointer-follow', { 'src/uses-api.js': 'x\n' });
  const r = h.node(w, 'deliver.cjs', ['--dir', dir, '--title', 'feat: use the new api call (acme/api#7)', '--max-wait', '1']);
  assert.strictEqual(r.status, 0, r.stderr);
  assert.match(r.stderr, /pointer api for acme\/api#7: head of main/);
  assert.match(h.git(w.origin, ['ls-tree', 'main', 'api']), new RegExp('^160000 commit ' + TIP));
  assert.match(h.git(w.origin, ['log', '--format=%s', 'main']), /chore\(api\): point to acme\/api#7 \(cccccccc, head of main\)/);
});

test('e2e: followBase keeps the merge commit when the branch head does not contain it', () => {
  const w = followBaseWorld(false);
  const dir = h.newTask(w, 'pointer-follow-no', { 'src/uses-api.js': 'x\n' });
  const r = h.node(w, 'deliver.cjs', ['--dir', dir, '--title', 'feat: use it (acme/api#7)', '--max-wait', '1']);
  assert.strictEqual(r.status, 0, r.stderr);
  assert.match(h.git(w.origin, ['ls-tree', 'main', 'api']), new RegExp('^160000 commit ' + NEW));
});
