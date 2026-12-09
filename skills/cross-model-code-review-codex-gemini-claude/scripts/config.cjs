'use strict';
// Reads, validates and writes engine-switch configuration.
// Global config: ~/.engine-switch/config.json (overridable via ENGINE_SWITCH_HOME).
// Optional project override: <cwd>/.engine-switch.json.
const fs = require('fs');
const os = require('os');
const path = require('path');

const KNOWN_ENGINES = ['codex', 'gemini', 'claude'];
const KNOWN_EFFORTS = ['low', 'medium', 'high'];
const KNOWN_GEMINI_CLIS = ['gemini', 'agy'];
const KNOWN_SWITCH_MODES = ['percent-or-error', 'error-only'];
const KNOWN_CHAT_MODES = ['opt-in', 'all-chats'];

const DEFAULTS = {
  version: 1,
  engines: ['codex', 'gemini', 'claude'],
  defaults: {
    helper: 'claude',
    reviewer: 'codex',
  },
  newChatsMode: 'opt-in',
  fallback: ['codex', 'claude'],
  switchOn: {
    mode: 'percent-or-error',
    maxWindowPct: 90,
    maxWeekPct: 80,
    stopMidRun: true,
    ceilingValidMinutes: 30,
  },
  codex: {
    model: '<latest>',
    effort: 'medium',
    maxConcurrent: 2,
    sharedAccount: false,
    sharePct: 100,
  },
  gemini: {
    cli: 'gemini',
    model: '<latest>',
    maxConcurrent: 1,
    sharedAccount: false,
    sharePct: 100,
  },
  review: {
    order: ['codex', 'gemini', 'claude'],
    maxConcurrent: 3,
    maxFixFiles: 5,
    maxFixLines: 80,
    // One-pass review: the reviewer fixes and approves; BLOCK only with an OWNER-QUESTION line. 0 = no BLOCK ceiling.
    singlePass: true,
    blockCeiling: 0,
    timeoutMinutes: 60,
    auditLog: '~/.engine-switch/review-history.jsonl',
    claude: {
      model: 'sonnet',
      effort: 'medium',
    },
  },
  guard: {
    allowAgents: [],
    toolExceptions: [],
    auditLog: '~/.engine-switch/claude-exceptions.jsonl',
  },
};

function engineHome(home) {
  return home || process.env.ENGINE_SWITCH_HOME || path.join(os.homedir(), '.engine-switch');
}

function isObj(x) {
  return Boolean(x) && typeof x === 'object' && !Array.isArray(x);
}

// Objects merge key by key; arrays and scalars from extra replace base.
function mergeDeep(base, extra) {
  const out = Array.isArray(base) ? base.slice() : { ...base };
  for (const k of Object.keys(extra || {})) {
    if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
    if (isObj(extra[k]) && isObj(base[k])) out[k] = mergeDeep(base[k], extra[k]);
    else out[k] = extra[k];
  }
  return out;
}

function isPct(n) {
  return typeof n === 'number' && Number.isFinite(n) && n >= 0 && n <= 100;
}

function isSafeModel(m) {
  return typeof m === 'string' && (m === '<latest>' || /^[\w][\w.:\/ -]*$/.test(m));
}

// PURE. Returns an array of validation error strings (empty = valid).
function validateConfig(cfg) {
  const errors = [];
  if (!isObj(cfg)) return ['config must be an object'];
  if (cfg.version !== 1) errors.push('version must be 1');

  if (!Array.isArray(cfg.engines) || cfg.engines.length === 0 || cfg.engines.some((e) => !KNOWN_ENGINES.includes(e))) {
    errors.push('engines must be a non-empty list of codex, gemini, claude');
  }

  const d = cfg.defaults || {};
  if (!KNOWN_ENGINES.includes(d.helper)) errors.push('defaults.helper must be codex, gemini or claude');
  if (!KNOWN_ENGINES.includes(d.reviewer)) errors.push('defaults.reviewer must be codex, gemini or claude');
  if (!KNOWN_CHAT_MODES.includes(cfg.newChatsMode)) errors.push('newChatsMode must be opt-in or all-chats');

  if (!Array.isArray(cfg.fallback) || cfg.fallback.length === 0 || cfg.fallback.some((e) => !KNOWN_ENGINES.includes(e))) {
    errors.push('fallback must be a non-empty list of codex, gemini, claude');
  }

  const sw = cfg.switchOn || {};
  if (!KNOWN_SWITCH_MODES.includes(sw.mode)) errors.push('switchOn.mode must be percent-or-error or error-only');
  if (!isPct(sw.maxWindowPct)) errors.push('switchOn.maxWindowPct must be a number between 0 and 100');
  if (!isPct(sw.maxWeekPct)) errors.push('switchOn.maxWeekPct must be a number between 0 and 100');
  if (typeof sw.stopMidRun !== 'boolean') errors.push('switchOn.stopMidRun must be a boolean');
  if (typeof sw.ceilingValidMinutes !== 'number' || !Number.isFinite(sw.ceilingValidMinutes * 60_000) || sw.ceilingValidMinutes <= 0) {
    errors.push('switchOn.ceilingValidMinutes must be a positive number');
  }

  const cx = cfg.codex || {};
  if (!isSafeModel(cx.model)) errors.push('codex.model must be a safe non-empty model name');
  if (!KNOWN_EFFORTS.includes(cx.effort)) errors.push('codex.effort must be low, medium or high');
  if (!Number.isSafeInteger(cx.maxConcurrent) || cx.maxConcurrent < 1) errors.push('codex.maxConcurrent must be an integer >= 1');
  if (typeof cx.sharedAccount !== 'boolean') errors.push('codex.sharedAccount must be a boolean');
  if (typeof cx.sharePct !== 'number' || !Number.isFinite(cx.sharePct) || cx.sharePct < 1 || cx.sharePct > 100) {
    errors.push('codex.sharePct must be a number between 1 and 100');
  }
  if (cx.accounts !== undefined) {
    if (!Array.isArray(cx.accounts)) {
      errors.push('codex.accounts must be a list');
    } else {
      const names = new Set();
      const homes = new Set();
      for (const [i, account] of cx.accounts.entries()) {
        const key = 'codex.accounts[' + i + ']';
        if (!isObj(account)) {
          errors.push(key + ' must be an object');
          continue;
        }
        if (typeof account.name !== 'string' || !/^[a-z0-9-]{1,32}$/.test(account.name)) {
          errors.push(key + '.name must match ^[a-z0-9-]{1,32}$');
        } else if (names.has(account.name)) {
          errors.push(key + '.name must be unique');
        }
        names.add(account.name);
        const home = account.home;
        if (typeof home !== 'string' || home.includes('\0') || !path.isAbsolute(home) ||
            (process.platform === 'win32' && path.parse(home).root.length === 1)) {
          errors.push(key + '.home must be an absolute path');
        } else {
          const resolved = path.resolve(home);
          const homeKey = process.platform === 'win32' ? resolved.toLowerCase() : resolved;
          if (homes.has(homeKey)) errors.push(key + '.home must be unique');
          homes.add(homeKey);
        }
      }
    }
  }

  const gm = cfg.gemini || {};
  if (!KNOWN_GEMINI_CLIS.includes(gm.cli)) errors.push('gemini.cli must be gemini or agy');
  if (gm.effort !== undefined && (gm.cli !== 'agy' || !KNOWN_EFFORTS.includes(gm.effort))) errors.push('gemini.effort requires agy and must be low, medium or high');
  if (!isSafeModel(gm.model)) errors.push('gemini.model must be a safe non-empty model name');
  if (!Number.isSafeInteger(gm.maxConcurrent) || gm.maxConcurrent < 1) errors.push('gemini.maxConcurrent must be an integer >= 1');
  if (typeof gm.sharedAccount !== 'boolean') errors.push('gemini.sharedAccount must be a boolean');
  if (typeof gm.sharePct !== 'number' || !Number.isFinite(gm.sharePct) || gm.sharePct < 1 || gm.sharePct > 100) {
    errors.push('gemini.sharePct must be a number between 1 and 100');
  }

  if (Object.hasOwn(cfg, 'forge') && !['github', 'gitlab'].includes(cfg.forge)) errors.push('forge must be github or gitlab');
  const rv = cfg.review || {};
  if (!Array.isArray(rv.order) || rv.order.length === 0 || rv.order.some((e) => !KNOWN_ENGINES.includes(e))) {
    errors.push('review.order must be a non-empty list of codex, gemini, claude');
  }
  if (!Number.isSafeInteger(rv.maxConcurrent) || rv.maxConcurrent < 1) errors.push('review.maxConcurrent must be an integer >= 1');
  for (const key of ['maxFixFiles', 'maxFixLines']) {
    if (!Number.isSafeInteger(rv[key]) || rv[key] < 0) errors.push('review.' + key + ' must be a non-negative integer');
  }
  if (rv.singlePass !== undefined && typeof rv.singlePass !== "boolean") errors.push("review.singlePass must be true or false");
  if (rv.blockCeiling !== undefined && (!Number.isSafeInteger(rv.blockCeiling) || rv.blockCeiling < 0)) errors.push("review.blockCeiling must be a non-negative integer (0 = no ceiling)");
  if (typeof rv.timeoutMinutes !== 'number' || !Number.isFinite(rv.timeoutMinutes) || rv.timeoutMinutes <= 0 || rv.timeoutMinutes * 60_000 > 2_147_483_647) {
    errors.push('review.timeoutMinutes must fit in a positive Node timer');
  }
  for (const engine of KNOWN_ENGINES) {
    const limit = rv[engine]?.maxConcurrent;
    if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 1)) {
      errors.push('review.' + engine + '.maxConcurrent must be an integer >= 1');
    }
  }
  if (rv.auditLog !== undefined && (typeof rv.auditLog !== 'string' || !rv.auditLog.trim())) {
    errors.push('review.auditLog must be a non-empty path');
  }
  const rc = rv.claude || {};
  if (!isSafeModel(rc.model)) errors.push('review.claude.model must be a safe non-empty model name');
  if (!KNOWN_EFFORTS.includes(rc.effort)) errors.push('review.claude.effort must be low, medium or high');

  const g = cfg.guard || {};
  if (!Array.isArray(g.allowAgents) || g.allowAgents.some((a) => typeof a !== 'string' || !/^[a-z0-9_.:-]+$/i.test(a.trim()))) {
    errors.push('guard.allowAgents must be a list of non-empty agent names');
  }
  if (!Array.isArray(g.toolExceptions) || g.toolExceptions.some((t) => typeof t !== 'string' || !/^[a-z0-9_.: -]+$/i.test(t.trim()))) {
    errors.push('guard.toolExceptions must be a list of exact tool names');
  }
  if (typeof g.auditLog !== 'string' || !g.auditLog.trim()) {
    errors.push('guard.auditLog must be a non-empty path');
  }

  return errors;
}

function readConfigFile(file, label = 'config') {
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }
  let cfg;
  try { cfg = JSON.parse(raw.replace(/^\uFEFF/, '')); } catch (_) {}
  if (!isObj(cfg)) throw Object.assign(new Error(label + ' must be a JSON object'), { code: 'BADCONFIG' });
  return cfg;
}

function assertValidConfig(cfg) {
  const errors = validateConfig(cfg);
  if (errors.length) throw Object.assign(new Error('invalid config: ' + errors.join('; ')), { code: 'BADCONFIG' });
  return cfg;
}

function globalConfigPath(home) {
  return path.join(engineHome(home), 'config.json');
}

function loadConfig(cwd, home) {
  let cfg = mergeDeep(DEFAULTS, {});
  const globalUser = readConfigFile(globalConfigPath(home));
  if (globalUser) cfg = mergeDeep(cfg, globalUser);
  if (cwd) {
    const projectUser = readConfigFile(path.join(cwd, '.engine-switch.json'));
    if (projectUser) {
      // Only the user config may select a CLI home, which can contain credentials and executable settings.
      if (isObj(projectUser.codex)) delete projectUser.codex.accounts;
      cfg = mergeDeep(cfg, projectUser);
    }
  }
  return assertValidConfig(cfg);
}

// Explicit homes use their own saved login. Keep inherited auth and home for legacy runs.
function codexAccountEnv(env, account) {
  if (!account) return env;
  const excluded = new Set(['CODEX_HOME', 'CODEX_API_KEY', 'OPENAI_API_KEY', 'CODEX_ACCESS_TOKEN']);
  const childEnv = Object.fromEntries(Object.entries(env).filter(([key]) => !excluded.has(key.toUpperCase())));
  childEnv.CODEX_HOME = account.home;
  return childEnv;
}

function writeConfig(rawCfg, filePath, home) {
  if (!isObj(rawCfg)) throw Object.assign(new Error('config must be an object'), { code: 'BADCONFIG' });
  const cfg = assertValidConfig(mergeDeep(DEFAULTS, rawCfg));
  const dest = filePath || globalConfigPath(home);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.writeFileSync(dest, JSON.stringify(cfg, null, 2) + '\n', 'utf8');
  return dest;
}

function resolveAuditLogPath(auditLog, home) {
  const base = engineHome(home);
  const raw = String(auditLog || DEFAULTS.guard.auditLog);
  if (raw.startsWith('~/.engine-switch/') || raw.startsWith('~/.engine-switch\\')) {
    return path.join(base, raw.slice('~/.engine-switch/'.length));
  }
  if (raw.startsWith('~/') || raw.startsWith('~\\')) {
    return path.join(os.homedir(), raw.slice(2));
  }
  return path.resolve(raw);
}

function recommendedSettings(detection) {
  if (!isObj(detection?.engines)) throw new Error('detection JSON must include engines');
  const available = (name) => detection.engines[name]?.installed === true &&
    (name === 'claude' ? detection.engines[name]?.authed !== false : detection.engines[name]?.authed === true);
  const geminiCli = KNOWN_GEMINI_CLIS.find(available);
  const engines = DEFAULTS.engines.filter((engine) => engine === 'gemini' ? geminiCli : available(engine));
  if (!engines.length) throw new Error('No engine is installed and logged in. Install or log in to one, or choose Adjust each setting.');
  const fallback = DEFAULTS.fallback.filter((engine) => engines.includes(engine));
  const preferred = (engine) => engines.includes(engine) ? engine : engines[0];
  return {
    engines,
    defaults: { helper: preferred(DEFAULTS.defaults.helper), reviewer: preferred(DEFAULTS.defaults.reviewer) },
    fallback: fallback.length ? fallback : engines,
    review: { order: DEFAULTS.review.order.filter((engine) => engines.includes(engine)) },
    ...(geminiCli && { gemini: { cli: geminiCli } }),
  };
}

function mergeRecommendedConfig(dest, recommendation) {
  const existing = readConfigFile(dest) || {};
  return assertValidConfig(mergeDeep(DEFAULTS, mergeDeep(existing, recommendation)));
}

function writeRecommended(dest, recommendation) {
  fs.mkdirSync(path.dirname(dest), { recursive: true });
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

function main(argv) {
  const args = argv || [];
  if (args[0] === '--recommended') {
    const options = args.slice(1);
    const writeIndex = options.indexOf('--write');
    const write = writeIndex !== -1;
    if (write) options.splice(writeIndex, 1);
    const fromFile = options.length === 2 && options[0] === '--detect' && !options[1].startsWith('--');
    if (!fromFile && options.length) throw new Error('usage: config.cjs --recommended [--write] [--detect <file.json>]');
    const detection = fromFile ? readConfigFile(options[1], 'detection file') : require('./detect.cjs').detect();
    if (!detection) throw new Error('detection file not found');
    const recommendation = recommendedSettings(detection);
    const dest = path.resolve(globalConfigPath());
    if (write) {
      console.log(writeRecommended(dest, recommendation));
    } else {
      const cfg = mergeRecommendedConfig(dest, recommendation);
      // The recommendation is per clone. A global write must not pin other clones to its forge.
      if (detection.forge && !cfg.forge) cfg.forge = detection.forge;
      console.log(JSON.stringify(assertValidConfig(cfg), null, 2));
    }
    return 0;
  }
  if (args[0] === '--validate' && args[1]) {
    const raw = readConfigFile(args[1]);
    if (!raw) throw new Error('config file not found');
    const cfg = mergeDeep(DEFAULTS, raw);
    const errors = validateConfig(cfg);
    if (errors.length) {
      console.error(errors.join('\n'));
      return 2;
    }
    console.log(JSON.stringify(cfg, null, 2));
    return 0;
  }
  if (args[0] === '--write' && args[1]) {
    const raw = JSON.parse(args[1]);
    const dest = writeConfig(raw);
    console.log(dest);
    return 0;
  }
  console.log(JSON.stringify(loadConfig(process.cwd()), null, 2));
  return 0;
}

module.exports = {
  KNOWN_ENGINES,
  KNOWN_EFFORTS,
  KNOWN_GEMINI_CLIS,
  KNOWN_SWITCH_MODES,
  KNOWN_CHAT_MODES,
  DEFAULTS,
  engineHome,
  mergeDeep,
  validateConfig,
  loadConfig,
  codexAccountEnv,
  writeConfig,
  globalConfigPath,
  resolveAuditLogPath,
};

if (require.main === module) {
  try {
    process.exit(main(process.argv.slice(2)));
  } catch (e) {
    console.error(e.message);
    process.exit(2);
  }
}
