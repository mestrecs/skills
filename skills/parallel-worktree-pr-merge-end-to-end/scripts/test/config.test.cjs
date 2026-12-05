'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const os = require('node:os');
const { execFileSync, spawnSync } = require('node:child_process');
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
    { claude: { installed: true, authed: false }, codex: { installed: true, authed: false }, gemini: { installed: false, authed: true } }, ['claude']],
  ['Claude alone with no detected test or base branch', { baseBranch: null, testCommand: null },
    { claude: signedIn }, ['claude']],
]) {
  test('--recommended selects ' + label + ' and passes --validate', (t) => {
    const detection = {
      repo: 'acme/widgets', ...repoSettings, engines: detected,
      fixtureEnvironmentValue: 'fixture-private-value',
      connectors: { claudeOnly: ['fixture-connector'] },
    };
    const { configFile, detectFile, run } = recommendationFixture(t, JSON.stringify(detection));
    const output = run('--recommended', '--detect', detectFile);
    assert.strictEqual(fs.existsSync(configFile), false);
    const cfg = JSON.parse(output);
    assert.deepStrictEqual(cfg, {
      ...cfgMod.DEFAULTS,
      repo: 'acme/widgets',
      baseBranch: repoSettings.baseBranch ?? 'main',
      testCommand: repoSettings.testCommand,
      review: { ...cfgMod.DEFAULTS.review, engines },
      helpers: { ...cfgMod.DEFAULTS.helpers, engines },
    });
    assert.deepStrictEqual(cfgMod.validateConfig(cfg), []);
    fs.writeFileSync(configFile, output);
    assert.strictEqual(run('--validate', configFile), '');
  });
}

function recommendationFixture(t, input) {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'recommended-config-'));
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
  const configScript = path.resolve(__dirname, '../config.cjs');
  const detectFile = path.join(temp, 'detect.json');
  const configFile = path.join(temp, cfgMod.CONFIG_FILE);
  fs.writeFileSync(detectFile, input);
  const options = { encoding: 'utf8', cwd: temp };
  const run = (...args) => execFileSync(process.execPath, [configScript, ...args], options);
  const runRecommended = (...args) => {
    const result = spawnSync(process.execPath,
      [configScript, '--recommended', '--detect', detectFile, ...args], options);
    if (result.error) throw result.error;
    return result;
  };
  return { temp, configFile, detectFile, run, runRecommended };
}

for (const [label, detection, message] of [
  ['malformed detection', '{"engines": fixture-private-value', 'detection file must be a readable JSON object'],
  ['missing engines', JSON.stringify({}), 'detection JSON must include engines'],
  ['no eligible engine', JSON.stringify({ engines: {
    claude: { installed: false, authed: true },
    codex: { installed: true, authed: false },
    gemini: { installed: false, authed: true },
  } }), 'No engine is installed and logged in. Install or log in to one, or choose Adjust each setting.'],
]) {
  test('--recommended rejects ' + label + ' with a single diagnostic', (t) => {
    const { configFile, runRecommended } = recommendationFixture(t, detection);
    for (const args of [[], ['--write']]) {
      const result = runRecommended(...args);
      assert.strictEqual(result.status, 2);
      assert.strictEqual(result.stdout, '');
      assert.strictEqual(result.stderr.trimEnd(), message);
      assert.strictEqual(fs.existsSync(configFile), false);
    }
  });
}

test('--recommended --write creates and overlays config with stable bytes', (t) => {
  const detection = { repo: 'acme/widgets', baseBranch: 'trunk', testCommand: 'npm test', engines: { claude: { installed: true, authed: false } } };
  const { temp, configFile, detectFile, run, runRecommended } = recommendationFixture(t, JSON.stringify(detection));
  h.git(temp, ['init', '--quiet']);
  const write = () => run('--recommended', '--write', '--detect', detectFile).trim();
  assert.strictEqual(write(), configFile);
  const recommended = {
    repo: 'acme/widgets', baseBranch: 'trunk', testCommand: 'npm test',
    review: { engines: ['claude'] }, helpers: { engines: ['claude'] },
  };
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(configFile, 'utf8')), recommended);

  const existing = {
    baseBranch: 'main',
    review: { requiredFor: 'always', criticalPaths: ['private/**'], maxParallel: 1, engines: ['codex'] },
    helpers: { engines: ['codex'], claude: { search: 'fixture-search' } },
    deploy: { mode: 'command', command: 'fixture-deploy' },
    otherSkill: { setting: 'fixture-only' },
  };
  const before = '\uFEFF' + JSON.stringify(existing);
  fs.writeFileSync(configFile, before, 'utf8');
  const preview = runRecommended();
  assert.strictEqual(preview.status, 0);
  assert.strictEqual(JSON.parse(preview.stdout).otherSkill, undefined);
  assert.strictEqual(preview.stdout.includes('fixture-only'), false);
  assert.strictEqual(fs.readFileSync(configFile, 'utf8'), before);

  const staged = configFile + '.lock';
  fs.writeFileSync(staged, 'another writer');
  const busy = runRecommended('--write');
  assert.strictEqual(busy.status, 2);
  assert.strictEqual(busy.stdout, '');
  assert.match(busy.stderr, /Config write already in progress/);
  assert.strictEqual(fs.readFileSync(staged, 'utf8'), 'another writer');
  assert.strictEqual(fs.readFileSync(configFile, 'utf8'), before);
  fs.unlinkSync(staged);

  assert.strictEqual(write(), configFile);
  const saved = fs.readFileSync(configFile);
  assert.deepStrictEqual(JSON.parse(saved.toString('utf8')), {
    ...existing,
    ...recommended,
    review: { ...existing.review, ...recommended.review },
    helpers: { ...existing.helpers, ...recommended.helpers },
  });
  run('--validate', configFile);
  assert.strictEqual(write(), configFile);
  assert.deepStrictEqual(fs.readFileSync(configFile), saved);
  assert.strictEqual(fs.existsSync(staged), false);

  const invalid = JSON.stringify({ ...existing, version: 2 });
  fs.writeFileSync(configFile, invalid, 'utf8');
  const rejected = runRecommended('--write');
  assert.strictEqual(rejected.status, 2);
  assert.strictEqual(rejected.stdout, '');
  assert.match(rejected.stderr, /version must be 1/);
  assert.strictEqual(fs.readFileSync(configFile, 'utf8'), invalid);
  assert.strictEqual(fs.existsSync(staged), false);
});

test('loadConfig accepts a UTF-8 BOM', (t) => {
  const { temp, configFile } = recommendationFixture(t, '{}');
  fs.writeFileSync(configFile, '\uFEFF' + JSON.stringify({ repo: 'acme/widgets' }));
  assert.strictEqual(cfgMod.loadConfig(temp).repo, 'acme/widgets');
});
