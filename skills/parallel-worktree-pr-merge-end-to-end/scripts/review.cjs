'use strict';
// Review by a model that did not write the change. The reviewer may also commit fixes.
//   node review.cjs --pr <n> [--dir <worktree>] [--engine <name>] [--max-wait <seconds>] [--separated "<what left the change>"]
// Writes reviews/REVIEW-PR<n>.md on the PR branch:
//   line 1  VERDICT: APPROVE | BLOCK
//   line 2  REVIEWED-HEAD: <sha of the code that was reviewed, after any fixes>
// Exit: 0 review written, 2 usage error, 3 no engine or usable verdict, 6 separation required.
const fs = require('fs');
const path = require('path');
const common = require('./common.cjs');
const { blockCeiling, separationMessage, separationRequired, singlePassEnabled, verdictAcceptable, ownerQuestion, parseSeparation, reviewHistory, roundInstructions, followUpRange } = require('./review-round.cjs');
const { loadConfig, repoRoot } = require('./config.cjs');
const { createForge } = require('./forge.cjs');

// ---------- pure decisions ----------

// PURE. "src/auth/**" style globs -> RegExp over forward-slash paths.
function globToRegExp(glob) {
  let re = '';
  const g = String(glob).replace(/\\/g, '/');
  for (let i = 0; i < g.length; i++) {
    const c = g[i];
    if (c === '*') {
      if (g[i + 1] === '*') {
        if (g[i + 2] === '/') { re += '(?:.*/)?'; i += 2; } else { re += '.*'; i += 1; }
      } else re += '[^/]*';
    } else if (c === '?') re += '[^/]';
    else re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp('^' + re + '$');
}

function normPath(p) {
  return String(p).replace(/\\/g, '/').replace(/^\.\//, '');
}

// PURE. Does this set of changed files need a review by another model?
function needsReview(reviewCfg, files) {
  const list = files.map(normPath).filter(Boolean);
  if (reviewCfg.requiredFor === 'never') return false;
  if (list.length === 0) return false;
  if (reviewCfg.requiredFor === 'always') return true;
  const res = (reviewCfg.criticalPaths || []).map(globToRegExp);
  return list.some((f) => res.some((r) => r.test(f)));
}

// PURE. quota = {windowPct, weekPct} | null (unreadable). Claude manages its own limits.
function engineAllowed(name, engCfg, quota) {
  if (name === 'claude') return { ok: true, solo: false };
  const solo = !!(engCfg && engCfg.sharedAccount) || !quota;
  if (!quota) return { ok: true, solo: true };
  const win = engCfg.maxWindowPct === undefined ? 90 : engCfg.maxWindowPct;
  const week = engCfg.maxWeekPct === undefined ? 80 : engCfg.maxWeekPct;
  if (quota.windowPct > win || quota.weekPct > week) return { ok: false, solo };
  return { ok: true, solo };
}

// PURE. First engine in order that is installed and inside its quota. solo = only one at a time.
function pickEngine(cfgReview, available, quotas, skip) {
  for (const name of cfgReview.engines) {
    if ((skip || []).includes(name)) continue;
    if (!available[name]) continue;
    const a = engineAllowed(name, cfgReview[name], quotas[name] || null);
    if (a.ok) return { engine: name, solo: a.solo };
  }
  return null;
}

// PURE. Any BLOCK line wins over APPROVE. No verdict line = null.
function parseVerdict(text) {
  const found = [];
  const re = /^\s*\**VERDICT:\s*(APPROVE|BLOCK)\**\s*$/gim;
  let m;
  while ((m = re.exec(String(text)))) found.push(m[1].toUpperCase());
  if (!found.length) return null;
  return found.includes('BLOCK') ? 'BLOCK' : 'APPROVE';
}

// PURE
function formatReviewFile(verdict, head, body) {
  const cleaned = String(body).split(/\r?\n/).filter((l) => !/^\s*\**VERDICT:/i.test(l)).join('\n').trim();
  return 'VERDICT: ' + verdict + '\nREVIEWED-HEAD: ' + head + '\n\n' + cleaned + '\n';
}

// PURE
function parseReviewFile(text) {
  const lines = String(text).split(/\r?\n/);
  const v = /^VERDICT: (APPROVE|BLOCK)$/.exec(lines[0] || '');
  const h = /^REVIEWED-HEAD: ([0-9a-f]{7,64})$/.exec(lines[1] || '');
  if (!v || !h) return null;
  return { verdict: v[1], head: h[1] };
}

// PURE. May this review file open the merge gate for the current head?
//   headIsDescendant : REVIEWED-HEAD is an ancestor of (or equal to) the current head
//   filesSinceReview : files changed between REVIEWED-HEAD and the current head
//   baseMovedFiles   : files changed on the base branch since the review (merged in, not our code)
//   sameNetDiff      : optional, (file) => boolean. True when the PR's own net change in that file is the same
//                      now as when it was reviewed. A file that the base also changed is excused only then, so a
//                      merge that resolved a conflict by hand in a PR file asks for a new review. A throw or any
//                      value other than true counts as changed (fail closed). Absent: every moved file is excused.
//   conflictResolved : optional, (file) => boolean. True when a merge since the review resolved a conflict in that
//                      file, by hand or automatically; such a file is never excused. A throw or any value other
//                      than false counts as resolved (fail closed).
function gateReviewOk(fileText, ctx) {
  const rv = parseReviewFile(fileText);
  if (!rv) return { ok: false, reason: 'review file missing or malformed' };
  if (rv.verdict !== 'APPROVE') return { ok: false, reason: 'review verdict is ' + rv.verdict };
  if (!ctx.headIsDescendant) return { ok: false, reason: 'reviewed head is not part of this branch' };
  const moved = new Set(ctx.baseMovedFiles.map(normPath));
  const excused = (f) => {
    if (!moved.has(f)) return false;
    // A merge that resolved a conflict in this file (automatically or by hand) is never excused, however the net
    // change looks: where the PR's lines landed is part of what a reviewer has to see. Fail closed.
    if (typeof ctx.conflictResolved === 'function') {
      try { if (ctx.conflictResolved(f) !== false) return false; } catch (_) { return false; }
    }
    if (typeof ctx.sameNetDiff !== 'function') return true;
    try { return ctx.sameNetDiff(f) === true; } catch (_) { return false; }
  };
  const own = ctx.filesSinceReview.map(normPath).filter((f) => !f.startsWith('reviews/') && !excused(f));
  if (own.length) return { ok: false, reason: 'code changed after the review: ' + own.slice(0, 5).join(', ') };
  return { ok: true, reason: 'approved' };
}

// PURE. What a diff changes, without where it sits: only the added and removed lines of a zero-context
// diff, with headers and hunk positions dropped. Two diffs of one file with the same signature make the
// same change even when the base moved the surrounding lines.
function netDiffSignature(diffText) {
  const lines = String(diffText).split(/\r?\n/);
  const first = lines.findIndex((l) => l.startsWith('@@'));
  if (first < 0) return '';
  return lines.slice(first)
    .filter((l) => l.startsWith('+') || l.startsWith('-'))
    .join('\n');
}

// PURE. Names of functions touched by a unified diff, to look for their callers.
function extractSymbols(diff) {
  const names = new Set();
  const pats = [
    /^\+\s*(?:export\s+)?(?:async\s+)?function\s+([A-Za-z_$][\w$]*)/,
    /^\+\s*(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?(?:\(|function)/,
    /^\+\s*(?:async\s+)?def\s+([A-Za-z_]\w*)/,
    /^\+\s*func\s+(?:\([^)]*\)\s*)?([A-Za-z_]\w*)/,
    /^\+\s*(?:pub\s+)?fn\s+([A-Za-z_]\w*)/,
  ];
  for (const line of String(diff).split(/\r?\n/)) {
    for (const p of pats) {
      const m = p.exec(line);
      if (m && m[1].length > 2) names.add(m[1]);
    }
  }
  return Array.from(names).slice(0, 20);
}

// PURE
function buildPrompt(p) {
  const maxDiff = 200000;
  const diff = p.diff.length > maxDiff ? p.diff.slice(0, maxDiff) + '\n[diff truncated; read the rest with git]' : p.diff;
  return [
    'You are reviewing pull request #' + p.number + ' as an independent reviewer. You did not write this change.',
    'Look for: wrong behaviour, missed edge cases, broken callers, security problems, missing or weak tests, data loss.',
    'You are inside the PR branch checkout. You may read any file and run read-only commands.',
    'If you find a clear defect that you can fix safely, fix it and commit on this branch (small commit, only the files you changed, never use --no-verify). Do not push.',
    'Do not rewrite style or refactor beyond the defect.',
    p.singlePass
      ? 'End your answer with exactly one final line: "VERDICT: APPROVE" (nothing blocking remains after your fixes) or "VERDICT: BLOCK" (only for a decision that belongs to the project owner, with an OWNER-QUESTION line). Explain each problem with file and line before that line.'
      : 'End your answer with exactly one final line: "VERDICT: APPROVE" (no blocking problem remains) or "VERDICT: BLOCK" (a problem remains that the author must resolve). Explain each problem with file and line before that line.',
    '',
    '## Title', p.title, '',
    '## Description', p.body || '(empty)', '',
    ...roundInstructions(p.previous, p.separated, p.base, p.head, { singlePass: p.singlePass, range: p.range, baseLeftOut: p.baseLeftOut }), '',
    '## Callers of changed functions (git grep)', p.callers || '(none found)', '',
    '## Diff', diff,
  ].join('\n');
}

// PURE. How to start each engine. Prompt always goes through stdin.
function engineCommand(name, engCfg) {
  const model = engCfg && engCfg.model && engCfg.model !== '<latest>' ? engCfg.model : null;
  if (name === 'claude') return { args: ['-p'].concat(model ? ['--model', model] : []) };
  if (name === 'codex') {
    const a = ['exec', '--sandbox', 'workspace-write'];
    if (model) a.push('-m', model);
    if (engCfg && engCfg.effort) a.push('-c', 'model_reasoning_effort=' + engCfg.effort);
    return { args: a.concat(['-']) };
  }
  if (name === 'gemini') return { args: (model ? ['-m', model] : []).concat(['-p', 'Instructions-on-stdin']) };
  throw new Error('unknown engine ' + name);
}

// ---------- I/O ----------

function readQuota(name, env) {
  try {
    const q = JSON.parse(fs.readFileSync(path.join(common.parallelHome(), 'quota-' + name + '.json'), 'utf8'));
    if (typeof q.windowPct === 'number' && typeof q.weekPct === 'number') return q;
  } catch (_) { /* no quota file: try the Codex seats below */ }
  if (name === 'codex') return codexSeatsQuota(codexSeats(env));
  return null;
}

// PURE. Lines of one recorded Codex session (rollout JSONL) -> the last rate-limit reading { windowPct, weekPct } or
// null. A window whose reset time has passed counts as 0 (it was refilled since).
function lastRateLimits(lines, nowSec) {
  let last = null;
  for (const l of lines) {
    let j;
    try { j = JSON.parse(l); } catch (_) { continue; }
    const p = j && j.payload;
    const rl = p && p.type === 'token_count' && p.rate_limits;
    if (!rl || !rl.primary || !rl.secondary) continue;
    const pct = (w) => (typeof w.resets_at === 'number' && w.resets_at < nowSec ? 0 : Number(w.used_percent) || 0);
    last = { windowPct: pct(rl.primary), weekPct: pct(rl.secondary) };
  }
  return last;
}

// Codex quota read from the seats' own recorded sessions (CODEX_HOME/sessions/YYYY/MM/DD/*.jsonl), when no quota file
// exists. The seat with the most room wins (the tighter of window and week). No seat readable: null, one at a time,
// as before. Field report 2026-12-10: no quota file was ever written, so every review ran alone and the next one
// queued up to 9 minutes while maxParallel allowed 3 and the seat in use was at 36% of its window.
function codexSeatsQuota(seats, nowMs) {
  const now = typeof nowMs === 'number' ? nowMs : Date.now();
  let best = null;
  for (const seat of seats || []) {
    const reading = newestSessionReading(seat.home, now);
    if (!reading) continue;
    const tight = Math.max(reading.windowPct, reading.weekPct);
    if (!best || tight < best.tight) best = Object.assign({ tight, seat: seat.name, at: now }, reading);
  }
  if (!best) return null;
  delete best.tight;
  return best;
}

function newestSessionReading(home, nowMs) {
  const ls = (p) => { try { return fs.readdirSync(p).sort().reverse(); } catch (_) { return []; } };
  const base = path.join(home, 'sessions');
  let seen = 0;
  for (const y of ls(base)) for (const m of ls(path.join(base, y))) for (const d of ls(path.join(base, y, m))) {
    const dir = path.join(base, y, m, d);
    const files = ls(dir).filter((f) => f.endsWith('.jsonl'))
      .map((f) => { const p = path.join(dir, f); let t = 0; try { t = fs.statSync(p).mtimeMs; } catch (_) { /* gone */ } return { p, t }; })
      .sort((a, b) => b.t - a.t);
    for (const f of files) {
      if (++seen > 8) return null;
      let lines = [];
      try { lines = fs.readFileSync(f.p, 'utf8').split(/\r?\n/).filter(Boolean); } catch (_) { continue; }
      const r = lastRateLimits(lines, Math.floor(nowMs / 1000));
      if (r) return r;
    }
  }
  return null;
}

// Codex seats configured for the cross-model review skill (codex.accounts in ENGINE_SWITCH_HOME/config.json, default
// ~/.engine-switch). Without them this review ran only the inherited seat, and one seat out of credits sent every review
// straight to the next engine (field report 2026-12-10: "Your workspace is out of credits" on the default seat while
// three other seats were free).
const SEAT_ENV_DROP = ['CODEX_HOME', 'CODEX_API_KEY', 'OPENAI_API_KEY', 'CODEX_ACCESS_TOKEN'];
function codexSeats(env) {
  const e = env || process.env;
  const home = e.ENGINE_SWITCH_HOME || path.join(require('os').homedir(), '.engine-switch');
  try {
    const cfg = JSON.parse(fs.readFileSync(path.join(home, 'config.json'), 'utf8'));
    const list = cfg && cfg.codex && Array.isArray(cfg.codex.accounts) ? cfg.codex.accounts : [];
    return list.filter((a) => a && typeof a.name === 'string' && typeof a.home === 'string' && a.home.trim() !== '');
  } catch (_) { return []; }
}

// Runs the engine once per seat until one gives a usable verdict. A seat that fails without touching the worktree
// (out of credits, rate limit, signed out) hands over to the next seat; a seat that left edits stops the rotation,
// so two seats never write over each other. No seats: one run with the inherited environment.
// Every seat that failed is kept in `failed` ({ name, exit, ms, error }) so the queue log shows why each one was passed
// over, not only the last (field report 2026-12-10: three seats were skipped in ~5 minutes and only the last error was
// logged).
// A seat that ran out mid-review may already have edited the worktree. When the failure is the seat's own quota
// (out of credits, usage or rate limit) and `discardEdits` undoes those edits, the next seat still gets its turn,
// instead of the whole review falling to the next engine (field report 2026-12-10: PR 1328, conta2 ran out of credits
// after 6 minutes with edits left, and the review went to Claude while conta3 was free).
function runAcrossSeats(seats, runOnce, worktreeUnchanged, discardEdits) {
  if (!seats.length) return { res: runOnce(null), seat: null, failed: [] };
  const failed = [];
  let last = null;
  for (const seat of seats) {
    const started = Date.now();
    last = { res: runOnce(seat), seat, failed };
    if (last.res.status === 0 && parseVerdict(last.res.stdout)) return last;
    failed.push({ name: seat.name, exit: last.res.status, ms: Date.now() - started,
      error: engineErrorTail(last.res) || (last.res.status === 0 ? 'no verdict line in the output' : '') });
    if (worktreeUnchanged()) continue;
    if (!(seatExhausted(last.res) && typeof discardEdits === 'function' && discardEdits())) return last;
  }
  return last;
}

// PURE. The engine stopped because this seat has no quota left (not because the review itself failed).
function seatExhausted(res) {
  const text = String((res && (res.stderr || '') + '\n' + (res.stdout || '')) || '');
  return res && res.status !== 0 && /out of credits|usage limit|rate limit|quota exceeded|\b429\b/i.test(text);
}

// The seats in the order to try: the most room first (the tighter of window and week, from each seat's own recorded
// sessions); a seat with no reading keeps its configured place after them. Field report 2026-12-10: every review
// started on conta2 (first in the config) while conta3 was nearly unused.
function orderSeatsByRoom(seats, readingOf) {
  const read = (seat) => { try { return readingOf(seat); } catch (_) { return null; } };
  const scored = (seats || []).map((seat, i) => {
    const r = read(seat);
    return { seat, i, tight: r ? Math.max(r.windowPct, r.weekPct) : Infinity };
  });
  return scored.sort((a, b) => (a.tight - b.tight) || (a.i - b.i)).map((x) => x.seat);
}

// PURE. The end of a failed engine's error output for the queue log: at most 300 characters, secrets redacted.
function engineErrorTail(res) {
  const { redact } = require('./pr-body.cjs');
  const text = redact(String((res && (res.stderr || res.error && res.error.message)) || '')).replace(/\s+/g, ' ').trim();
  return text.length > 300 ? text.slice(-300) : text;
}

function listChanged(dir, base) {
  const r = common.git(dir, ['diff', '--name-only', 'origin/' + base + '...HEAD']);
  return r.status === 0 ? r.stdout.split(/\r?\n/).filter(Boolean) : [];
}

function findCallers(dir, diff) {
  const lines = [];
  for (const sym of extractSymbols(diff)) {
    const r = common.git(dir, ['grep', '-n', '-w', '-e', sym, '--', '.']);
    if (r.status === 0) lines.push('### ' + sym, r.stdout.split(/\r?\n/).filter(Boolean).slice(0, 6).join('\n'));
  }
  return lines.join('\n');
}

function untrackedFiles(dir) {
  const r = common.git(dir, ['ls-files', '--others', '--exclude-standard', '-z']);
  return new Set(r.status === 0 ? r.stdout.split('\0').filter(Boolean) : []);
}

// Undo what a rejected reviewer did in the PR checkout: commits and tracked edits go back to `head`,
// and only files it created (not there before) are removed. Ignored files are never touched.
function discardReviewerEdits(dir, head, untrackedBefore) {
  if (common.git(dir, ['reset', '--hard', head]).status !== 0) return false;
  for (const file of untrackedFiles(dir)) {
    if (untrackedBefore.has(file)) continue;
    const target = path.resolve(dir, file);
    if (!target.startsWith(path.resolve(dir) + path.sep)) return false;
    fs.rmSync(target, { force: true, recursive: true });
  }
  return true;
}

// Submodule folders recorded in the index (mode 160000). A reviewer never moves a submodule pointer: a moved
// pointer is the checkout drifting, not a fix, and pushing it can point the PR at a commit nobody reviewed.
function submodulePaths(dir) {
  const ls = common.git(dir, ['ls-files', '-s', '-z']);
  if (ls.status !== 0) return new Set();
  const out = new Set();
  for (const entry of ls.stdout.split('\0').filter(Boolean)) {
    const m = /^160000 [0-9a-f]+ \d+\t(.+)$/.exec(entry);
    if (m) out.add(m[1]);
  }
  return out;
}

function commitLeftovers(dir, ignore) {
  const st = common.git(dir, ['status', '--porcelain', '-z']);
  if (st.status !== 0) throw new Error('could not read reviewer changes');
  const subs = submodulePaths(dir);
  const files = [];
  for (const entry of st.stdout.split('\0').filter(Boolean)) {
    const f = entry.slice(3);
    if (subs.has(f)) continue;
    // .review-* = the reviewer's own scratch folders (a database copy, 16 MB, rode along in a PR): never part of a fix
    if (/^\.review-/.test(f)) continue;
    if (!ignore.some((i) => f === i || f.startsWith(i + '/'))) files.push(f);
  }
  if (!files.length) return false;
  const add = common.git(dir, ['--literal-pathspecs', 'add', '--'].concat(files));
  if (add.status !== 0) throw new Error('could not stage reviewer changes');
  const commit = common.git(dir, ['--literal-pathspecs', 'commit', '-m', 'review: fixes by the reviewer', '--'].concat(files));
  if (commit.status !== 0) {
    // A commit hook's reason is at the END of the output, after Git's line-ending warnings: keep the end.
    const output = cleanCheckOutput(String(commit.stderr || '') + '\n' + String(commit.stdout || ''));
    const err = new Error('could not commit reviewer changes: ' + output.split('\n').slice(-15).join('\n'));
    if (!/index\.lock|Author identity unknown|unable to auto-detect email|nothing (added )?to commit|gpg failed|failed to write commit object|cannot lock ref/i.test(output)) err.checkOutput = output;
    throw err;
  }
  return true;
}

// ---------- repair: the repository's own checks rejected the reviewer's edits ----------

// PURE. A check's output as the reviewer and the log need it: no color codes, no Git line-ending warnings, no blank
// lines, secrets redacted. A long output keeps its first 20 and last 60 lines (a hook may name the reason first and
// then print a long log, or the other way round), each line at most 300 characters.
function cleanCheckOutput(text) {
  const { redact } = require('./pr-body.cjs');
  const lines = redact(String(text || '')).replace(/\x1b\[[0-9;]*m/g, '').split(/\r?\n/)
    .filter((l) => l.trim() && !/^warning: .*\bC?R?LF will be replaced by C?R?LF\b/.test(l.trim()))
    .map((l) => (l.length > 300 ? l.slice(0, 300) + '...' : l));
  if (lines.length <= 80) return lines.join('\n');
  return lines.slice(0, 20).concat(['... (' + (lines.length - 80) + ' lines left out) ...'], lines.slice(-60)).join('\n');
}

// PURE. Did a LOCAL hook refuse the push (the only refusal an edit of the reviewer can fix)? Positive evidence only:
// Git's "failed to push some refs" with no ref line from the remote (" ! [rejected]", " ! [remote rejected]") and no
// "fatal:" (network, authentication, missing remote). A Git that prints these messages in another language is never
// repaired: no evidence, no repair (the hook's own environment is left alone).
const pushRefusedByLocalHook = common.pushRefusedByLocalHook;

// How many times the reviewer may fix its own edits after the repository's checks reject them. Default 2.
function repairAttempts(rc) {
  return rc && Number.isInteger(rc.repairAttempts) ? rc.repairAttempts : 2;
}

// PURE. The short follow-up that hands the check's output back to the engine that just reviewed.
function repairPrompt({ number, stage, output, verdict, changed }) {
  const lines = [
    'You reviewed pull request #' + number + ' and fixed it yourself (your verdict: ' + verdict + '). The repository\'s own ' + stage + ' rejected your edits.',
    'Make that check pass by correcting your edits the way its output says: for example, add the new item to the list or manifest the check names, or use the form the project requires.',
    'Change only what the output points to. Keep your fixes unless the check proves one of them wrong. Do not remove or weaken a test, a check or a hook, and do not change dependencies.',
    'Leave your edits in the working tree: the tool commits and pushes them and runs the check again.',
  ];
  if (changed && changed.length) lines.push('Files you changed: ' + changed.join(', '));
  lines.push('', 'Output of the check (last lines):', '```', output || '(no output)', '```');
  return lines.join('\n');
}

// The files the reviewer changed since the reviewed head, committed or not (the review report left out), at most 30.
function reviewerFiles(dir, head) {
  const names = new Set();
  const tracked = common.git(dir, ['diff', '--name-only', head]);
  const untracked = common.git(dir, ['ls-files', '--others', '--exclude-standard']);
  for (const r of [tracked, untracked]) {
    if (r.status !== 0) continue;
    for (const n of r.stdout.split(/\r?\n/)) if (n && !n.startsWith('reviews/')) names.add(n);
  }
  return [...names].slice(0, 30);
}

// The report file back to what HEAD has (or gone, when HEAD has none), unstaged. False when Git refuses.
function restoreReport(dir, rel) {
  if (common.git(dir, ['reset', '-q', '--', rel]).status !== 0) return false;
  if (common.git(dir, ['cat-file', '-e', 'HEAD:' + rel]).status === 0) return common.git(dir, ['checkout', '-q', 'HEAD', '--', rel]).status === 0;
  fs.rmSync(path.join(dir, rel), { force: true });
  return true;
}

// One repair run of the engine that reviewed, on the same Codex seat, holding a review slot like the review itself.
function runRepair({ engine, engCfg, dir, seat, prompt, slotsDir, slots, pr, maxWaitMs }) {
  const started = Date.now();
  let slot = null;
  while (!(slot = common.tryAcquireSlot(slotsDir, slots, { pr }, 30 * 60 * 1000))) {
    if (Date.now() - started > maxWaitMs) return { status: 1, stdout: '', stderr: 'waited too long for a ' + engine + ' slot' };
    common.sleepSync(Number(process.env.PARALLEL_PR_POLL_MS) || 3000);
  }
  try {
    return common.engineRun(engine, engineCommand(engine, engCfg).args, Object.assign({ cwd: dir, input: prompt, timeout: 25 * 60 * 1000 },
      seat ? { env: { CODEX_HOME: seat.home }, unset: SEAT_ENV_DROP } : {}));
  } finally {
    common.releaseLock(slot);
  }
}

// One run of the configured review engines for work that edits files and gives no verdict (a merge conflict to
// resolve). Same rules as the review: engines in the configured order, the quota check, a review slot, the Codex seat
// with the most room first. A seat or engine that fails without touching the worktree hands over to the next; one that
// failed after editing stops the rotation, so two engines never write over each other. Returns
// { ok, engine, seat, error } and never throws; the caller checks what the engine left.
function runEngineEdit({ cfg, dir, prompt, maxWaitMs, pr }) {
  const rc = cfg.review;
  const tried = [];
  // `git status` alone misses an edit to a file still in conflict (it stays "UU"); the worktree diff does not.
  const snapshot = () => common.git(dir, ['status', '--porcelain']).stdout + '\0' + common.git(dir, ['diff']).stdout;
  const before = snapshot();
  let lastError = 'no review engine available';
  for (;;) {
    const available = {};
    const quotas = {};
    for (const n of rc.engines) {
      if (tried.includes(n)) continue;
      available[n] = common.engineRun(n, ['--version'], { timeout: 20000 }).status === 0;
      quotas[n] = readQuota(n);
    }
    const pick = pickEngine(rc, available, quotas, tried);
    if (!pick) return { ok: false, engine: null, seat: null, error: lastError + ' (tried: ' + (tried.join(', ') || 'none') + ')' };
    const slotsDir = path.join(common.parallelHome(), 'review-slots', pick.engine);
    const slots = pick.solo ? 1 : rc.maxParallel;
    const seats = pick.engine === 'codex' ? orderSeatsByRoom(codexSeats(), (s) => newestSessionReading(s.home, Date.now())) : [];
    for (const seat of seats.length ? seats : [null]) {
      console.error('[review] running ' + pick.engine + (seat ? ' (codex seat ' + seat.name + ')' : '') + ' on the merge');
      const res = runRepair({ engine: pick.engine, engCfg: rc[pick.engine], dir, seat, prompt, slotsDir, slots, pr, maxWaitMs });
      if (res.status === 0) return { ok: true, engine: pick.engine, seat, error: null };
      lastError = pick.engine + ' exit ' + res.status + ': ' + engineErrorTail(res);
      if (snapshot() !== before) return { ok: false, engine: pick.engine, seat, error: lastError };
    }
    tried.push(pick.engine);
  }
}

function main(argv) {
  let parsed;
  let separated;
  try {
    parsed = common.parseFlags(argv, { pr: 'string', dir: 'string', engine: 'string', 'max-wait': 'string', separated: 'string' });
    separated = parseSeparation(parsed.flags.separated);
  } catch (e) {
    console.error(e.message);
    return 2;
  }
  const f = parsed.flags;
  if (!f.pr || !/^\d+$/.test(f.pr)) {
    console.error('usage: review.cjs --pr <n> [--dir <worktree>] [--engine claude|codex|gemini] [--max-wait <s>] [--separated "<what left the change>"]');
    return 2;
  }
  const dir = path.resolve(f.dir || process.cwd());
  let cfg;
  try { cfg = loadConfig(repoRoot(dir)); } catch (e) { console.error(e.message); return 2; }
  const rel = 'reviews/REVIEW-PR' + f.pr + '.md';
  const lock = path.join(common.gitOut(dir, ['rev-parse', '--path-format=absolute', '--git-common-dir']), path.basename(rel) + '.lock');
  if (!common.tryCreateLock(lock, {}, 0)) {
    console.error('[review] another review is running for ' + rel);
    return 3;
  }
  try {
    return reviewPr({ f, separated, dir, cfg, rel });
  } finally {
    common.releaseLock(lock);
  }
}

function reviewPr({ f, separated, dir, cfg, rel }) {
  const rc = cfg.review;

  let pr;
  try { pr = createForge(cfg, dir).viewPr(f.pr); } catch (error) {
    console.error('could not read PR ' + f.pr + ': ' + error.message);
    return 2;
  }
  const head = common.gitOut(dir, ['rev-parse', 'HEAD']);
  if (head !== pr.headSha) { console.error('local HEAD is not the PR head; push first (local ' + head.slice(0, 8) + ', PR ' + String(pr.headSha).slice(0, 8) + ')'); return 2; }
  if (cfg.forge === 'gitlab' && common.gitOut(dir, ['rev-parse', '--abbrev-ref', 'HEAD']) !== pr.headBranch) {
    console.error('local branch is not the MR source branch');
    return 2;
  }

  const base = common.gitOut(dir, ['rev-parse', 'origin/' + cfg.baseBranch]);
  const history = reviewHistory((args) => common.gitOut(dir, args), base, head, rel, parseReviewFile);
  if (separationRequired(history, rc, separated)) {
    console.error('[review] ' + separationMessage(blockCeiling(rc)));
    return 6;
  }
  const followUp = history.previous ? followUpRange((args) => common.git(dir, args), history.previous.head, head, base) : null;
  const range = followUp ? followUp.range : base + '...' + head;
  const diffR = common.git(dir, ['diff', '--no-ext-diff', '--no-textconv', range, '--', ':!' + rel]);
  if (diffR.status !== 0) {
    console.error('[review] could not read review diff');
    return 2;
  }
  const prompt = buildPrompt({ number: f.pr, title: pr.title, body: pr.body, diff: diffR.stdout,
    callers: findCallers(dir, diffR.stdout), base, head, previous: history.previous, separated, singlePass: singlePassEnabled(rc),
    range, baseLeftOut: !!(followUp && followUp.ownOnly) });

  const order = f.engine ? Object.assign({}, rc, { engines: [f.engine] }) : rc;
  const tried = [];
  const maxWaitMs = Number(f['max-wait'] || 600) * 1000;
  const logFile = path.join(common.parallelHome(), 'queue.jsonl');

  for (;;) {
    const available = {};
    const quotas = {};
    for (const n of order.engines) {
      if (tried.includes(n)) continue;
      available[n] = common.engineRun(n, ['--version'], { timeout: 20000 }).status === 0;
      quotas[n] = readQuota(n);
    }
    const pick = pickEngine(order, available, quotas, tried);
    if (!pick) { console.error('[review] no review engine available (tried: ' + (tried.join(', ') || 'none') + ')'); return 3; }

    const slotsDir = path.join(common.parallelHome(), 'review-slots', pick.engine);
    const slots = pick.solo ? 1 : rc.maxParallel;
    const started = Date.now();
    let slot = null;
    while (!(slot = common.tryAcquireSlot(slotsDir, slots, { pr: f.pr }, 30 * 60 * 1000))) {
      if (Date.now() - started > maxWaitMs) { console.error('[review] waited too long for a ' + pick.engine + ' slot'); return 3; }
      common.sleepSync(Number(process.env.PARALLEL_PR_POLL_MS) || 3000);
    }
    const untrackedBefore = untrackedFiles(dir);
    const dirtyBefore = common.git(dir, ['status', '--porcelain', '--untracked-files=no']).stdout.trim() !== '';
    let res;
    let seat = null;
    let seatFailures = [];
    try {
      const cmd = engineCommand(pick.engine, rc[pick.engine]);
      console.error('[review] running ' + pick.engine);
      const statusBefore = common.git(dir, ['status', '--porcelain']).stdout;
      const now = Date.now();
      const seats = pick.engine === 'codex' ? orderSeatsByRoom(codexSeats(), (s) => newestSessionReading(s.home, now)) : [];
      const ran = runAcrossSeats(seats, (s) => {
        if (s) console.error('[review] codex seat ' + s.name);
        return common.engineRun(pick.engine, cmd.args, Object.assign({ cwd: dir, input: prompt, timeout: 25 * 60 * 1000 },
          s ? { env: { CODEX_HOME: s.home }, unset: SEAT_ENV_DROP } : {}));
      }, () => common.git(dir, ['status', '--porcelain']).stdout === statusBefore,
      () => !dirtyBefore && discardReviewerEdits(dir, head, untrackedBefore)
        && common.git(dir, ['status', '--porcelain']).stdout === statusBefore);
      res = ran.res;
      seat = ran.seat;
      seatFailures = ran.failed || [];
    } finally {
      common.releaseLock(slot);
    }
    const verdict = res.status === 0 ? parseVerdict(res.stdout) : null;
    common.appendLog(logFile, Object.assign({ event: 'review', repo: cfg.repo, engine: pick.engine, pr: f.pr, head, exit: res.status, waitedMs: Date.now() - started },
      seat ? { account: seat.name } : {}, verdict ? {} : { engineError: engineErrorTail(res) },
      seatFailures.length ? { seatFailures } : {}));
    if (!verdict) {
      console.error('[review] ' + pick.engine + ' gave no usable verdict (exit ' + res.status + '); trying the next engine');
      tried.push(pick.engine);
      continue;
    }

    const acceptable = verdictAcceptable(verdict, res.stdout, rc);
    if (!acceptable.ok) {
      // One-pass review: a BLOCK without an owner question is not a verdict. Drop this engine's edits and ask the next one.
      if (dirtyBefore || !discardReviewerEdits(dir, head, untrackedBefore)) {
        console.error('[review] ' + pick.engine + ': ' + acceptable.reason + ', and its edits could not be discarded safely');
        return 3;
      }
      console.error('[review] ' + pick.engine + ': ' + acceptable.reason + '; trying the next engine');
      tried.push(pick.engine);
      continue;
    }

    // The repository's own checks (its commit and push hooks) can reject the reviewer's edits. Field report
    // 2026-12-12: in two days 31 finished reviews were thrown away like that (a new item missing from a list the
    // project checks, a form the project forbids), and each one cost a whole new review round. The engine that
    // reviewed gets the check's output and fixes its own edits in this same pass, at most review.repairAttempts times.
    const repairsAllowed = repairAttempts(rc);
    let repairsUsed = 0;
    const repair = (stage, output) => {
      repairsUsed++;
      console.error('[review] the repository\'s ' + stage + ' rejected the reviewer\'s edits; ' + pick.engine + ' fixes them (' + repairsUsed + '/' + repairsAllowed + ')');
      const t0 = Date.now();
      const r = runRepair({ engine: pick.engine, engCfg: rc[pick.engine], dir, seat, slotsDir, slots, pr: f.pr, maxWaitMs,
        prompt: repairPrompt({ number: f.pr, stage, output, verdict, changed: reviewerFiles(dir, head) }) });
      common.appendLog(logFile, Object.assign({ event: 'review-repair', repo: cfg.repo, engine: pick.engine, pr: f.pr, head, stage,
        attempt: repairsUsed, exit: r.status, ms: Date.now() - t0 }, seat ? { account: seat.name } : {}));
    };

    const fixStarted = performance.now();
    let fixCommitMs = 0;
    for (;;) {
      try {
        if (commitLeftovers(dir, cfg.linkDependencies.concat(['reviews'])) && !fixCommitMs) fixCommitMs = Math.round(performance.now() - fixStarted);
      } catch (err) {
        if (err.checkOutput && repairsUsed < repairsAllowed) { repair('commit hook', err.checkOutput); continue; }
        console.error('[review] ' + err.message);
        return 3;
      }
      const reviewedHead = common.gitOut(dir, ['rev-parse', 'HEAD']);
      fs.mkdirSync(path.join(dir, 'reviews'), { recursive: true });
      fs.writeFileSync(path.join(dir, rel), formatReviewFile(verdict, reviewedHead, res.stdout));
      common.git(dir, ['add', '--', rel]);
      const c = common.git(dir, ['commit', '-m', 'review: PR ' + f.pr + ' ' + verdict, '--', rel]);
      if (c.status !== 0) { console.error('[review] could not commit the review file: ' + (c.stderr || c.stdout).trim()); return 3; }
      const reviewCommit = common.gitOut(dir, ['rev-parse', 'HEAD']);
      const push = common.git(dir, ['push', 'origin', 'HEAD:refs/heads/' + pr.headBranch]);
      if (push.status === 0) break;
      const output = cleanCheckOutput(String(push.stderr || '') + '\n' + String(push.stdout || ''));
      // A local hook refused the push of edits the reviewer made: take the report commit back and put the report file
      // back as it was (it is written again for the repaired head), so the engine cannot commit the old report.
      if (repairsUsed < repairsAllowed && pushRefusedByLocalHook(push.stderr) && reviewedHead !== head
        && common.git(dir, ['reset', '--soft', reviewCommit + '~1']).status === 0 && restoreReport(dir, rel)) {
        repair('push hook', output);
        continue;
      }
      console.error('[review] could not push the review: ' + common.pushFailureCause(output) + '\n' + output);
      return 3;
    }
    console.error('[review] ' + verdict + ' by ' + pick.engine + ' -> ' + rel + (repairsUsed ? ' (after ' + repairsUsed + ' repair(s) of the reviewer\'s edits)' : ''));
    console.log(JSON.stringify({ engine: pick.engine, fixCommitMs }));
    return 0;
  }
}

module.exports = {
  engineErrorTail,
  globToRegExp, needsReview, engineAllowed, pickEngine, parseVerdict, formatReviewFile, parseReviewFile,
  gateReviewOk, netDiffSignature, extractSymbols, buildPrompt, engineCommand, listChanged, normPath, commitLeftovers, submodulePaths, cleanCheckOutput, pushRefusedByLocalHook, repairAttempts, repairPrompt,
  codexSeats, runAcrossSeats, readQuota, lastRateLimits, codexSeatsQuota, seatExhausted, orderSeatsByRoom,
  runRepair, runEngineEdit, untrackedFiles,
};

if (require.main === module) process.exit(main(process.argv.slice(2)));
