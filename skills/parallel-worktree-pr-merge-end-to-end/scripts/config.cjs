'use strict';
// Reads and validates .parallel-pr.json. CLI: node config.cjs [--dir <path>]  (prints the resolved config)
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createHash, randomUUID } = require('node:crypto');
const { git, engineRun, parseFlags, tryCreateLock, releaseLock, sleepSync } = require('./common.cjs');
const { originRemote, validGitLabRepo, detectForge, glabClient } = require('./forge-host.cjs');

const CONFIG_FILE = '.parallel-pr.json';
const GUARD_RULES = { basePush: true, noVerify: true, manualPrMerge: true, mainCheckout: true, sharedDependencies: true };
const GUARD_HOOKS = {
  claude: { file: '.claude/settings.json', event: 'PreToolUse', matcher: 'Bash' },
  codex: { file: '.codex/hooks.json', event: 'PreToolUse', matcher: 'Bash|shell' },
  gemini: { file: '.gemini/settings.json', event: 'BeforeTool', matcher: 'run_shell_command' },
};

const DEFAULTS = {
  version: 1,
  forge: 'github',
  repo: null,
  baseBranch: 'main',
  docsDirectToBase: false,
  worktreeDir: '../<repo>-wt',
  linkDependencies: ['node_modules'],
  testCommand: null,
  quickCheckCommand: null,
  // A project check that must pass right before the merge (after tests and review), run in the worktree.
  // Env: DELIVER_PR, DELIVER_BRANCH, DELIVER_BASE, DELIVER_HEAD, DELIVER_REPO. Non-zero exit stops the delivery (exit 4).
  mergeGate: null,
  // A check of the PR text before the quick check and the suite, run in the worktree. Env: the mergeGate env without
  // DELIVER_PR, plus DELIVER_BODY_FILE (the text; the command may rewrite it) and DELIVER_TITLE. Non-zero exit: exit 4.
  bodyCheck: null,
  // Light tests before a push, the whole suite once on the final head. Off until `command` is set (see focused-tests.cjs).
  focusedTests: null,
  // Submodules whose merged pull requests move the pointer when the delivery text cites them: [{ "path": "api", "repo": "owner/api" }].
  submodules: [],
  // The delivery writes the PR text itself when --body is left out; useEngine adds the two judgment lines.
  prBody: { useEngine: true },
  guard: { rules: GUARD_RULES },
  // A conflict with the base during a delivery: try Mergiraf (only if installed), then the review engine. Either one
  // changes the head, so the suite and the review gate run again before the merge. false turns that try off.
  sync: { mergiraf: true, engineResolve: true },
  parallel: { suiteSlots: 2, stuckSuiteMinutes: 15, minFreeMemoryGB: 2 },
  review: {
    requiredFor: 'critical',
    criticalPaths: [],
    // A project command asked when criticalPaths say no review: exit 0 = none needed, anything else = review. Env: as mergeGate.
    requiredCheck: null,
    engines: ['claude'],
    claude: { model: 'sonnet', effort: 'medium' },
    codex: { model: '<latest>', effort: 'medium', maxWindowPct: 90, maxWeekPct: 80, sharedAccount: false },
    gemini: { model: '<latest>', maxWindowPct: 90, maxWeekPct: 80, sharedAccount: false },
    maxParallel: 2,
    // One-pass review: the reviewer fixes and approves; BLOCK only with an OWNER-QUESTION line. 0 = no BLOCK ceiling.
    singlePass: true,
    blockCeiling: 0,
    // How many times the reviewer fixes its own edits when the repository's commit or push hook rejects them. 0 = never.
    repairAttempts: 2,
  },
  helpers: { engines: ['claude'], claude: { search: 'haiku', judgment: 'sonnet', thirdTry: 'opus' } },
  deploy: {
    mode: 'none',
    command: null,
    ssh: { host: null, user: null, path: null, update: null },
    healthUrl: null,
    restartWindow: null,
  },
  timezone: 'UTC',
  language: 'en',
  defectLog: 'docs/DEFECTS.md',
  // Off by default: delivery writes the defect-log entry of a 'fix:' change, AWAITING-PROOF until a proof is given.
  defectLogAuto: false,
};

function isObj(x) {
  return x && typeof x === 'object' && !Array.isArray(x);
}

// Objects merge key by key; arrays and scalars from the user replace the default.
function mergeDeep(base, extra) {
  const out = Array.isArray(base) ? base.slice() : { ...base };
  for (const k of Object.keys(extra || {})) {
    if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
    if (isObj(extra[k]) && isObj(base[k])) out[k] = mergeDeep(base[k], extra[k]);
    else out[k] = extra[k];
  }
  return out;
}

function validTimezone(tz) {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch (_) {
    return false;
  }
}

// PURE. Returns a list of error strings (empty = valid).
function validateConfig(cfg) {
  const e = [];
  if (cfg.version !== 1) e.push('version must be 1');
  if (!['github', 'gitlab'].includes(cfg.forge)) e.push('forge must be github or gitlab');
  if (cfg.forge === 'gitlab') {
    if (!validGitLabRepo(cfg.repo)) e.push('repo must be the GitLab namespace/project path');
  } else if (typeof cfg.repo !== 'string' || !/^[\w.-]+\/[\w.-]+$/.test(cfg.repo)) e.push('repo must look like owner/name');
  if (typeof cfg.baseBranch !== 'string' || !/^[\w./-]+$/.test(cfg.baseBranch) || cfg.baseBranch.startsWith('-')) e.push('baseBranch is not a safe branch name');
  if (typeof cfg.worktreeDir !== 'string' || !cfg.worktreeDir) e.push('worktreeDir must be a non-empty string');
  if (!Array.isArray(cfg.linkDependencies) || cfg.linkDependencies.some((d) => typeof d !== 'string' || d.startsWith('/') || d.includes('..'))) e.push('linkDependencies must be relative paths inside the repo');
  const commands = Array.isArray(cfg.testCommand) ? cfg.testCommand : [cfg.testCommand];
  if (cfg.testCommand !== null && (!commands.length || commands.some((cmd) => typeof cmd !== 'string' || !cmd.trim()))) {
    e.push('testCommand must be null, a command string, or a non-empty list of command strings');
  }
  if (cfg.focusedTests !== null && cfg.focusedTests !== undefined) {
    const f = cfg.focusedTests;
    if (!isObj(f) || typeof f.command !== "string" || !f.command.trim() || !/\{(?:tests|files)\}/.test(f.command)) e.push("focusedTests.command must contain {tests} or {files}");
    else {
      for (const key of ["testPatterns", "fullSuiteFor"]) {
        if (f[key] !== undefined && (!Array.isArray(f[key]) || f[key].some((x) => typeof x !== "string" || !x))) e.push("focusedTests." + key + " must be a list of strings");
      }
    }
  }
  if (!Array.isArray(cfg.submodules) || cfg.submodules.some((s) => !isObj(s) || typeof s.path !== "string" || !/^[\w./-]+$/.test(s.path) || s.path.includes("..") || typeof s.repo !== "string" || !/^[\w.-]+\/[\w.-]+$/.test(s.repo))) e.push("submodules must be a list of { path, repo: owner/name }");
  else if (cfg.submodules.some((s) => s.followBase !== undefined && (typeof s.followBase !== "string" || !/^[\w./-]+$/.test(s.followBase) || s.followBase.includes("..")))) e.push("submodules[].followBase must be a branch name");
  if (cfg.mergeGate !== null && cfg.mergeGate !== undefined && (typeof cfg.mergeGate !== 'string' || !cfg.mergeGate.trim())) e.push('mergeGate must be null or a command string');
  if (cfg.bodyCheck !== null && cfg.bodyCheck !== undefined && (typeof cfg.bodyCheck !== 'string' || !cfg.bodyCheck.trim())) e.push('bodyCheck must be null or a command string');
  if (!isObj(cfg.prBody) || typeof cfg.prBody.useEngine !== "boolean") e.push("prBody.useEngine must be true or false");
  if (typeof cfg.defectLogAuto !== "boolean") e.push("defectLogAuto must be true or false");
  if (typeof cfg.defectLog !== "string" || !cfg.defectLog || cfg.defectLog.startsWith("/") || cfg.defectLog.includes("..")) e.push("defectLog must be a relative path inside the repo");
  if (!isObj(cfg.guard) || !isObj(cfg.guard.rules)) {
    e.push('guard.rules must be an object');
  } else if (Object.entries(cfg.guard.rules).some(([rule, enabled]) => !Object.hasOwn(GUARD_RULES, rule) || typeof enabled !== 'boolean')) {
    e.push('guard.rules accepts booleans for basePush, noVerify, manualPrMerge, mainCheckout and sharedDependencies');
  }
  if (!isObj(cfg.sync) || typeof cfg.sync.mergiraf !== 'boolean' || typeof cfg.sync.engineResolve !== 'boolean') {
    e.push('sync.mergiraf and sync.engineResolve must be true or false');
  }
  const p = cfg.parallel || {};
  if (!Number.isInteger(p.suiteSlots) || p.suiteSlots < 1) e.push('parallel.suiteSlots must be an integer >= 1');
  if (typeof p.stuckSuiteMinutes !== 'number' || p.stuckSuiteMinutes < 0) e.push('parallel.stuckSuiteMinutes must be >= 0');
  if (typeof p.minFreeMemoryGB !== 'number' || p.minFreeMemoryGB < 0) e.push('parallel.minFreeMemoryGB must be >= 0');
  const r = cfg.review || {};
  if (!['always', 'critical', 'never'].includes(r.requiredFor)) e.push('review.requiredFor must be always, critical or never');
  if (!Array.isArray(r.criticalPaths)) e.push('review.criticalPaths must be a list');
  if (r.requiredCheck !== null && r.requiredCheck !== undefined && (typeof r.requiredCheck !== 'string' || !r.requiredCheck.trim())) e.push('review.requiredCheck must be a command or null');
  if (!Array.isArray(r.engines) || r.engines.some((x) => !['claude', 'codex', 'gemini'].includes(x))) e.push('review.engines must list claude, codex, gemini');
  if (!Number.isInteger(r.maxParallel) || r.maxParallel < 1) e.push('review.maxParallel must be an integer >= 1');
  for (const n of ['claude', 'codex', 'gemini']) {
    const m = r[n] && r[n].model;
    if (m !== undefined && m !== null && !/^[\w.:\/<>-]+$/.test(m)) e.push('review.' + n + '.model has unsafe characters');
  }
  if (r.singlePass !== undefined && typeof r.singlePass !== "boolean") e.push("review.singlePass must be true or false");
  if (r.blockCeiling !== undefined && (!Number.isInteger(r.blockCeiling) || r.blockCeiling < 0)) e.push("review.blockCeiling must be a non-negative integer (0 = no ceiling)");
  if (r.repairAttempts !== undefined && (!Number.isInteger(r.repairAttempts) || r.repairAttempts < 0 || r.repairAttempts > 5)) e.push('review.repairAttempts must be an integer from 0 to 5');
  const d = cfg.deploy || {};
  if (!['none', 'platform', 'vps-actions', 'vps-ssh', 'command'].includes(d.mode)) e.push('deploy.mode is not valid');
  if (d.mode === 'vps-actions' && cfg.forge === 'gitlab') e.push('deploy.mode vps-actions is GitHub-only');
  if (d.mode === 'command' && !d.command) e.push('deploy.command is required when mode is command');
  if (d.mode === 'vps-ssh') {
    const s = d.ssh || {};
    if (!s.host || !s.user || !s.path || !s.update) e.push('deploy.ssh needs host, user, path and update');
    if (s.host && !/^[\w.-]+$/.test(s.host)) e.push('deploy.ssh.host is not a plain host name');
    if (s.user && !/^[\w.-]+$/.test(s.user)) e.push('deploy.ssh.user is not a plain user name');
  }
  if (d.restartWindow !== null && d.restartWindow !== undefined && !/^\d\d:\d\d-\d\d:\d\d$/.test(d.restartWindow)) e.push('deploy.restartWindow must look like 03:00-05:30');
  if (d.healthUrl && !/^https?:\/\//.test(d.healthUrl)) e.push('deploy.healthUrl must start with http:// or https://');
  if (!validTimezone(cfg.timezone)) e.push('timezone is not a valid IANA name');
  return e;
}

// Root of the working tree that contains cwd (works inside a worktree too).
function repoRoot(cwd) {
  const r = git(cwd, ['rev-parse', '--show-toplevel']);
  if (r.status !== 0) throw new Error('not inside a git repository: ' + cwd);
  return path.resolve(r.stdout.trim());
}

// Root of the MAIN checkout, even when cwd is a linked worktree.
function mainRoot(cwd) {
  const r = git(cwd, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
  if (r.status !== 0) throw new Error('not inside a git repository: ' + cwd);
  const root = path.dirname(path.resolve(r.stdout.trim()));
  // One spelling per folder: Windows can hand out the same folder as a short 8.3 name
  // (RUNNER~1) or a long one, and macOS as /var or /private/var. Compare real paths only.
  try { return fs.realpathSync.native(root); } catch (_) { return root; }
}

function loadConfig(root) {
  const file = path.join(root, CONFIG_FILE);
  if (!fs.existsSync(file)) {
    const err = new Error(CONFIG_FILE + ' not found in ' + root + ' (run the setup first)');
    err.code = 'NOCONFIG';
    throw err;
  }
  const user = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
  const cfg = mergeDeep(DEFAULTS, user);
  if (!Object.hasOwn(user, 'forge')) {
    cfg.forge = detectForge(originRemote(git, root), undefined, glabClient('PARALLEL_PR_GLAB', root)).forge;
  }
  const errors = validateConfig(cfg);
  if (errors.length) {
    const err = new Error('invalid ' + CONFIG_FILE + ':\n - ' + errors.join('\n - '));
    err.code = 'BADCONFIG';
    throw err;
  }
  return cfg;
}

// Defaults when there is no usable config (used by test-queue outside a configured repo).
function loadConfigOrDefaults(cwd) {
  try {
    return loadConfig(repoRoot(cwd));
  } catch (_) {
    return mergeDeep(DEFAULTS, {});
  }
}

// "../<repo>-wt" -> absolute folder next to the main checkout.
function resolveWorktreeDir(mainRootPath, cfg) {
  const name = cfg.repo ? cfg.repo.split('/').at(-1) : path.basename(mainRootPath);
  return path.resolve(mainRootPath, cfg.worktreeDir.replace(/<repo>/g, name));
}

function recommendedSettings(detection) {
  if (!isObj(detection?.engines)) throw new Error('detection JSON must include engines');
  const engines = ['codex', 'gemini', 'claude'].filter((engine) => (
    detection.engines[engine]?.installed === true &&
    (engine === 'claude' ? detection.engines[engine]?.authed !== false : detection.engines[engine]?.authed === true)
  ));
  if (!engines.length) throw new Error('No engine is installed and logged in. Install or log in to one, or choose Adjust each setting.');
  return {
    ...(detection.forge && { forge: detection.forge }),
    ...(detection.repo && { repo: detection.repo }),
    ...(detection.baseBranch && { baseBranch: detection.baseBranch }),
    ...(detection.testCommand && { testCommand: detection.testCommand }),
    review: { engines },
    helpers: { engines },
  };
}

function readJsonObject(file, label, allowMissing = false) {
  let data;
  try {
    data = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
  } catch (err) {
    if (allowMissing && err.code === 'ENOENT') return null;
  }
  if (!isObj(data)) throw new Error(label + ' must be a readable JSON object');
  return data;
}

function checkConfig(cfg) {
  const errors = validateConfig(cfg);
  if (errors.length) {
    console.error(errors.join('\n'));
    return 2;
  }
  return 0;
}

function mergeRecommendedConfig(dest, recommendation) {
  const existing = readJsonObject(dest, 'config file', true) || {};
  const cfg = mergeDeep(DEFAULTS, mergeDeep(existing, recommendation));
  const errors = validateConfig(cfg);
  if (errors.length) throw new Error(errors.join('\n'));
  return cfg;
}

function writeRecommended(dest, recommendation) {
  // The sibling file also locks the read/merge/write against other recommendation writers.
  const staged = dest + '.lock';
  let fd;
  try {
    fd = fs.openSync(staged, 'wx', 0o600);
  } catch (err) {
    if (err.code === 'EEXIST') throw new Error('Config write already in progress (' + staged + '). Retry after it finishes. If no setup is running, a crash left it behind: delete that file and retry.');
    throw err;
  }
  try {
    try {
      const updated = mergeRecommendedConfig(dest, recommendation);
      fs.writeFileSync(fd, JSON.stringify(updated, null, 2) + '\n', 'utf8');
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(staged, dest);
  } catch (err) {
    fs.rmSync(staged, { force: true });
    throw err;
  }
  return dest;
}

function guardCommand() {
  const script = path.join(__dirname, 'hooks', 'git-guard.cjs');
  const quoted = process.platform === 'win32'
    ? script.replace(/\\/g, '/')
    : script.replace(/[\\"$`]/g, '\\$&');
  return 'node "' + quoted + '"';
}

function guardSettings(root, { file, event, matcher }) {
  const target = path.join(root, file);
  if ([path.dirname(target), target].some((entry) => fs.lstatSync(entry, { throwIfNoEntry: false })?.isSymbolicLink())) {
    throw new Error(file + ' must be a project-local settings file');
  }
  let settings = {};
  try {
    settings = JSON.parse(fs.readFileSync(target, 'utf8').replace(/^\uFEFF/, ''));
  } catch (error) {
    if (error.code !== 'ENOENT') throw new Error(file + ' must be readable JSON');
  }
  if (!isObj(settings) || (Object.hasOwn(settings, 'hooks') && !isObj(settings.hooks)) ||
      (settings.hooks && Object.hasOwn(settings.hooks, event) && !Array.isArray(settings.hooks[event]))) {
    throw new Error(file + ' must contain a settings object with a hooks.' + event + ' array when present');
  }
  const hooks = settings.hooks ??= {};
  const groups = hooks[event] ??= [];
  const command = guardCommand();
  if (groups.some((group) => Array.isArray(group?.hooks) && group.hooks.some((hook) => (
    hook?.type === 'command' && hook.command === command
  )))) return null;
  groups.push({ matcher, hooks: [{ type: 'command', command }] });
  return { target, file, settings };
}

function writeGuardSettings({ target, file, settings }) {
  const folder = path.dirname(target);
  const staged = path.join(folder, '.parallel-pr-guard-' + randomUUID() + '.tmp');
  let created = false;
  try {
    fs.mkdirSync(folder, { recursive: true });
    const fd = fs.openSync(staged, 'wx', 0o600);
    created = true;
    try {
      fs.writeFileSync(fd, JSON.stringify(settings, null, 2) + '\n');
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(staged, target);
  } catch (error) {
    throw new Error('could not install git guard in ' + file + ' (' + (error.code || 'write failed') + ')');
  } finally {
    if (created) fs.rmSync(staged, { force: true });
  }
}

function installGuard(argv) {
  const { flags, rest } = parseFlags(argv, { tools: 'string' });
  const requested = flags.tools?.split(',').map((tool) => tool.trim());
  if (rest.length || requested?.some((tool) => !Object.hasOwn(GUARD_HOOKS, tool))) {
    throw new Error('usage: config.cjs --install-guard [--tools claude,codex,gemini]');
  }
  const root = mainRoot(process.cwd());
  const tools = [...new Set(requested || Object.keys(GUARD_HOOKS).filter(
    (tool) => engineRun(tool, ['--version'], { timeout: 15000 }).status === 0,
  ))];
  if (!tools.length) {
    console.log('No supported CLI detected for git guard installation.');
    return;
  }
  const identity = process.platform === 'win32' ? root.toLowerCase() : root;
  const lockId = createHash('sha256').update(identity).digest('hex');
  const lock = path.join(os.tmpdir(), 'parallel-pr-guard-' + lockId + '.lock');
  const deadline = Date.now() + 8000;
  for (;;) {
    try {
      if (tryCreateLock(lock, {}, 0)) break;
    } catch (error) {
      throw new Error('could not install git guard (lock: ' + (error.code || 'acquisition failed') + ')');
    }
    if (Date.now() >= deadline) throw new Error('git guard installation is busy. Retry --install-guard.');
    sleepSync(50);
  }
  try {
    const updates = tools.map((tool) => guardSettings(root, GUARD_HOOKS[tool])).filter(Boolean);
    for (const update of updates) writeGuardSettings(update);
    console.log('Git guard configured for ' + tools.join(', ') + '.');
  } finally {
    releaseLock(lock);
  }
}

function main(argv) {
  if (argv[0] === '--install-guard') {
    try {
      installGuard(argv.slice(1));
      return 0;
    } catch (e) {
      console.error(e.message);
      return 2;
    }
  }
  if (argv[0] === '--recommended' || argv[0] === '--validate') {
    try {
      if (argv[0] === '--validate') {
        if (argv.length !== 2 || argv[1].startsWith('--')) throw new Error('usage: config.cjs --validate <file.json>');
        return checkConfig(mergeDeep(DEFAULTS, readJsonObject(argv[1], 'config file')));
      }
      const { flags, rest } = parseFlags(argv.slice(1), { dir: 'string', detect: 'string', write: 'bool' });
      if (rest.length || flags.dir?.startsWith('--') || flags.detect?.startsWith('--')) {
        throw new Error('usage: config.cjs --recommended [--write] [--dir <path>] [--detect <file.json>]');
      }
      const cwd = path.resolve(flags.dir || process.cwd());
      const detection = flags.detect
        ? readJsonObject(flags.detect, 'detection file')
        : require('./detect.cjs').detect(cwd);
      const recommendation = recommendedSettings(detection);
      const dest = path.join(repoRoot(cwd), CONFIG_FILE);
      if (flags.write) {
        console.log(writeRecommended(dest, recommendation));
      } else {
        console.log(JSON.stringify(mergeRecommendedConfig(dest, recommendation), null, 2));
      }
      return 0;
    } catch (e) {
      console.error(e.message);
      return 2;
    }
  }
  let flags;
  try {
    flags = parseFlags(argv, { dir: 'string' }).flags;
  } catch (e) {
    console.error(e.message);
    return 2;
  }
  try {
    const cfg = loadConfig(repoRoot(path.resolve(flags.dir || process.cwd())));
    console.log(JSON.stringify(cfg, null, 2));
    return 0;
  } catch (e) {
    console.error(e.message);
    return 2;
  }
}

module.exports = { CONFIG_FILE, DEFAULTS, mergeDeep, validateConfig, repoRoot, mainRoot, loadConfig, loadConfigOrDefaults, resolveWorktreeDir };

if (require.main === module) process.exit(main(process.argv.slice(2)));
