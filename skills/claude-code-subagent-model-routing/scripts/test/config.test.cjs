'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync, spawnSync } = require('node:child_process');
const cfgMod = require('../config.cjs');
const detectMod = require('../detect.cjs');

test('defaults and example config are valid, and leanHelper is off by default', () => {
  assert.deepStrictEqual(cfgMod.validateConfig(cfgMod.DEFAULTS), []);
  assert.strictEqual(cfgMod.DEFAULTS.modelRouting.leanHelper.enabled, false);
  const example = JSON.parse(
    fs.readFileSync(path.resolve(__dirname, '..', '..', 'examples', 'engine-switch.config.json'), 'utf8')
  );
  assert.deepStrictEqual(cfgMod.validateConfig(example), []);
  assert.strictEqual(example.modelRouting.leanHelper.enabled, false);
});

test('validateConfig rejects out-of-range percents, unknown engines, empty fallback, and invalid modelRouting fields', () => {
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
  assert.ok(bad({ codex: { maxConcurrent: 0 } }).length);
  assert.ok(bad({ gemini: { cli: 'other' } }).length);
  assert.ok(bad({ gemini: { model: 'bad;cmd' } }).length);
  assert.ok(bad({ guard: { allowAgents: [''] } }).length);
  assert.ok(bad({ guard: { toolExceptions: [''] } }).length);

  assert.ok(bad({ modelRouting: { searchModel: 'bad cmd' } }).length);
  assert.ok(bad({ modelRouting: { defaultEffort: 'xhigh' } }).length);
  assert.ok(bad({ modelRouting: { retryEffort: 'max' } }).length);
  assert.ok(bad({ modelRouting: { opusMinAttempt: 0 } }).length);
  assert.ok(bad({ modelRouting: { maxAttempts: 0 } }).length);
  assert.ok(bad({ modelRouting: { capNamedAgentOpus: 'yes' } }).length);
  assert.ok(bad({ modelRouting: { highEffortAgents: [''] } }).length);
  assert.ok(bad({ modelRouting: { readingVerbs: [] } }).length);
  assert.ok(bad({ modelRouting: { leanHelper: { enabled: 'true' } } }).length);
  assert.ok(bad({ modelRouting: { leanHelper: { agentName: 'bad name' } } }).length);
  assert.ok(bad({ modelRouting: { leanHelper: { requireTranscriptListing: 1 } } }).length);
  assert.ok(bad({ modelRouting: { leanHelper: { includedMcps: [''] } } }).length);
});

test('writeConfig writes valid config and rejects invalid config', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mr-cfg-'));
  try {
    const dest = path.join(tmp, 'config.json');
    cfgMod.writeConfig({ modelRouting: { leanHelper: { enabled: true } } }, dest);
    const loaded = JSON.parse(fs.readFileSync(dest, 'utf8'));
    assert.strictEqual(loaded.modelRouting.leanHelper.enabled, true);

    assert.throws(() => cfgMod.writeConfig({ fallback: [] }, dest), (e) => e.code === 'BADCONFIG');
    assert.throws(() => cfgMod.writeConfig({ switchOn: { maxWindowPct: 120 } }, dest), (e) => e.code === 'BADCONFIG');
    assert.throws(() => cfgMod.writeConfig({ modelRouting: { maxAttempts: 0 } }, dest), (e) => e.code === 'BADCONFIG');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('loadConfig merges global home config and project .engine-switch.json', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mr-load-'));
  const home = path.join(tmp, 'home');
  const proj = path.join(tmp, 'proj');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(proj, { recursive: true });
  try {
    cfgMod.writeConfig({ modelRouting: { defaultEffort: 'low' } }, path.join(home, 'config.json'));
    fs.writeFileSync(path.join(proj, '.engine-switch.json'), JSON.stringify({
      modelRouting: { leanHelper: { enabled: true } },
    }));
    const cfg = cfgMod.loadConfig(proj, home);
    assert.strictEqual(cfg.modelRouting.defaultEffort, 'low');
    assert.strictEqual(cfg.modelRouting.leanHelper.enabled, true);
    assert.strictEqual(cfg.modelRouting.leanHelper.agentName, 'helper');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('detect pure helpers: parseVersion, loginFolderCandidates, detectEngineInfo, formatSummary', () => {
  assert.strictEqual(detectMod.parseVersion('claude 2.1.12'), '2.1.12');
  assert.strictEqual(detectMod.parseVersion('0.42.1-rc.1'), '0.42.1-rc.1');
  assert.strictEqual(detectMod.parseVersion('not-a-version'), null);

  assert.deepStrictEqual(detectMod.loginFolderCandidates('claude'), ['.claude']);
  assert.ok(detectMod.loginFolderCandidates('agy').includes('.antigravity'));

  const ok = detectMod.detectEngineInfo('claude', { ok: true, output: 'claude 2.1.12' }, '/tmp', (rel) => rel === '.claude');
  assert.deepStrictEqual(ok, { installed: true, version: '2.1.12', authed: true });

  const notAuthed = detectMod.detectEngineInfo('gemini', { ok: true, output: '0.5.0' }, '/tmp', () => false);
  assert.deepStrictEqual(notAuthed, { installed: true, version: '0.5.0', authed: false });

  const missing = detectMod.detectEngineInfo('agy', { ok: false, output: '' }, '/tmp', () => true);
  assert.deepStrictEqual(missing, { installed: false, version: null, authed: false });

  const summary = detectMod.formatSummary({
    configExists: false,
    hookConfigured: true,
    engineGuardConfigured: false,
    leanAgentInstalled: false,
    engines: { claude: ok, codex: missing, gemini: notAuthed, agy: missing },
  });
  assert.match(summary, /claude: installed \(2\.1\.12\), signed-in folder found/);
  assert.match(summary, /gemini: installed \(0\.5\.0\), not signed in/);
  assert.match(summary, /model-router hook: configured/);
  assert.match(summary, /lean agent: not installed/);
});

test('detect runs with stubbed binaries via MODEL_ROUTER_BIN_* and checks settings/agent files', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mr-detect-'));
  const home = path.join(tmp, 'userhome');
  const esHome = path.join(tmp, 'eshome');
  const proj = path.join(tmp, 'proj');
  fs.mkdirSync(path.join(home, '.claude', 'agents'), { recursive: true });
  fs.mkdirSync(proj, { recursive: true });
  fs.writeFileSync(path.join(home, '.claude', 'settings.json'), JSON.stringify({
    hooks: { PreToolUse: [{ matcher: 'Agent|Task', hooks: [{ type: 'command', command: 'node /x/model-router.cjs' }] }] },
  }));
  fs.writeFileSync(path.join(home, '.claude', 'agents', 'helper.md'), '---\nname: helper\n---\n');

  const stub = path.join(tmp, 'bin-claude.cjs');
  const missing = path.join(tmp, 'missing.cjs');
  fs.writeFileSync(stub, 'console.log("claude 2.5.0");');

  const keys = ['CLAUDE', 'CODEX', 'GEMINI', 'AGY'].map((k) => 'MODEL_ROUTER_BIN_' + k);
  const prev = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  process.env.MODEL_ROUTER_BIN_CLAUDE = stub;
  process.env.MODEL_ROUTER_BIN_CODEX = missing;
  process.env.MODEL_ROUTER_BIN_GEMINI = missing;
  process.env.MODEL_ROUTER_BIN_AGY = missing;

  try {
    const res = detectMod.detect(home, esHome, proj);
    assert.deepStrictEqual(res.engines.claude, { installed: true, version: '2.5.0', authed: true });
    assert.strictEqual(res.engines.codex.installed, false);
    assert.strictEqual(res.configExists, false);
    assert.strictEqual(res.hookConfigured, true);
    assert.strictEqual(res.engineGuardConfigured, false);
    assert.strictEqual(res.leanAgentInstalled, true);
  } finally {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

const signedIn = { installed: true, authed: true };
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
    assert.deepStrictEqual(cfg, {
      ...cfgMod.DEFAULTS,
      engines,
      defaults: { helper: 'claude', reviewer: engines[0] },
      fallback: engines.filter((engine) => engine !== 'gemini'),
      gemini: { ...cfgMod.DEFAULTS.gemini, cli: geminiCli },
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
  };
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(configFile, 'utf8')), cfgMod.mergeDeep(cfgMod.DEFAULTS, recommended));

  const existing = {
    newChatsMode: 'all-chats',
    defaults: { helper: 'codex', profile: 'fixture-profile' },
    switchOn: { maxWindowPct: 73 },
    codex: { accounts: [{ name: 'rotation', home: path.join(temp, 'codex-rotation') }] },
    gemini: { cli: 'agy', effort: 'high' },
    guard: { toolExceptions: ['fixture-tool'] },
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
