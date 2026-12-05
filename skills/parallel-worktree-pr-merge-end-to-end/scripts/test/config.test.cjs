'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const os = require('node:os');
const { execFileSync } = require('node:child_process');
const h = require('./_helpers.cjs');
const cfgMod = require('../config.cjs');

const valid = () => cfgMod.mergeDeep(cfgMod.DEFAULTS, { repo: 'acme/widgets' });

test('defaults plus a repo are valid', () => {
  assert.deepStrictEqual(cfgMod.validateConfig(valid()), []);
});

test('mergeDeep keeps nested defaults and replaces arrays', () => {
  const m = cfgMod.mergeDeep(cfgMod.DEFAULTS, { repo: 'a/b', parallel: { suiteSlots: 4 }, linkDependencies: [] });
  assert.strictEqual(m.parallel.suiteSlots, 4);
  assert.strictEqual(m.parallel.stuckSuiteMinutes, 15);
  assert.deepStrictEqual(m.linkDependencies, []);
});

test('validateConfig catches the mistakes that matter', () => {
  const bad = (patch) => cfgMod.validateConfig(cfgMod.mergeDeep(valid(), patch));
  assert.ok(bad({ repo: 'nope' }).length);
  assert.ok(bad({ baseBranch: '--force' }).length);
  assert.ok(bad({ review: { requiredFor: 'sometimes' } }).length);
  assert.ok(bad({ review: { engines: ['skynet'] } }).length);
  assert.ok(bad({ review: { codex: { model: 'x; rm -rf /' } } }).length);
  assert.ok(bad({ deploy: { mode: 'command', command: null } }).length);
  assert.ok(bad({ deploy: { mode: 'vps-ssh' } }).length);
  assert.ok(bad({ deploy: { mode: 'vps-ssh', ssh: { host: 'a b', user: 'u', path: '/p', update: 'x' } } }).length);
  assert.ok(bad({ deploy: { restartWindow: '3am' } }).length);
  assert.ok(bad({ timezone: 'Mars/Base' }).length);
  assert.ok(bad({ linkDependencies: ['../secret'] }).length);
  assert.ok(bad({ parallel: { suiteSlots: 0 } }).length);
});

test('loadConfig and resolveWorktreeDir against a real temp repository', () => {
  const w = h.makeWorld();
  const cfg = cfgMod.loadConfig(cfgMod.repoRoot(w.repo));
  assert.strictEqual(cfg.repo, 'acme/widgets');
  assert.strictEqual(cfg.parallel.suiteSlots, 2);
  assert.strictEqual(path.basename(cfgMod.resolveWorktreeDir(w.repo, cfg)), 'widgets-wt');
  assert.throws(() => cfgMod.loadConfig(w.tmp), (e) => e.code === 'NOCONFIG');
});

test('mainRoot from inside a linked worktree points at the main checkout', () => {
  const w = h.makeWorld();
  const dir = h.newTask(w, 'root-check');
  const real = (p) => fs.realpathSync.native(p).toLowerCase();
  assert.strictEqual(real(cfgMod.mainRoot(dir)), real(w.repo));
});

const signedIn = { installed: true, authed: true };
for (const [label, repoSettings, detected, engines] of [
  ['all installed and signed-in engines', { baseBranch: 'trunk', testCommand: 'npm test' },
    { claude: signedIn, codex: signedIn, gemini: signedIn }, ['codex', 'gemini', 'claude']],
  ['Claude alone when other engines are unavailable', { baseBranch: 'trunk', testCommand: 'npm test' },
    { claude: signedIn, codex: { installed: true, authed: false }, gemini: { installed: false, authed: true } }, ['claude']],
  ['Claude alone with no detected test or base branch', { baseBranch: null, testCommand: null },
    { claude: signedIn }, ['claude']],
]) {
  test('--recommended selects ' + label + ' and passes --validate', (t) => {
    const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'recommended-config-'));
    t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
    const configScript = path.resolve(__dirname, '../config.cjs');
    const runConfig = (...args) => execFileSync(process.execPath, [configScript, ...args], { encoding: 'utf8' });
    const detectFile = path.join(temp, 'detect.json');
    const configFile = path.join(temp, 'config.json');
    const detection = { repo: 'acme/widgets', ...repoSettings, engines: detected };
    fs.writeFileSync(detectFile, JSON.stringify(detection));
    const output = runConfig('--recommended', '--detect', detectFile);
    const cfg = JSON.parse(output);
    assert.strictEqual(cfg.repo, detection.repo);
    assert.strictEqual(cfg.baseBranch, repoSettings.baseBranch ?? 'main');
    assert.strictEqual(cfg.testCommand, repoSettings.testCommand);
    assert.deepStrictEqual(cfg.review.engines, engines);
    assert.deepStrictEqual(cfg.helpers.engines, engines);
    assert.deepStrictEqual(cfg.parallel, cfgMod.DEFAULTS.parallel);
    assert.deepStrictEqual(cfg.deploy, cfgMod.DEFAULTS.deploy);
    assert.deepStrictEqual(cfgMod.validateConfig(cfg), []);
    fs.writeFileSync(configFile, output);
    assert.strictEqual(runConfig('--validate', configFile), '');
  });
}
