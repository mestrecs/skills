'use strict';
// Run a helper task via Codex CLI in a worktree/folder with quota ceiling checks and a mid-run watchdog.
// Usage:
//   node run-codex.cjs <dir> <request.md> <answer.txt> [--deliver] [--model <m>] [--effort <e>]
//   node run-codex.cjs --quota-only
// Exit 3: at quota ceiling (before start, mid-run via watchdog, or quota error in output) + writes ceiling marker.
const cp = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnCli, killTree, onceDone, reserveHelper } = require('./cli-process.cjs');
const { engineHome, loadConfig, codexAccountEnv } = require('./config.cjs');
const {
  readQuotaFile, checkQuota, markCeiling, looksLikeQuotaError, codexQuotaKey,
  codexAccountAtCeiling, recordCodexExhaustion, CODEX_ACCOUNTS_EXHAUSTED,
} = require('./ceiling.cjs');

const WATCHDOG_INTERVAL_MS = 60 * 1000;
const HARD_LIMIT_MS = 60 * 60 * 1000;

const { buildHelperPrompt } = require('./helper-prompt.cjs');

// PURE.
function parseArgs(argv) {
  const args = Array.from(argv || []);
  const out = { quotaOnly: false, deliver: false, model: null, effort: null, positional: [] };
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--quota-only') out.quotaOnly = true;
    else if (a === '--deliver') out.deliver = true;
    else if (a === '--model' && i + 1 < args.length) out.model = args[++i];
    else if (a === '--effort' && i + 1 < args.length) out.effort = args[++i];
    else out.positional.push(a);
  }
  return out;
}

// PURE. Build Codex CLI argument array.
function buildCodexArgs(opts) {
  const base = ['exec'];
  if (!opts.isRepo || opts.deliver) base.push('--skip-git-repo-check');
  if (opts.deliver) {
    base.push('-s', 'danger-full-access');
  } else {
    base.push('-s', 'workspace-write', '-c', 'sandbox_workspace_write.network_access=false');
    if (opts.gitCommonDir) {
      base.push('--add-dir', opts.gitCommonDir);
    }
  }
  if (opts.model && opts.model !== '<latest>') base.push('-m', opts.model);
  if (opts.effort) base.push('-c', 'model_reasoning_effort=' + JSON.stringify(opts.effort));
  base.push('-C', opts.dir, '-o', opts.answerFile, '-');
  return base;
}

function detectGitCommonDir(dir) {
  try {
    const r = cp.spawnSync('git', ['-C', dir, 'rev-parse', '--path-format=absolute', '--git-common-dir'], {
      encoding: 'utf8',
      windowsHide: true,
    });
    if (r.status !== 0) return { isRepo: false, gitCommonDir: '' };
    return { isRepo: true, gitCommonDir: String(r.stdout || '').trim().replace(/\\/g, '/') };
  } catch (_) {
    return { isRepo: false, gitCommonDir: '' };
  }
}

function checkCodexCeiling(cfg, account) {
  const quota = readQuotaFile(codexQuotaKey(account));
  const reason = checkQuota(quota, cfg.switchOn, cfg.codex);
  return { quota, reason };
}

function report(result, code) {
  console.log(JSON.stringify({ engine: 'codex', ...result }));
  return code;
}

function reportCeiling(result, error) {
  if (error) {
    console.error(error);
    return 1;
  }
  return report({ ok: false, atCeiling: true, ...result }, 3);
}

async function main() {
  const parsed = parseArgs(process.argv.slice(2));
  const dirArg = parsed.positional[0];
  const cfg = loadConfig(dirArg ? path.resolve(dirArg) : process.cwd());
  const accounts = cfg.codex.accounts || [];
  const initial = accounts.length ? null : checkCodexCeiling(cfg);

  if (parsed.quotaOnly) {
    if (accounts.length) {
      const account = accounts.find((entry) => !codexAccountAtCeiling(entry, cfg));
      if (!account) return reportCeiling({ reason: CODEX_ACCOUNTS_EXHAUSTED }, recordCodexExhaustion(cfg));
      return report({ ok: true, atCeiling: false, account: account.name, quota: checkCodexCeiling(cfg, account).quota }, 0);
    }
    if (initial.reason) {
      const marked = markCeiling('codex', initial.reason);
      return reportCeiling(initial, marked ? null : 'could not write quota ceiling marker');
    }
    return report({ ok: true, atCeiling: false, quota: initial.quota }, 0);
  }

  if (parsed.positional.length < 3) {
    console.error('usage: run-codex.cjs <dir> <request.md> <answer.txt> [--deliver] [--model <m>] [--effort <e>]');
    return 2;
  }

  const dir = path.resolve(parsed.positional[0]);
  const requestFile = path.resolve(parsed.positional[1]);
  const answerFile = path.resolve(parsed.positional[2]);

  if (!fs.existsSync(dir) || !fs.existsSync(requestFile)) {
    console.error('directory or request file not found');
    return 2;
  }

  if (initial?.reason) {
    const marked = markCeiling('codex', initial.reason);
    return reportCeiling({ reason: initial.reason }, marked ? null : 'could not write quota ceiling marker');
  }

  const request = fs.readFileSync(requestFile, 'utf8');
  const resume = accounts.length
    ? '\n\nCheck for work already completed in this folder and verify delivery steps before repeating them.'
    : '';
  const prompt = buildHelperPrompt(request + resume, dir);
  const gitInfo = detectGitCommonDir(dir);
  const model = parsed.model || (cfg.codex && cfg.codex.model) || '<latest>';
  const effort = parsed.effort || (cfg.codex && cfg.codex.effort) || 'medium';
  let release;
  try {
    for (const account of accounts.length ? accounts : [null]) {
      if (account && codexAccountAtCeiling(account, cfg)) continue;
      release ||= reserveHelper(path.join(engineHome(), 'helper-slots', 'codex'), cfg.codex.maxConcurrent);
      if (account) console.error('[codex] trying account ' + account.name);
      const { answer, ceilingReason, ...result } = await runAttempt(cfg, account, {
        dir, prompt, deliver: parsed.deliver, model, effort, ...gitInfo,
      });
      if (account) result.account = account.name;
      if (ceilingReason) {
        if (!markCeiling(codexQuotaKey(account), ceilingReason)) {
          console.error('could not write quota ceiling marker');
          return 1;
        }
        if (!account) return reportCeiling(result);
        continue;
      }
      if (result.ok) {
        fs.mkdirSync(path.dirname(answerFile), { recursive: true });
        fs.writeFileSync(answerFile, answer, 'utf8');
      }
      return report(result, result.ok ? 0 : 1);
    }
    return reportCeiling({ reason: CODEX_ACCOUNTS_EXHAUSTED }, recordCodexExhaustion(cfg));
  } finally {
    release?.();
  }
}

async function runAttempt(cfg, account, opts) {
  const stageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'es-codex-'));
  const answerFile = path.join(stageDir, 'answer.txt');
  const startedAt = Date.now();
  try {
    const child = spawnCli(process.env.ENGINE_SWITCH_BIN_CODEX || 'codex', buildCodexArgs({ ...opts, answerFile }), {
      cwd: opts.dir,
      env: account ? codexAccountEnv(process.env, account) : undefined,
    });
    return await waitForAttempt(child, cfg, account, opts.prompt, answerFile, startedAt);
  } finally {
    try { fs.rmSync(stageDir, { recursive: true, force: true }); } catch (_) {}
  }
}

function waitForAttempt(child, cfg, account, prompt, answerFile, startedAt) {
  let stderr = '';
  child.stdout.resume();
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (d) => { stderr = (stderr + d).slice(-16384); });
  child.stdin.on('error', () => {});
  child.stdin.end(prompt);

  let stoppedReason = null;
  let stoppedKind = null;
  const watchdogMs = Number(process.env.ENGINE_SWITCH_WATCHDOG_MS) || WATCHDOG_INTERVAL_MS;
  const timeoutMs = Number(process.env.ENGINE_SWITCH_TIMEOUT_MS) || HARD_LIMIT_MS;

  const watchdog = setInterval(() => {
    if (cfg.switchOn && cfg.switchOn.stopMidRun === false) return;
    const nowCheck = checkCodexCeiling(cfg, account);
    if (nowCheck.reason && !stoppedReason) {
      stoppedReason = 'MID-RUN CEILING: ' + nowCheck.reason;
      stoppedKind = 'ceiling';
      killTree(child);
    }
  }, watchdogMs);

  const hardTimer = setTimeout(() => {
    if (!stoppedReason) {
      stoppedReason = 'exceeded 60 minute hard limit';
      stoppedKind = 'timeout';
      killTree(child);
    }
  }, timeoutMs);

  return new Promise((resolve) => {
    let spawnError;
    child.once('error', (err) => { spawnError = err; });
    onceDone(child, (status) => {
      clearInterval(watchdog);
      clearTimeout(hardTimer);
      if (spawnError) {
        resolve({ ok: false, reason: String(spawnError.message || spawnError) });
        return;
      }
      const seconds = Math.round((Date.now() - startedAt) / 1000);
      if (stoppedKind === 'ceiling') {
        resolve({ stoppedMidRun: true, seconds, reason: stoppedReason, ceilingReason: stoppedReason });
        return;
      }
      if (stoppedKind === 'timeout') {
        resolve({ ok: false, timedOut: true, seconds, reason: stoppedReason });
        return;
      }

      let answer = '';
      try { answer = fs.readFileSync(answerFile, 'utf8'); } catch (_) {}
      const exitCode = status;
      if ((status !== 0 || !answer.trim()) && looksLikeQuotaError(stderr)) {
        resolve({ quotaError: true, exitCode, seconds, ceilingReason: 'quota or rate-limit error in codex output' });
        return;
      }
      resolve({ ok: status === 0 && Boolean(answer.trim()), answer, exitCode, seconds });
    });
  });
}

module.exports = {
  WATCHDOG_INTERVAL_MS,
  HARD_LIMIT_MS,
  parseArgs,
  buildCodexArgs,
  detectGitCommonDir,
  checkCodexCeiling,
};

if (require.main === module) {
  main()
    .then((code) => { process.exitCode = code; })
    .catch((err) => {
      console.error(err.message);
      process.exitCode = 1;
    });
}
