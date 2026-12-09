'use strict';
// Unit tests for the delivery without paperwork: PR text written by the program, focused tests,
// defect log and submodule pointer. The end-to-end ones are in deliver-e2e-light.test.cjs.
const test = require('node:test');
const assert = require('node:assert');
const body = require('../pr-body.cjs');
const focused = require('../focused-tests.cjs');
const defects = require('../defect-log.cjs');
const review = require('../review.cjs');

const REVIEW_CFG = { requiredFor: 'critical', criticalPaths: ['secure/**'] };

test('pr-body: renders the mechanical part and says what is not written', () => {
  const text = body.renderBody({
    title: 'Add the invoice export', commits: ['add export', 'fix header'], reviewCfg: REVIEW_CFG, reviewRequired: false,
    files: [{ path: 'src/export.js', added: 20, removed: 2 }, { path: 'src/export.test.js', added: 15, removed: 0 }],
    symbols: ['buildExport'], why: null, leftOut: null, cited: [],
  });
  assert.match(text, /^## Add the invoice export/);
  assert.match(text, /\*\*Why:\*\* \(not written/);
  assert.match(text, /\*\*Files \(2\):\*\* `src\/export.js` \(\+20\/-2\)/);
  assert.match(text, /\*\*Functions touched:\*\* `buildExport`/);
  assert.match(text, /\*\*Tests touched:\*\* `src\/export.test.js`/);
  assert.match(text, /\*\*Review:\*\* not required/);
  assert.match(text, /- add export\n- fix header/);
});

test('pr-body: names the review paths a change touches, and the pull requests it depends on', () => {
  const text = body.renderBody({
    title: 'Charge rules', commits: ['x'], reviewCfg: REVIEW_CFG, reviewRequired: true, why: 'Customers were charged twice.', leftOut: 'nothing noted',
    files: [{ path: 'secure/charge.js', added: 3, removed: 1 }, { path: 'docs/a.md', added: 1, removed: 0 }], symbols: [],
    cited: [{ sub: { repo: 'acme/api', path: 'api' }, number: 12 }],
  });
  assert.match(text, /\*\*Why:\*\* Customers were charged twice\./);
  assert.match(text, /\*\*Review:\*\* required, touches review paths: `secure\/charge.js`/);
  assert.doesNotMatch(text, /touches review paths:[^\n]*docs\/a\.md/);
  assert.match(text, /\*\*Depends on:\*\* `acme\/api#12`/);
});

test('pr-body: more than 15 files are summarised', () => {
  const files = Array.from({ length: 20 }, (_, i) => ({ path: 'f' + i + '.js', added: 1, removed: 0 }));
  const text = body.renderBody({ title: 't', commits: ['c'], reviewCfg: REVIEW_CFG, reviewRequired: false, files, symbols: [], cited: [] });
  assert.match(text, /\*\*Files \(20\):\*\*/);
  assert.match(text, /and 5 more/);
});

test('pr-body: citations match owner/name#n and folder#n for configured submodules only', () => {
  const subs = [{ path: 'api', repo: 'acme/api' }];
  const found = body.citations('Needs acme/api#12 and api#13, not other/api#14 or mapi#15.', subs);
  assert.deepStrictEqual(found.map((c) => c.number), [12, 13]);
  assert.deepStrictEqual(body.citations('nothing here', subs), []);
  assert.deepStrictEqual(body.citations('acme/api#1', []), []);
});

test('pr-body: judgment answer is parsed, the prompt hides secrets, and codex runs read-only', () => {
  assert.deepStrictEqual(body.parseJudgment('WHY: Retries charged twice.\nLEFT-OUT: Refund flow.'), { why: 'Retries charged twice.', leftOut: 'Refund flow.' });
  assert.deepStrictEqual(body.parseJudgment('**WHY:** short\nnothing else'), { why: 'short', leftOut: null });
  assert.deepStrictEqual(body.parseJudgment('I cannot help'), { why: null, leftOut: null });
  const prompt = body.judgmentPrompt({ title: 't', commits: ['c'], diff: '+key = "ghp_' + 'a'.repeat(30) + '"\n+Bearer abc.def.ghi' });
  assert.ok(!prompt.includes('ghp_'), 'token removed');
  assert.ok(!prompt.includes('Bearer abc'), 'bearer removed');
  assert.ok(body.shortEngineArgs('codex', {}).includes('read-only'));
  assert.deepStrictEqual(body.shortEngineArgs('claude', { model: 'sonnet' }), ['-p', '--model', 'sonnet']);
});

test('pr-body: engines are asked in order, a failing one passes to the next at once, nothing answering gives null', () => {
  const cfg = { review: { engines: ['codex', 'gemini', 'claude'] } };
  const calls = [];
  const run = (name) => {
    calls.push(name);
    if (name === 'codex') return { status: 1, stdout: '', stderr: 'quota' };
    if (name === 'gemini') return { status: 0, stdout: 'no useful lines', stderr: '' };
    return { status: 0, stdout: 'WHY: because\nLEFT-OUT: nothing noted', stderr: '' };
  };
  const got = body.askEngines(cfg, 'prompt', run);
  assert.deepStrictEqual(calls, ['codex', 'gemini', 'claude']);
  assert.strictEqual(got.engine, 'claude');
  assert.strictEqual(got.why, 'because');
  assert.strictEqual(body.askEngines(cfg, 'prompt', () => ({ status: 127, stdout: '', stderr: '' })), null);
  assert.strictEqual(body.askEngines(cfg, 'prompt', () => { throw new Error('boom'); }), null);
});

// ---------- focused tests ----------

const FOCUS = { focusedTests: { command: 'node --test {tests}' } };
const has = (...present) => (f) => present.includes(f);

test('focused: a changed source file runs only its linked tests', () => {
  const d = focused.decide(FOCUS, ['src/billing.js'], has('src/billing.js', 'src/billing.test.js'));
  assert.strictEqual(d.focused, true);
  assert.deepStrictEqual(d.tests, ['src/billing.test.js']);
  assert.strictEqual(focused.buildCommand(FOCUS, d), 'node --test "src/billing.test.js"');
});

test('focused: tests in a test folder are found by the patterns, and a changed test runs itself', () => {
  const d = focused.decide(FOCUS, ['lib/pay.js', 'tests/other.test.js'], has('lib/pay.js', 'tests/pay.test.js', 'tests/other.test.js'));
  assert.strictEqual(d.focused, true);
  assert.deepStrictEqual(d.tests.sort(), ['tests/other.test.js', 'tests/pay.test.js']);
});

test('focused: every doubt means the whole suite', () => {
  const none = focused.decide(FOCUS, ['src/lonely.js'], has('src/lonely.js'));
  assert.strictEqual(none.focused, false);
  assert.match(none.reason, /no test is linked to src\/lonely\.js/);
  for (const file of ['package.json', 'pnpm-lock.yaml', '.githooks/pre-push', '.github/workflows/ci.yml', '.claude/settings.json', 'vitest.config.ts', 'api/package.json']) {
    const d = focused.decide(FOCUS, ['src/billing.js', file], has('src/billing.js', 'src/billing.test.js', file));
    assert.strictEqual(d.focused, false, file);
    assert.match(d.reason, /changes how the suite runs/);
  }
  assert.match(focused.decide(FOCUS, ['src/gone.js'], has()).reason, /deleted or renamed/);
  assert.match(focused.decide(FOCUS, ['src/a b$c.js'], has('src/a b$c.js')).reason, /unsafe file name/);
  assert.match(focused.decide(FOCUS, ['README.md'], has('README.md')).reason, /only documents/);
  assert.match(focused.decide({}, ['a.js'], has('a.js')).reason, /no focusedTests\.command/);
  assert.match(focused.decide(FOCUS, [], has()).reason, /no changed files/);
});

test('focused: documents next to code do not need a test, and {files} hands the sources to the tool', () => {
  const d = focused.decide(FOCUS, ['src/billing.js', 'docs/guide.md'], has('src/billing.js', 'src/billing.test.js', 'docs/guide.md'));
  assert.strictEqual(d.focused, true);
  const related = { focusedTests: { command: 'vitest related --run {files}' } };
  const r = focused.decide(related, ['src/anything.js', 'README.md'], has('src/anything.js', 'README.md'));
  assert.strictEqual(r.focused, true);
  assert.strictEqual(focused.buildCommand(related, r), 'vitest related --run "src/anything.js"');
});

test('focused: patterns and the always-whole list are configurable', () => {
  const cfg = { focusedTests: { command: 'run {tests}', testPatterns: ['spec/{path}_spec.rb'], fullSuiteFor: ['db/**'] } };
  const d = focused.decide(cfg, ['app/models/user.rb'], has('app/models/user.rb', 'spec/models/user_spec.rb'));
  assert.strictEqual(d.focused, true);
  assert.deepStrictEqual(d.tests, ['spec/models/user_spec.rb']);
  assert.match(focused.decide(cfg, ['db/schema.rb'], has('db/schema.rb')).reason, /db\/schema\.rb changes how the suite runs/);
  assert.strictEqual(focused.decide(cfg, ['package.json'], has('package.json')).reason.includes('package.json changes'), false, 'the list replaces the default');
});

// ---------- defect log ----------

test('defect log: fix titles, ids and entries', () => {
  assert.strictEqual(defects.isFixTitle('fix: stop the double charge'), true);
  assert.strictEqual(defects.isFixTitle('Fix(billing)!: retry'), true);
  assert.strictEqual(defects.isFixTitle('feat: export'), false);
  assert.strictEqual(defects.isFixTitle('prefix: nothing'), false);
  assert.strictEqual(defects.nextId(''), 'DEF-1');
  const a = defects.addEntry('', { title: 'fix: double charge', branch: 'pr/double', files: ['a.js', 'b.js'], proof: '' });
  assert.strictEqual(a.id, 'DEF-1');
  assert.match(a.text, /\*\*Status:\*\* AWAITING-PROOF/);
  assert.match(a.text, /\*\*Proof:\*\* pending/);
  const b = defects.addEntry(a.text, { title: 'fix: other', branch: 'pr/other', files: ['c.js'], proof: 'ran the job twice, one charge' });
  assert.strictEqual(b.id, 'DEF-2');
  assert.match(b.text, /## DEF-2: fix: other[\s\S]*\*\*Status:\*\* FIXED[\s\S]*\*\*Proof:\*\* ran the job twice, one charge/);
  assert.strictEqual(defects.findByBranch(b.text, 'pr/double'), 'DEF-1');
  assert.strictEqual(defects.findByBranch(b.text, 'pr/other'), 'DEF-2');
  assert.strictEqual(defects.findByBranch(b.text, 'pr/none'), null);
});

test('defect log: promote needs a proof and touches only its own entry', () => {
  let t = defects.addEntry('', { title: 'fix: one', branch: 'pr/one', files: ['a'], proof: '' }).text;
  t = defects.addEntry(t, { title: 'fix: two', branch: 'pr/two', files: ['b'], proof: '' }).text;
  assert.throws(() => defects.promote(t, 'DEF-1', '  '), /proof is required/);
  assert.throws(() => defects.promote(t, 'DEF-9', 'x'), /not in the defect log/);
  const p = defects.promote(t, 'DEF-1', 'checked in staging');
  const first = p.slice(p.indexOf('## DEF-1'), p.indexOf('## DEF-2'));
  const second = p.slice(p.indexOf('## DEF-2'));
  assert.match(first, /\*\*Status:\*\* FIXED/);
  assert.match(first, /\*\*Proof:\*\* checked in staging/);
  assert.match(second, /\*\*Status:\*\* AWAITING-PROOF/);
  assert.match(second, /\*\*Proof:\*\* pending/);
});

test('review.cjs still exports what delivery uses', () => {
  assert.strictEqual(typeof review.needsReview, 'function');
  assert.strictEqual(typeof review.globToRegExp, 'function');
});
