'use strict';
// Read-only detection of engine CLIs and the origin's forge CLI.
// Never opens or prints credential files or .env.
const { spawnCliSync } = require('./cli-process.cjs');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { engineHome, globalConfigPath, loadConfig } = require('./config.cjs');
const forge = require('./forge.cjs');

const ENGINE_BINS = ['claude', 'codex', 'gemini', 'agy'];

// PURE. Extract semver-like version string from `--version` output.
function parseVersion(output) {
  const m = /\b(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)\b/.exec(String(output || ''));
  return m ? m[1] : null;
}

// PURE. Relative directories under $HOME whose presence suggests sign-in has happened.
function loginFolderCandidates(engine) {
  if (engine === 'claude') return ['.claude'];
  if (engine === 'codex') return ['.codex'];
  if (engine === 'gemini') return ['.gemini'];
  if (engine === 'agy') return [path.join('.gemini', 'antigravity-cli'), '.antigravity', '.agy'];
  return [];
}

function hasAnyFolder(homeDir, rels) {
  const base = homeDir || os.homedir();
  return rels.some((rel) => fs.existsSync(path.join(base, rel)));
}

function runCommand(bin, args, stubEnvKey) {
  const stub = stubEnvKey ? process.env[stubEnvKey] : null;
  const opts = { encoding: 'utf8', timeout: 10000, windowsHide: true };
  const r = spawnCliSync(stub || bin, args, opts);
  const ok = !r.error && r.status === 0;
  return { ok, output: (r.stdout || '') + '\n' + (r.stderr || '') };
}

function runVersion(bin) {
  return runCommand(bin, ['--version'], 'ENGINE_SWITCH_BIN_' + bin.toUpperCase());
}

// PURE.
function detectEngineInfo(name, versionRes, homeDir, existsFn) {
  const installed = Boolean(versionRes && versionRes.ok);
  const version = installed ? parseVersion(versionRes.output) : null;
  const checkExists = existsFn || ((rel) => fs.existsSync(path.join(homeDir || os.homedir(), rel)));
  const authed = installed && loginFolderCandidates(name).some(checkExists);
  return { installed, version, authed };
}

function hookRegistered(homeDir) {
  try {
    const file = path.join(homeDir || os.homedir(), '.claude', 'settings.json');
    if (!fs.existsSync(file)) return false;
    return fs.readFileSync(file, 'utf8').includes('engine-guard.cjs');
  } catch (_) {
    return false;
  }
}

function detect(homeDir, engineSwitchHome, cwd = process.cwd()) {
  const realHome = homeDir || os.homedir();
  const engines = {};
  for (const name of ENGINE_BINS) {
    engines[name] = detectEngineInfo(name, runVersion(name), realHome);
  }
  return {
    os: process.platform,
    node: process.version,
    configExists: fs.existsSync(globalConfigPath(engineSwitchHome)),
    configPath: globalConfigPath(engineSwitchHome),
    engineHome: engineHome(engineSwitchHome),
    hookConfigured: hookRegistered(realHome),
    ...forge.detect(cwd, loadConfig(cwd, engineSwitchHome).forge),
    engines,
  };
}

// PURE.
function formatSummary(info) {
  const parts = [];
  for (const name of ENGINE_BINS) {
    const e = info.engines[name];
    if (!e || !e.installed) parts.push(name + ': not installed');
    else parts.push(name + ': installed' + (e.version ? ' (' + e.version + ')' : '') + ', ' + (e.authed ? 'signed-in folder found' : 'not signed in'));
  }
  const bin = info.forge === 'gitlab' ? 'glab' : 'gh';
  const cli = info[bin];
  if (cli) {
    if (!cli.installed) parts.push(bin + ': not installed');
    else parts.push(bin + ': installed' + (cli.version ? ' (' + cli.version + ')' : '') + ', ' + (cli.authed ? 'signed in' : 'not signed in'));
  }
  parts.push('config: ' + (info.configExists ? 'present' : 'missing'));
  parts.push('hook: ' + (info.hookConfigured ? 'configured' : 'not configured'));
  return parts.join('; ');
}

function main() {
  const result = detect();
  console.log(JSON.stringify(result, null, 2));
  return 0;
}

module.exports = {
  ENGINE_BINS,
  parseVersion,
  loginFolderCandidates,
  hasAnyFolder,
  detectEngineInfo,
  formatSummary,
  detect,
};

if (require.main === module) process.exit(main());
