'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync, spawnSync } = require('node:child_process');
const cfgMod = require('../config.cjs');
const detectMod = require('../detect.cjs');
const forgeMod = require('../forge.cjs');

test('GitHub PR view keeps the native 128 MiB buffer and original auth output', () => {
  const cp = require('node:child_process');
  const spawn = cp.spawnSync;
  const previous = process.env.ENGINE_SWITCH_GH;
  const auth = 'To get started with GitHub CLI, please run: gh auth login';
  delete process.env.ENGINE_SWITCH_GH;
  cp.spawnSync = (bin, args, opts) => {
    if (bin === 'where.exe') return { status: 0, stdout: args[0] + '.exe\n' };
    if (/^git(?:\.exe)?$/.test(bin)) return { status: 0, stdout: 'git@github.com:owner/repo.git\n' };
    assert.match(bin, /^gh(?:\.exe)?$/);
    if (args[0] === '--version') return { status: 0, stdout: 'gh version 2.1.0', stderr: '' };
    if (args[0] === 'auth') return { status: 1, stderr: auth };
    assert.deepEqual(args.slice(0, 3), ['pr', 'view', '10']);
    assert.equal(opts.maxBuffer, 128 * 1024 * 1024);
    return { status: 1, stderr: '\n' + auth + '\n' };
  };
  try {
    const forge = forgeMod.createForge(process.cwd(), 'github', 'owner/repo');
    assert.throws(() => forge.viewPr(10), { message: auth });
    assert.deepEqual(forgeMod.detect(process.cwd(), 'github').gh, { installed: true, version: '2.1.0', authed: false });
  } finally {
    cp.spawnSync = spawn;
    if (previous !== undefined) process.env.ENGINE_SWITCH_GH = previous;
  }
});

test('defaults and example config are valid', () => {
  assert.deepStrictEqual(cfgMod.validateConfig(cfgMod.DEFAULTS), []);
  const example = JSON.parse(
    fs.readFileSync(path.resolve(__dirname, '..', '..', 'examples', 'engine-switch.config.json'), 'utf8')
  );
  assert.deepStrictEqual(cfgMod.validateConfig(example), []);
  assert.strictEqual(example.review.maxConcurrent, 3);
  assert.deepStrictEqual(example.review.order, ['codex', 'gemini', 'claude']);
});

test('validateConfig rejects out-of-range percents, unknown engines, empty fallback, and bad review fields', () => {
  const bad = (patch) => cfgMod.validateConfig(cfgMod.mergeDeep(cfgMod.DEFAULTS, patch));
  assert.ok(bad({ version: 2 }).length);
  assert.ok(bad({ engines: [] }).length);
  assert.ok(bad({ engines: ['skynet'] }).length);
  assert.ok(bad({ defaults: { helper: 'skynet' } }).length);
  assert.ok(bad({ defaults: { reviewer: 'unknown' } }).length);
  assert.ok(bad({ newChatsMode: 'sometimes' }).length);
  assert.ok(bad({ fallback: [] }).length);
  assert.ok(bad({ fallback: ['bad-engine'] }).length);
  assert.ok(bad({ switchOn: { mode: 'magic' } }).length);
  assert.ok(bad({ switchOn: { maxWindowPct: -1 } }).length);
  assert.ok(bad({ switchOn: { maxWindowPct: 101 } }).length);
  assert.ok(bad({ switchOn: { maxWeekPct: 150 } }).length);
  assert.ok(bad({ switchOn: { ceilingValidMinutes: 0 } }).length);
  assert.ok(bad({ codex: { effort: 'extreme' } }).length);
  assert.ok(bad({ codex: { sharePct: 0 } }).length);
  assert.ok(bad({ codex: { sharePct: 105 } }).length);
  assert.ok(bad({ gemini: { cli: 'other' } }).length);
  assert.ok(bad({ gemini: { model: 'bad;cmd' } }).length);
  assert.ok(bad({ review: { order: [] } }).length);
  assert.ok(bad({ review: { order: ['skynet'] } }).length);
  assert.ok(bad({ review: { maxConcurrent: 0 } }).length);
  assert.ok(bad({ review: { timeoutMinutes: 0 } }).length);
  assert.ok(bad({ review: { claude: { effort: 'turbo' } } }).length);
});

test('codex.accounts is optional and validates names and absolute homes', () => {
  const validate = (accounts) => cfgMod.validateConfig(cfgMod.mergeDeep(cfgMod.DEFAULTS, { codex: { accounts } }));
  const seat = { name: 'seat-1', home: path.join(os.tmpdir(), 'seat 1') };
  assert.strictEqual(cfgMod.DEFAULTS.codex.accounts, undefined);
  assert.deepStrictEqual(validate([]), []);
  assert.deepStrictEqual(validate([seat, { name: 'seat-2', home: path.join(os.tmpdir(), 'seat 2') }]), []);
  assert.match(validate(null).join('\n'), /codex\.accounts must be a list/);
  assert.match(validate([{ ...seat, name: '../other' }]).join('\n'), /codex\.accounts\[0\]\.name/);
  assert.match(validate([{ ...seat, home: 'relative/path' }]).join('\n'), /codex\.accounts\[0\]\.home/);
  assert.match(validate([seat, seat]).join('\n'), /\.name must be unique/);
  assert.match(validate([seat, { ...seat, name: 'other' }]).join('\n'), /\.home must be unique/);
});

test('only user config can select Codex account homes', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'es-codex-config-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const home = path.join(tmp, 'home');
  const account = { name: 'user', home: path.join(tmp, 'user-seat') };
  const projectAccount = { name: 'project', home: path.join(tmp, 'project-seat') };
  fs.writeFileSync(path.join(tmp, '.engine-switch.json'), JSON.stringify({
    codex: { accounts: [projectAccount], effort: 'high' },
  }));
  assert.strictEqual(cfgMod.loadConfig(tmp, home).codex.accounts, undefined);
  cfgMod.writeConfig({ codex: { accounts: [account] } }, path.join(home, 'config.json'));
  const loaded = cfgMod.loadConfig(tmp, home);
  assert.deepStrictEqual(loaded.codex.accounts, [account]);
  assert.strictEqual(loaded.codex.effort, 'high');
});

test('writeConfig writes valid config and rejects invalid config', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'es-rev-cfg-'));
  try {
    const dest = path.join(tmp, 'config.json');
    cfgMod.writeConfig({ defaults: { reviewer: 'gemini' }, review: { maxConcurrent: 2 } }, dest);
    const loaded = JSON.parse(fs.readFileSync(dest, 'utf8'));
    assert.strictEqual(loaded.defaults.reviewer, 'gemini');
    assert.strictEqual(loaded.review.maxConcurrent, 2);

    assert.throws(() => cfgMod.writeConfig({ fallback: [] }, dest), (e) => e.code === 'BADCONFIG');
    assert.throws(() => cfgMod.writeConfig({ switchOn: { maxWindowPct: 120 } }, dest), (e) => e.code === 'BADCONFIG');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('detect pure helpers: parseVersion, loginFolderCandidates, detectEngineInfo, formatSummary', () => {
  assert.strictEqual(detectMod.parseVersion('codex-cli 0.42.1'), '0.42.1');
  assert.strictEqual(detectMod.parseVersion('2.1.0-beta.3'), '2.1.0-beta.3');
  assert.strictEqual(detectMod.parseVersion('unknown'), null);

  assert.deepStrictEqual(detectMod.loginFolderCandidates('codex'), ['.codex']);
  assert.ok(detectMod.loginFolderCandidates('agy').includes('.antigravity'));

  const ok = detectMod.detectEngineInfo('codex', { ok: true, output: 'codex 1.2.3' }, '/tmp', (rel) => rel === '.codex');
  assert.deepStrictEqual(ok, { installed: true, version: '1.2.3', authed: true });

  const notAuthed = detectMod.detectEngineInfo('gemini', { ok: true, output: '0.5.0' }, '/tmp', () => false);
  assert.deepStrictEqual(notAuthed, { installed: true, version: '0.5.0', authed: false });

  const missing = detectMod.detectEngineInfo('agy', { ok: false, output: '' }, '/tmp', () => true);
  assert.deepStrictEqual(missing, { installed: false, version: null, authed: false });

  const summary = detectMod.formatSummary({
    configExists: false,
    hookConfigured: false,
    gh: { installed: true, version: '2.60.0', authed: true },
    engines: {
      claude: ok,
      codex: ok,
      gemini: notAuthed,
      agy: missing,
    },
  });
  assert.match(summary, /codex: installed \(1\.2\.3\), signed-in folder found/);
  assert.match(summary, /gemini: installed \(0\.5\.0\), not signed in/);
  assert.match(summary, /gh: installed \(2\.60\.0\), signed in/);
});

test('detect runs with stubbed binaries via ENGINE_SWITCH_BIN_* and ENGINE_SWITCH_GH', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'es-rev-detect-'));
  const home = path.join(tmp, 'userhome');
  const esHome = path.join(tmp, 'eshome');
  fs.mkdirSync(path.join(home, '.codex'), { recursive: true });
  const stubCodex = path.join(tmp, 'bin-codex.cjs');
  const stubGh = path.join(tmp, 'bin-gh.cjs');
  const missing = path.join(tmp, 'missing.cjs');
  fs.writeFileSync(stubCodex, 'console.log("codex 3.4.5");');
  fs.writeFileSync(stubGh, 'console.log("gh version 2.65.0");');

  const prev = {
    ENGINE_SWITCH_BIN_CLAUDE: process.env.ENGINE_SWITCH_BIN_CLAUDE,
    ENGINE_SWITCH_BIN_CODEX: process.env.ENGINE_SWITCH_BIN_CODEX,
    ENGINE_SWITCH_BIN_GEMINI: process.env.ENGINE_SWITCH_BIN_GEMINI,
    ENGINE_SWITCH_BIN_AGY: process.env.ENGINE_SWITCH_BIN_AGY,
    ENGINE_SWITCH_GH: process.env.ENGINE_SWITCH_GH,
  };
  process.env.ENGINE_SWITCH_BIN_CLAUDE = missing;
  process.env.ENGINE_SWITCH_BIN_CODEX = stubCodex;
  process.env.ENGINE_SWITCH_BIN_GEMINI = missing;
  process.env.ENGINE_SWITCH_BIN_AGY = missing;
  process.env.ENGINE_SWITCH_GH = stubGh;

  try {
    const res = detectMod.detect(home, esHome);
    assert.deepStrictEqual(res.engines.codex, { installed: true, version: '3.4.5', authed: true });
    assert.strictEqual(res.engines.claude.installed, false);
    assert.strictEqual(res.gh.installed, true);
    assert.strictEqual(res.gh.version, '2.65.0');
  } finally {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

const signedIn = { installed: true, authed: true };
test('fix budget limits accept zero and reject invalid values', () => {
  for (const key of ['maxFixFiles', 'maxFixLines']) {
    const config = (value) => cfgMod.mergeDeep(cfgMod.DEFAULTS, { review: { [key]: value } });
    assert.deepEqual(cfgMod.validateConfig(config(0)), []);
    for (const invalid of [-1, 1.5, '5', null, Number.MAX_SAFE_INTEGER + 1]) {
      assert.deepEqual(cfgMod.validateConfig(config(invalid)), ['review.' + key + ' must be a non-negative integer']);
    }
  }
});

for (const [label, detected, engines, geminiCli] of [
  ['all installed and signed-in engines', { claude: signedIn, codex: signedIn, gemini: signedIn, agy: signedIn }, ['codex', 'gemini', 'claude'], 'gemini'],
  ['Claude alone when its sign-in state is unknown', { claude: { installed: true }, codex: { installed: true, authed: false }, gemini: { installed: false, authed: true } }, ['claude'], 'gemini'],
  ['Antigravity when Gemini CLI is signed out', { claude: signedIn, gemini: { installed: true, authed: false }, agy: signedIn }, ['gemini', 'claude'], 'agy'],
]) {
  test('--recommended selects ' + label + ' and passes --validate', (t) => {
    const detection = {
      engines: detected,
      fixtureEnvironmentValue: 'fixture-private-value',
      connectors: { claudeOnly: ['fixture-connector'] },
    };
    const { configFile, detectFile, run } = recommendationFixture(t, JSON.stringify(detection));
    const output = run('--recommended', '--detect', detectFile);
    assert.strictEqual(fs.existsSync(configFile), false);
    const cfg = JSON.parse(output);
    assert.equal(cfg.review.maxFixFiles, 5);
    assert.equal(cfg.review.maxFixLines, 80);
    assert.deepStrictEqual(cfg, {
      ...cfgMod.DEFAULTS,
      engines,
      defaults: { helper: 'claude', reviewer: engines[0] },
      fallback: engines.filter((engine) => engine !== 'gemini'),
      gemini: { ...cfgMod.DEFAULTS.gemini, cli: geminiCli },
      review: { ...cfgMod.DEFAULTS.review, order: engines },
    });
    assert.deepStrictEqual(cfgMod.validateConfig(cfg), []);
    fs.writeFileSync(configFile, output);
    assert.deepStrictEqual(JSON.parse(run('--validate', configFile)), cfg);
  });
}

function recommendationFixture(t, input) {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'recommended-config-'));
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
  const configScript = path.resolve(__dirname, '../config.cjs');
  const detectFile = path.join(temp, 'detect.json');
  const configFile = path.join(temp, 'config.json');
  fs.writeFileSync(detectFile, input);
  const options = { encoding: 'utf8', env: { ...process.env, ENGINE_SWITCH_HOME: temp } };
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
  ['malformed detection', '{"engines": fixture-private-value', 'detection file must be a JSON object'],
  ['missing engines', JSON.stringify({}), 'detection JSON must include engines'],
  ['signed-out Claude alone', JSON.stringify({ engines: {
    claude: { installed: true, authed: false },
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
  const detection = { engines: { claude: { installed: true } } };
  const { temp, configFile, detectFile, run, runRecommended } = recommendationFixture(t, JSON.stringify(detection));
  const write = () => run('--recommended', '--write', '--detect', detectFile).trim();
  assert.strictEqual(write(), configFile);
  const recommended = {
    engines: ['claude'], defaults: { helper: 'claude', reviewer: 'claude' }, fallback: ['claude'],
    review: { order: ['claude'] },
  };
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(configFile, 'utf8')), cfgMod.mergeDeep(cfgMod.DEFAULTS, recommended));

  const existing = {
    newChatsMode: 'all-chats',
    defaults: { helper: 'codex', profile: 'fixture-profile' },
    switchOn: { maxWindowPct: 73 },
    codex: { accounts: [{ name: 'rotation', home: path.join(temp, 'codex-rotation') }] },
    gemini: { cli: 'agy', effort: 'high' },
    guard: { toolExceptions: ['fixture-tool'] },
    review: { order: ['codex'], timeoutMinutes: 23 },
    otherSkill: { setting: 'fixture-only' },
  };
  const before = '\uFEFF' + JSON.stringify(existing);
  fs.writeFileSync(configFile, before, 'utf8');
  const preview = runRecommended();
  assert.strictEqual(preview.status, 0);
  const previewConfig = JSON.parse(preview.stdout);
  assert.strictEqual(previewConfig.newChatsMode, 'all-chats');
  assert.deepStrictEqual(previewConfig.guard.toolExceptions, ['fixture-tool']);
  assert.strictEqual(previewConfig.gemini.cli, 'agy');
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
  assert.strictEqual(saved.toString('utf8'), preview.stdout);
  assert.deepStrictEqual(previewConfig, cfgMod.mergeDeep(cfgMod.DEFAULTS, {
    ...existing,
    ...recommended,
    defaults: { ...existing.defaults, ...recommended.defaults },
    review: { ...existing.review, ...recommended.review },
  }));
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
