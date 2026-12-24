'use strict';
// The whole delivery of one task, from the task's own worktree:
//   node deliver.cjs --dir <worktree> [--body <file|->] [--title "..."] [--max-wait <seconds>]
//                    [--separated "<what left the change>"] [--proof "<what was checked, where>"] [--squash] [--wait-for-checks] [--author-email <email>]
//   Without --body (or with --body auto) the delivery writes the PR text itself (pr-body.cjs).
// Exit codes: 0 done | 1 merged, but a post-merge step failed | 2 usage/config error
//             3 review missing or blocked | 4 gate refused | 5 conflict with base
//             6 tests red | 7 another delivery holds the merge lock, or is already delivering the same branch
const fs = require('fs');
const os = require('os');
const { createHash } = require('crypto');
const path = require('path');
const common = require('./common.cjs');
const { loadConfig, repoRoot, mainRoot } = require('./config.cjs');
const { createForge } = require('./forge.cjs');
const review = require('./review.cjs');
const syncResolve = require('./sync-resolve.cjs');
const { buildBody } = require('./pr-body.cjs');
const focusedTests = require('./focused-tests.cjs');
const { bumpPointers } = require('./submodule-pointer.cjs');
const { fillWorktree, alignSubmodules } = require('./worktree.cjs');
const defectLog = require('./defect-log.cjs');
const { blockCeiling, separationMessage, separationRequired, ownerQuestion, parseSeparation, reviewHistory } = require('./review-round.cjs');

const DOC_RE = /\.(md|mdx|rst|txt)$/i;
// How many times the merge step syncs with a base that moved during the suite before leaving it to the gate.
const MAX_SYNC_ROUNDS = 3;

// ---------- pure decisions ----------

// PURE. Must the suite run again before merging?
//   - never tested, base moved since the tests, or code (not review files) changed since the tests
function needRetest(s) {
  if (!s.testedHead) return true;
  if (s.testedBase !== s.baseNow) return true;
  if (s.head !== s.testedHead && s.filesSinceTested.some((f) => !review.normPath(f).startsWith('reviews/'))) return true;
  return false;
}

// PURE. The last check before merging. First failing rule wins.
function decideGate(i) {
  if (!i.pushed) return { ok: false, reason: 'the remote branch is not at the local head' };
  if (!i.upToDate) return { ok: false, reason: 'the branch does not contain the latest base' };
  if (!i.testsGreen) return { ok: false, reason: 'tests are not green for this exact code' };
  if (i.reviewRequired && !(i.review && i.review.ok)) return { ok: false, reason: 'review: ' + ((i.review && i.review.reason) || 'missing') };
  return { ok: true, reason: 'all checks passed' };
}

// PURE. Only documentation changed?
function isDocsOnly(files) {
  return files.length > 0 && files.every((f) => {
    const p = review.normPath(f);
    return DOC_RE.test(p) || p.startsWith('docs/');
  });
}

// PURE. Paths that matter in `git status --porcelain` (linked dependencies are not changes).
function dirtyFiles(porcelain, ignore) {
  const out = [];
  for (const line of String(porcelain).split(/\r?\n/).filter(Boolean)) {
    const f = review.normPath(line.slice(3).replace(/^"|"$/g, '').replace(/\/$/, ''));
    if (!ignore.some((i) => f === i || f.startsWith(i + '/'))) out.push(f);
  }
  return out;
}

// PURE. "03:00-05:30" in a time zone; the window may cross midnight.
function inWindow(date, window, timeZone) {
  if (!window) return true;
  const parts = new Intl.DateTimeFormat('en-GB', { timeZone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(date);
  const h = Number(parts.find((p) => p.type === 'hour').value);
  const m = Number(parts.find((p) => p.type === 'minute').value);
  const now = h * 60 + m;
  const [a, b] = window.split('-').map((x) => Number(x.slice(0, 2)) * 60 + Number(x.slice(3, 5)));
  return a <= b ? now >= a && now <= b : now >= a || now <= b;
}

// Health check with an injectable fetch (tests use a local server or a stub).
async function checkHealth(url, opts) {
  const o = Object.assign({ attempts: 10, delayMs: 3000, fetchFn: globalThis.fetch }, opts || {});
  let last = 'no answer';
  for (let i = 0; i < o.attempts; i++) {
    try {
      const res = await o.fetchFn(url, { signal: AbortSignal.timeout(10000) });
      if (res.status >= 200 && res.status < 300) return { ok: true, status: res.status };
      last = 'HTTP ' + res.status;
    } catch (e) {
      last = e.message;
    }
    if (i < o.attempts - 1) await new Promise((r) => setTimeout(r, o.delayMs));
  }
  return { ok: false, status: last };
}

function shellQuote(s) {
  return "'" + String(s).replace(/'/g, "'\\''") + "'";
}

// ---------- I/O ----------

class Stop extends Error {
  constructor(code, message) { super(message); this.exitCode = code; }
}

function say(msg) { console.error('[deliver] ' + msg); }

function sha(dir, ref) { return common.gitOut(dir, ['rev-parse', ref]); }

function isAncestor(dir, a, b) { return common.git(dir, ['merge-base', '--is-ancestor', a, b]).status === 0; }

function changedFiles(dir, from, to) {
  const r = common.git(dir, ['-c', 'core.quotePath=false', 'diff', '--name-only', from, to]);
  return r.status === 0 ? r.stdout.split(/\r?\n/).filter(Boolean) : [];
}

const NODE_LOCKFILE = /(?:^|\/)(?:package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|pnpm-lock\.yaml|pnpm-workspace\.yaml|bun\.lockb?|\.npmrc|\.yarnrc(?:\.yml)?)$/;
const PACKAGE_DEPENDENCY_FIELDS = ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies',
  'bundleDependencies', 'bundledDependencies', 'overrides', 'resolutions', 'workspaces', 'pnpm', 'packageManager',
  'peerDependenciesMeta', 'dependenciesMeta'];

// Plain name -> version maps, where key order means nothing.
const ORDER_FREE_FIELDS = new Set(['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies',
  'peerDependenciesMeta', 'dependenciesMeta']);

// PURE. JSON with object keys sorted, so reordering a dependency list is not a change.
function canonical(value) {
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  if (value && typeof value === 'object') return '{' + Object.keys(value).sort().map((k) => JSON.stringify(k) + ':' + canonical(value[k])).join(',') + '}';
  return JSON.stringify(value);
}

// PURE given the readers. Changed files that change what gets installed: any lockfile or
// package manager config, and package.json files whose dependency fields differ.
function dependencyChanges(files, readBase, readHead) {
  return files.filter((file) => {
    if (NODE_LOCKFILE.test(file)) return true;
    if (!/(?:^|\/)package\.json$/.test(file)) return false;
    const parse = (text) => { try { return text == null ? null : JSON.parse(text); } catch (_) { return undefined; } };
    const before = parse(readBase(file));
    const after = parse(readHead(file));
    // unreadable on both sides: the diff listed it, so count it rather than guess
    if (before === undefined || after === undefined || !before !== !after || (before === null && after === null)) return true;
    // overrides, resolutions and package manager settings can depend on key order: compare them as written
    const same = (field) => (ORDER_FREE_FIELDS.has(field) ? canonical : JSON.stringify)(before[field]) ===
      (ORDER_FREE_FIELDS.has(field) ? canonical : JSON.stringify)(after[field]);
    return PACKAGE_DEPENDENCY_FIELDS.some((field) => !same(field));
  });
}

// Linked dependency folders still in place at the worktree root. The links were made with the
// main checkout's config, which may list folders the branch's own config does not.
function sharedLinks(dir, cfg) {
  const root = repoRoot(dir);
  let deps = cfg.linkDependencies;
  try { deps = [...new Set(deps.concat(loadConfig(mainRoot(dir)).linkDependencies))]; } catch (_) { /* branch config only */ }
  return deps.filter((dep) => fs.lstatSync(path.join(root, dep), { throwIfNoEntry: false })?.isSymbolicLink());
}

function showFile(dir, ref, file) {
  const r = common.git(dir, ['show', ref + ':' + file]);
  return r.status === 0 ? r.stdout : null;
}

function remoteHead(dir, branch) {
  const r = common.git(dir, ['ls-remote', 'origin', 'refs/heads/' + branch]);
  return r.status === 0 ? (r.stdout.split(/\s+/)[0] || null) : null;
}

// Merge origin/<base> into the branch. Returns true when it merged (or was already in). A conflict is resolved
// automatically only when `auto` is given ({ cfg, record, maxWaitMs }: Mergiraf, then the review engine; see
// sync-resolve.cjs); otherwise, or when that fails, the merge is aborted, the worktree is clean, and it returns
// false with the reason in record.syncFailure.
function syncWithBase(dir, base, auto) {
  const f = common.git(dir, ['fetch', 'origin', base]);
  if (f.status !== 0) throw new Stop(2, 'cannot fetch origin/' + base + ': ' + f.stderr.trim());
  if (isAncestor(dir, 'origin/' + base, 'HEAD')) return true;
  const m = common.git(dir, ['merge', '--no-edit', 'origin/' + base]);
  if (m.status === 0) return true;
  const files = syncResolve.unmergedFiles(dir);
  if (auto && files.length && syncResolve.autoResolveEnabled(auto.cfg)) {
    const r = syncResolve.resolveConflict({ dir, base, cfg: auto.cfg, record: auto.record, files, maxWaitMs: auto.maxWaitMs });
    if (r.ok) { delete auto.record.syncFailure; return true; }
    auto.record.syncFailure = r.reason;
    say('automatic resolution failed: ' + r.reason);
    return false;
  }
  common.git(dir, ['merge', '--abort']);
  return false;
}

// Thrown when the base moved into a conflict while this delivery held the merge lock: the lock is let go (the
// `finally` of the lock), and the delivery starts again from the top, where the conflict is resolved outside the lock.
class Restart extends Error {}

const conflictMessage = (base, record, tail) => 'conflict with ' + base + ': resolve it in the worktree and run again' + tail
  + (record.syncFailure ? ' (automatic resolution failed: ' + record.syncFailure + ')' : '');

function runTests(dir, cfg) {
  return runCommands(dir, [].concat(cfg.testCommand));
}

function runCommands(dir, commands) {
  const r = common.run(process.execPath, [path.join(__dirname, 'test-queue.cjs'), '--batch', '--', ...commands], { cwd: dir });
  if (r.stderr.trim()) console.error(r.stderr.trimEnd());
  return r.status === 0;
}

function pushBranch(dir, branch) {
  const p = common.git(dir, ['push', '-u', 'origin', branch]);
  // A pre-push hook often writes its reason to stdout: show both, or the refusal arrives without a cause.
  if (p.status !== 0) { const out = (p.stdout || '') + '\n' + (p.stderr || ''); throw new Stop(4, 'push refused: ' + common.pushFailureCause(out) + '\n' + common.tail(out, 60)); }
}

function ensurePr(forge, branch, title, body, previousHead) {
  try {
    const existing = forge.findOpenPr(branch);
    if (existing) {
      try { forge.editPr(existing.number, title, body); } catch (error) { say('could not update the PR text: ' + error.message); }
      return existing;
    }
    if (previousHead) {
      const merged = forge.listMerged(branch).find((pr) => pr.headSha === previousHead);
      if (merged) return { ...merged, alreadyMerged: true };
    }
    const created = forge.createPr(branch, title, body);
    if (!created?.number) throw new Error('PR was created but cannot be found');
    return created;
  } catch (error) {
    throw new Stop(4, error.message);
  }
}

function reviewGate(dir, cfg, n) {
  const file = path.join(dir, 'reviews', 'REVIEW-PR' + n + '.md');
  if (!fs.existsSync(file)) return { ok: false, reason: 'no review file yet', missing: true };
  const text = fs.readFileSync(file, 'utf8');
  const rv = review.parseReviewFile(text);
  if (!rv) return { ok: false, reason: 'review file malformed' };
  const head = sha(dir, 'HEAD');
  const desc = isAncestor(dir, rv.head, 'HEAD');
  const since = desc ? changedFiles(dir, rv.head, head) : [];
  let moved = [];
  const mb = common.git(dir, ['merge-base', rv.head, 'origin/' + cfg.baseBranch]);
  if (mb.status === 0) moved = changedFiles(dir, mb.stdout.trim(), 'origin/' + cfg.baseBranch);
  // The PR's own change in a file: the diff from where the branch left the base to the branch tip, as it was
  // at the review and as it is now. A file the base also changed is excused only if that change is the same.
  const netDiff = (from, to, file) => {
    const r = common.git(dir, ['-c', 'core.quotePath=false', 'diff', '--unified=0', from, to, '--', file]);
    if (r.status !== 0) throw new Error('git diff failed for ' + file);
    return review.netDiffSignature(r.stdout);
  };
  const sameNetDiff = (file) => {
    const then = common.git(dir, ['merge-base', rv.head, 'origin/' + cfg.baseBranch]);
    const now = common.git(dir, ['merge-base', 'HEAD', 'origin/' + cfg.baseBranch]);
    if (then.status !== 0 || now.status !== 0) return false;
    return netDiff(then.stdout.trim(), rv.head, file) === netDiff(now.stdout.trim(), 'HEAD', file);
  };
  // Files where a merge since the review resolved a conflict (the merge result differs from every parent). Computed once, on first use.
  // A failure is remembered and thrown on every later call too: a half-built set must never excuse a file.
  let resolvedByMerge = null;
  let resolvedError = null;
  const conflictResolved = (file) => {
    if (resolvedError) throw resolvedError;
    if (!resolvedByMerge) try {
      // --first-parent: only the merges on this branch's own line. A merge inside another PR's branch arrives through the
      // base, was reviewed there, and resolved nothing of this PR (field report 2026-12-13: two files this PR never touched).
      const merges = common.git(dir, ['log', '--merges', '--first-parent', '--format=%H', rv.head + '..HEAD']);
      if (merges.status !== 0) throw new Error('git log failed');
      const found = new Set();
      for (const m of merges.stdout.split(/\r?\n/).filter(Boolean)) {
        // Which files conflict when the two parents of this merge are merged again (Git 2.38 or newer)? Those are the
        // ones whose result somebody or something resolved. A file both sides changed in different places is not one.
        // Anything that cannot be told (older Git, an octopus merge) throws: the gate then excuses nothing.
        const parents = common.git(dir, ['rev-list', '--parents', '-n', '1', m]).stdout.trim().split(/\s+/).slice(1);
        if (parents.length !== 2) throw new Error('merge ' + m + ' does not have two parents');
        const t = common.git(dir, ['merge-tree', '--write-tree', '--name-only', '--no-messages', '-z', parents[0], parents[1]]);
        if (t.status !== 0 && t.status !== 1) throw new Error('git merge-tree failed for ' + m + ': ' + t.stderr.trim());
        if (t.status === 1) for (const f of t.stdout.split('\0').slice(1).filter(Boolean)) found.add(review.normPath(f));
      }
      resolvedByMerge = found;
    } catch (e) {
      resolvedError = e;
      throw e;
    }
    return resolvedByMerge.has(review.normPath(file));
  };
  const g = review.gateReviewOk(text, { headIsDescendant: desc, filesSinceReview: since, baseMovedFiles: moved, sameNetDiff, conflictResolved });
  const codeChanged = since.some((file) => !review.normPath(file).startsWith('reviews/'));
  return Object.assign(g, { verdict: rv.verdict, stale: !desc || codeChanged });
}

// The stop message for a blocked review. The owner's question, when the reviewer wrote one, comes first.
function blockedMessage(dir, n, reason) {
  let question = '';
  try { question = ownerQuestion(fs.readFileSync(path.join(dir, 'reviews', 'REVIEW-PR' + n + '.md'), 'utf8')); } catch (_) { /* no file */ }
  return question
    ? 'OWNER-QUESTION: ' + question + ' (answer it, then change the code or run delivery again; see reviews/REVIEW-PR' + n + '.md)'
    : 'review blocked this change (see reviews/REVIEW-PR' + n + '.md): ' + reason;
}

function acquireMergeLock(cfg, forge, maxWaitMs) {
  const file = path.join(common.parallelHome(), 'merge-' + forge.lockKey + '.lock');
  const started = Date.now();
  const poll = Number(process.env.PARALLEL_PR_POLL_MS) || 3000;
  let told = false;
  while (!common.tryCreateLock(file, { repo: cfg.repo }, 0)) {
    if (Date.now() - started > maxWaitMs) throw new Stop(7, 'another delivery holds the merge lock for ' + cfg.repo);
    if (!told) { say('waiting for the merge lock...'); told = true; }
    common.sleepSync(poll);
  }
  return file;
}

// One lock per repository + branch: a second delivery of the same branch stops at once instead of running the suite twice.
function deliveryLockFile(repo, branch) {
  const key = createHash('sha256').update(String(repo) + '\0' + String(branch)).digest('hex').slice(0, 24);
  return path.join(common.parallelHome(), 'delivery-' + key + '.lock');
}

// Returns the lock file, or null when the branch cannot be delivered anyway (the delivery reports that itself).
function acquireBranchLock(cfg, dir) {
  const branch = common.git(dir, ['rev-parse', '--abbrev-ref', 'HEAD']).stdout.trim();
  if (!branch || branch === 'HEAD' || branch === cfg.baseBranch) return null;
  const file = deliveryLockFile(cfg.repo, branch);
  if (!common.tryCreateLock(file, { repo: cfg.repo, branch }, 0)) {
    let pid = '?';
    try { pid = JSON.parse(fs.readFileSync(file, 'utf8')).pid; } catch (_) { /* lock vanished or unreadable */ }
    throw new Stop(7, 'another delivery of ' + branch + ' is running (pid ' + pid + '); wait for it');
  }
  // process.exit, Ctrl+C and kill all end in an 'exit' event; releaseLock only removes a lock this process owns
  process.on('exit', () => common.releaseLock(file));
  for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => process.exit(128 + (sig === 'SIGINT' ? 2 : 15)));
  return file;
}

// The environment a project command (mergeGate, deploy.command) receives about this delivery.
function deliverEnv(cfg, { pr, branch, head, mergeSha }) {
  const env = { DELIVER_PR: String(pr || ''), DELIVER_BRANCH: branch || '', DELIVER_BASE: cfg.baseBranch || '', DELIVER_REPO: cfg.repo || '' };
  if (head) env.DELIVER_HEAD = head;
  if (mergeSha) env.DELIVER_MERGE_SHA = mergeSha;
  return env;
}

// Runs cfg.bodyCheck on the PR text before the suite. The command gets the deliver env plus DELIVER_BODY_FILE
// (the text, which it may rewrite) and DELIVER_TITLE. Non-zero exit stops the delivery (exit 4). Returns the text.
function checkBody(dir, cfg, { branch, title, body }) {
  const file = path.join(os.tmpdir(), 'parallel-pr-body-' + process.pid + '-' + Date.now() + '.md');
  fs.writeFileSync(file, body, 'utf8');
  try {
    const env = { ...deliverEnv(cfg, { branch, head: sha(dir, 'HEAD') }), DELIVER_BODY_FILE: file, DELIVER_TITLE: title || '' };
    const r = common.run(cfg.bodyCheck, [], { shell: true, cwd: dir, env });
    if (r.status !== 0) throw new Stop(4, 'body check refused (' + cfg.bodyCheck + '):' + '\n' + common.tail((r.stdout || '') + '\n' + (r.stderr || ''), 20));
    const text = fs.readFileSync(file, 'utf8');
    if (text !== body) say('PR text completed by the body check');
    return text.trim() ? text : body;
  } finally {
    try { fs.rmSync(file, { force: true }); } catch (_) { /* temp file */ }
  }
}

// Does this delivery need the other model's review? The changed paths answer first. When they say no, the project's own
// command (review.requiredCheck) has the last word, so a merge gate that also reads the diff does not refuse the
// delivery after the whole suite ran. A check that fails to run asks for the review: that costs less than a late refusal.
function reviewNeeded(dir, cfg, files, { pr, branch, head }, asked = new Map()) {
  if (review.needsReview(cfg.review, files)) return true;
  const command = cfg.review.requiredCheck;
  if (!command || cfg.review.requiredFor === 'never') return false;
  if (!asked.has(head)) {
    const r = common.run(command, [], { shell: true, cwd: dir, env: deliverEnv(cfg, { pr, branch, head }) });
    asked.set(head, r.status !== 0);
    if (r.status !== 0) say('review required by the project check:' + '\n' + common.tail((r.stdout || '') + '\n' + (r.stderr || ''), 5));
  }
  return asked.get(head);
}

async function deploy(cfg, forge, mergedSha, ctx = {}) {
  const d = cfg.deploy;
  if (d.mode === 'none') return;
  const needsWindow = d.mode === 'command' || d.mode === 'vps-ssh';
  if (needsWindow && !inWindow(new Date(), d.restartWindow, cfg.timezone)) {
    say('DEPLOY-DEFERRED: outside the restart window ' + d.restartWindow + ' (' + cfg.timezone + '). Run the deploy later.');
    return;
  }
  if (d.mode === 'command') {
    const r = common.run(d.command, [], { shell: true, cwd: ctx.root, env: deliverEnv(cfg, { pr: ctx.pr, branch: ctx.branch, mergeSha: mergedSha }) });
    if (r.status !== 0) throw new Error('deploy command failed: ' + common.tail(r.stderr || r.stdout, 15));
  } else if (d.mode === 'vps-ssh') {
    const remote = 'cd ' + shellQuote(d.ssh.path) + ' && ' + d.ssh.update;
    const r = common.run('ssh', ['-o', 'BatchMode=yes', d.ssh.user + '@' + d.ssh.host, remote]);
    if (r.status !== 0) throw new Error('ssh deploy failed: ' + common.tail(r.stderr || r.stdout, 15));
  } else if (d.mode === 'vps-actions') {
    const deadline = Date.now() + 20 * 60 * 1000;
    for (;;) {
      const runs = forge.pipelineRunsForCommit(mergedSha);
      if (runs.length && runs.every((x) => x.status === 'completed')) {
        if (runs.some((x) => x.conclusion !== 'success')) throw new Error('a workflow run did not succeed');
        break;
      }
      if (Date.now() > deadline) throw new Error('workflow runs did not finish in 20 minutes');
      common.sleepSync(Number(process.env.PARALLEL_PR_POLL_MS) || 10000);
    }
  }
  // mode "platform": the platform deploys on merge by itself; we only check health below.
  if (d.healthUrl) {
    const h = await checkHealth(d.healthUrl);
    if (!h.ok) throw new Error('health check failed: ' + h.status);
    say('health check ok (' + h.status + ')');
  }
}

async function deliver(argv, readConfig = loadConfig) {
  let flags;
  let separated;
  try {
    const parsed = common.parseFlags(argv, { dir: 'string', body: 'string', title: 'string', 'max-wait': 'string',
      separated: 'string', proof: 'string', squash: 'bool', 'wait-for-checks': 'bool', 'author-email': 'string' });
    if (parsed.rest.length) throw new Error('unknown delivery arguments');
    flags = parsed.flags;
    separated = parseSeparation(flags.separated);
  } catch (e) { throw new Stop(2, e.message); }
  if (!flags.dir) throw new Stop(2, 'usage: deliver.cjs --dir <worktree> [--body <file|->] [--title "..."] [--max-wait <s>] [--separated "<what left the change>"] [--proof "<what was checked, where>"] [--squash] [--wait-for-checks] [--author-email <email>]');
  const dir = path.resolve(flags.dir);
  let body;
  let cfg;
  try {
    body = !flags.body || flags.body === 'auto' ? null : fs.readFileSync(flags.body === '-' ? 0 : path.resolve(flags.body), 'utf8');
    cfg = readConfig(repoRoot(dir));
  } catch (e) { throw new Stop(2, e.message); }
  const branchLock = acquireBranchLock(cfg, dir);
  const record = { event: 'delivery', repo: cfg.repo, stagesMs: {} };
  const started = performance.now();
  try {
    for (;;) {
      try {
        record.exit = await deliverBranch({ dir, cfg, flags, body, separated, record });
        return record.exit;
      } catch (err) {
        if (!(err instanceof Restart)) throw err;
        // the merge lock was released on the way out; the one restart is already counted in record.syncRestarts
        say('delivering again from the top');
      }
    }
  } catch (err) {
    record.exit = err.exitCode || 2;
    record.stopReason = stopReason(err);
    throw err;
  } finally {
    // branch and head are written on every outcome, also when the delivery stops before a PR exists
    if (!record.branch) record.branch = common.git(dir, ['rev-parse', '--abbrev-ref', 'HEAD']).stdout.trim() || undefined;
    if (!record.head) record.head = common.git(dir, ['rev-parse', 'HEAD']).stdout.trim() || undefined;
    record.totalMs = Math.round(performance.now() - started);
    common.appendLog(path.join(common.parallelHome(), 'queue.jsonl'), record);
    if (branchLock) common.releaseLock(branchLock);
  }
}

// The reason a delivery stopped, for the log: without it, counting why deliveries stop meant asking each chat.
// Secrets redacted, whitespace collapsed, the first 300 characters (where the stop message puts the cause).
function stopReason(err) {
  const { redact } = require('./pr-body.cjs');
  const text = redact(String((err && err.message) || '')).replace(/\s+/g, ' ').trim();
  return text.length > 300 ? text.slice(0, 300) : text;
}

async function deliverBranch({ dir, cfg, flags, body, separated, record }) {
  const recordTime = (stage, start) => {
    record.stagesMs[stage] = (record.stagesMs[stage] || 0) + Math.round(performance.now() - start);
  };
  const time = (stage, run) => {
    const start = performance.now();
    try { return run(); } finally { recordTime(stage, start); }
  };
  const base = cfg.baseBranch;
  const branch = common.gitOut(dir, ['rev-parse', '--abbrev-ref', 'HEAD']);
  record.branch = branch;
  record.head = common.git(dir, ['rev-parse', 'HEAD']).stdout.trim() || undefined;
  if (branch === 'HEAD' || branch === base) throw new Stop(2, 'run this from a task branch, not from ' + branch);
  // a submodule left behind by an earlier run (the base moved its pointer) is not uncommitted work
  for (const note of alignSubmodules(dir)) say(note);
  const dirty = dirtyFiles(common.git(dir, ['status', '--porcelain']).stdout, cfg.linkDependencies);
  if (dirty.length) throw new Stop(2, 'uncommitted changes (commit the files you touched, by name): ' + dirty.slice(0, 5).join(', '));
  const isGitLab = cfg.forge === 'gitlab';
  if (isGitLab && flags['author-email']) throw new Stop(2, '--author-email is GitHub-only');
  const forge = createForge(cfg, dir);
  const previousHead = isGitLab ? sha(dir, 'HEAD') : null;
  const cleanupRoot = isGitLab && branch.startsWith('pr/') ? mainRoot(dir) : null;
  const maxWaitMs = Number(flags['max-wait'] || 900) * 1000;
  const resume = async (n) => {
    record.pr = n;
    say('MR ' + n + ' already merged');
    const lock = time('mergeQueue', () => acquireMergeLock(cfg, forge, maxWaitMs));
    try { return await finishDelivery({ cfg, forge, dir, branch, cleanupRoot, n, recordTime }); }
    finally { common.releaseLock(lock); }
  };
  if (previousHead) {
    let merged;
    try { merged = forge.listMerged(branch).find((pr) => pr.headSha === previousHead); } catch (error) { throw new Stop(4, error.message); }
    if (merged) return resume(merged.number);
  }

  // 1. up to date with base
  const auto = { cfg, record, maxWaitMs };
  if (!time('sync', () => syncWithBase(dir, base, auto))) throw new Stop(5, conflictMessage(base, record, ''));
  let files = changedFiles(dir, 'origin/' + base, 'HEAD');
  if (!files.length) throw new Stop(2, 'nothing to deliver: no difference from ' + base);

  // tests must run on this branch's own dependencies, never on the shared folder
  const depFiles = dependencyChanges(files, (f) => showFile(dir, 'origin/' + base, f), (f) => showFile(dir, 'HEAD', f));
  if (depFiles.length) {
    const linked = sharedLinks(dir, cfg);
    if (linked.length) {
      throw new Stop(2, 'this branch changes dependencies (' + depFiles.slice(0, 3).join(', ') + ') but ' + linked.join(', ') +
        ' is still the shared link: run worktree.cjs own-deps in the worktree, install there, then deliver again');
    }
    say('this branch changes dependencies: after it merges, install them in the main checkout so new worktrees link the new set');
  }

  // docs only, straight to base when the owner allows it
  if (cfg.docsDirectToBase && !depFiles.length && isDocsOnly(files) && !flags.squash && !flags['wait-for-checks'] && !flags['author-email']) {
    const p = time('push', () => common.git(dir, ['push', 'origin', 'HEAD:refs/heads/' + base]));
    if (p.status !== 0) throw new Stop(4, 'direct push to ' + base + ' refused: ' + common.tail((p.stdout || '') + '\n' + (p.stderr || ''), 40));
    say('docs only: pushed straight to ' + base);
    return 0;
  }

  // 1b. a submodule pointer follows a merged pull request that the delivery text cites
  const prTitle = flags.title || common.gitOut(dir, ['log', '-1', '--format=%s']);
  if ((cfg.submodules || []).length) {
    const messages = common.gitOut(dir, ['log', '--format=%B', '--no-merges', 'origin/' + base + '..HEAD']);
    const moved = time('pointer', () => bumpPointers(dir, cfg, [prTitle, body || '', messages].join(String.fromCharCode(10))));
    for (const m of moved) say((m.bumped ? 'pointer ' : 'no pointer change ') + m.folder + ' for ' + m.repo + '#' + m.number + (m.note ? ': ' + m.note : ''));
    if (moved.some((m) => m.bumped)) files = changedFiles(dir, 'origin/' + base, 'HEAD');
    record.pointers = moved.filter((m) => m.bumped).map((m) => m.folder);
  }

  // 1b'. a worktree made without worktree.cjs, or one the sync or the pointer left stale: submodules at the
  // recorded commit and the shared dependency folders linked, so the tests do not fail for a missing folder
  for (const note of time('fill', () => fillWorktree(dir, mainRoot(dir), cfg, { skipDependencies: depFiles.length > 0 }))) say(note);

  // 1c. the defect-log entry of a fix, written by the delivery (when configured)
  try {
    const logged = time('defectLog', () => defectLog.recordFix(dir, cfg, prTitle, files, flags.proof));
    if (logged) { say('defect log ' + logged.id + (logged.promoted ? ' is FIXED, with proof' : logged.created ? ' written, AWAITING-PROOF' : ' already written')); record.defect = logged.id; }
  } catch (e) { throw new Stop(2, e.message); }

  // 1d. the PR text checked before the suite (bodyCheck): a refusal caused only by the PR text used to come
  // from the merge gate, after the suite and the review had already run. The check may rewrite the text.
  if (cfg.bodyCheck) {
    if (body === null) {
      const built = time('body', () => buildBody(dir, cfg, { title: prTitle }));
      body = built.text;
      record.bodyEngine = built.engine;
      say('PR text written from the diff' + (built.engine ? ' (why and left-out by ' + built.engine + ')' : ''));
    }
    body = time('bodyCheck', () => checkBody(dir, cfg, { branch, title: prTitle, body }));
  }

  // 2. quick check, tests, push
  // The quick check runs again below, after the review: the reviewer's commits are the ones that used to reach the
  // pre-push hook unchecked (a new test outside the runner, a duplicated runner, a fence the fix tripped).
  let quickCheckedHead = null;
  const quickCheck = (when) => {
    if (!cfg.quickCheckCommand) return;
    const q = time('quickCheck', () => common.run(cfg.quickCheckCommand, [], { cwd: dir, shell: true }));
    if (q.status !== 0) { console.error(common.tail(q.stdout + q.stderr, 40)); throw new Stop(6, 'quick check failed' + (when ? ' ' + when : '')); }
    quickCheckedHead = sha(dir, 'HEAD');
  };
  quickCheck('');
  const baseSha = () => sha(dir, 'origin/' + base);
  const snapshot = () => ({ head: sha(dir, 'HEAD'), base: baseSha() });
  const testHead = (failure) => {
    const before = isGitLab ? snapshot() : null;
    if (!time('tests', () => runTests(dir, cfg))) throw new Stop(6, failure);
    const after = snapshot();
    if (before && (before.head !== after.head || before.base !== after.base)) {
      throw new Stop(4, 'head or base moved during the local suite; rerun delivery');
    }
    return after;
  };
  let tested = null;
  let focusedOnly = false;
  if (cfg.testCommand) {
    const focus = focusedTests.decide(cfg, files, (f) => fs.existsSync(path.join(dir, f)));
    record.focused = focus.focused;
    if (focus.focused) {
      // Light tests now; the whole suite runs once on the final head, below, before anything merges.
      say('focused tests for ' + focus.files.length + ' changed file(s); the whole suite runs once before the merge');
      if (!time('focusedTests', () => runCommands(dir, [focusedTests.buildCommand(cfg, focus)]))) throw new Stop(6, 'focused tests are red');
      focusedOnly = true;
    } else {
      if (cfg.focusedTests) say('whole suite: ' + focus.reason);
      tested = testHead('tests are red');
    }
  } else say('no testCommand configured: skipping the suite');
  let baseline = tested || snapshot();
  time('push', () => pushBranch(dir, branch));

  // 3. pull request
  const title = prTitle;
  if (body === null) {
    const built = time('body', () => buildBody(dir, cfg, { title }));
    body = built.text;
    record.bodyEngine = built.engine;
    say('PR text written from the diff' + (built.engine ? ' (why and left-out by ' + built.engine + ')' : ''));
  }
  const { number: n, alreadyMerged } = time('pullRequest', () => {
    // Serialize GitLab's lookup/create with merges so a retry cannot recreate a just-merged MR.
    const lock = isGitLab ? acquireMergeLock(cfg, forge, maxWaitMs) : null;
    try { return ensurePr(forge, branch, title, body, previousHead); }
    finally { if (lock) common.releaseLock(lock); }
  });
  record.pr = n;
  if (alreadyMerged) return resume(n);
  say('PR ' + n);

  // 4. review (outside the merge lock: it is slow)
  const asked = new Map(); // the project check answers once per commit
  const reviewRequired = time('reviewCheck', () => reviewNeeded(dir, cfg, files, { pr: n, branch, head: sha(dir, 'HEAD') }, asked));
  if (reviewRequired) {
    const readHistory = () => {
      const history = reviewHistory((args) => common.gitOut(dir, args), 'origin/' + base, sha(dir, 'HEAD'),
        'reviews/REVIEW-PR' + n + '.md', review.parseReviewFile);
      record.blocks = history.blocks;
      record.reviewedHeads = history.reviewedHeads;
      return history;
    };
    const history = readHistory();
    let g = reviewGate(dir, cfg, n);
    if (!g.ok && separationRequired(history, cfg.review, separated)) throw new Stop(3, separationMessage(blockCeiling(cfg.review)));
    if (!g.ok && g.verdict === 'BLOCK' && !g.stale) {
      // a BLOCK on this very code: do not ask again. With one-pass review it carries the owner's question.
      throw new Stop(3, blockedMessage(dir, n, g.reason));
    }
    if (!g.ok) {
      say('review required: asking another model');
      const args = [path.join(__dirname, 'review.cjs'), '--pr', String(n), '--dir', dir];
      if (separated) args.push('--separated', separated);
      const r = time('review', () => common.run(process.execPath, args, { cwd: dir }));
      const engines = [...r.stderr.matchAll(/^\[review\] running (claude|codex|gemini)$/gm)];
      if (engines.length) record.reviewerEngine = engines[engines.length - 1][1];
      if (r.status === 0) {
        const summary = JSON.parse(r.stdout);
        record.reviewerFixCommitMs = summary.fixCommitMs;
      }
      readHistory();
      if (r.status !== 0) throw new Stop(3, 'review did not finish (exit ' + r.status + '): ' + common.tail(r.stderr, 8));
      g = reviewGate(dir, cfg, n);
      if (!g.ok) throw new Stop(3, blockedMessage(dir, n, g.reason));
    }
  }

  // 4a. the quick check again on the head the reviewer left, before the suite and the push spend minutes on it
  if (cfg.quickCheckCommand && quickCheckedHead !== sha(dir, 'HEAD')) quickCheck('after the review commits');

  // 4b. the whole suite once, on the final head (the review may have added commits), before the merge
  if (focusedOnly) {
    tested = testHead('tests are red on the final head');
    baseline = tested;
    time('push', () => pushBranch(dir, branch));
  }

  // 5. merge lock, then re-check everything that may have changed meanwhile
  const lockFile = time('mergeQueue', () => acquireMergeLock(cfg, forge, maxWaitMs));
  let merged = null;
  try {
    const needsRetest = (from, to) => needRetest({
      testedHead: from.head, testedBase: from.base, head: to.head, baseNow: to.base,
      filesSinceTested: changedFiles(dir, from.head, to.head),
    });
    // The base can move while the suite runs (busy repositories land commits every few minutes): sync and test
    // again instead of stopping at the gate with "does not contain the latest base". Bounded, so a base that never
    // stops moving still ends at the gate.
    for (let round = 1; ; round++) {
      // No automatic resolution here: it can take many minutes (an engine), and the merge lock must not be held that long.
      if (!time('sync', () => syncWithBase(dir, base))) {
        // Once per delivery: leave the lock, start again, resolve at the top (outside the lock), test and review again.
        if (syncResolve.autoResolveEnabled(cfg) && !record.syncRestarts) {
          record.syncRestarts = 1;
          say('conflict with ' + base + ' while waiting for the merge lock: letting go of the lock to resolve it, then delivering again');
          throw new Restart('restart');
        }
        throw new Stop(5, conflictMessage(base, record, ' while waiting for the merge lock'));
      }
      for (const note of alignSubmodules(dir)) say(note);
      if (needsRetest(baseline, snapshot())) {
        if (tested) {
          say('base or code moved since the tests: running the suite again');
          tested = testHead('tests are red after syncing');
        }
        baseline = tested || snapshot();
        time('push', () => pushBranch(dir, branch));
      }
      if (round >= MAX_SYNC_ROUNDS) break;
      const f = common.git(dir, ['fetch', 'origin', base]);
      if (f.status !== 0 || isAncestor(dir, 'origin/' + base, 'HEAD')) break;
      say('base moved while the suite ran: syncing again (round ' + (round + 1) + ' of ' + MAX_SYNC_ROUNDS + ')');
    }
    const current = snapshot();
    const { head } = current;
    const pipelineRequired = isGitLab && (!tested ||
      (head !== tested.head && !needsRetest(tested, current)));
    if (pipelineRequired) time('checks', () => waitForChecks(cfg, forge, n, head, dir, current.base));
    files = changedFiles(dir, 'origin/' + base, 'HEAD');
    const needed = time('reviewCheck', () => reviewNeeded(dir, cfg, files, { pr: n, branch, head }, asked));
    const gate = time('gate', () => decideGate({
      pushed: remoteHead(dir, branch) === head,
      upToDate: isAncestor(dir, 'origin/' + base, 'HEAD'),
      testsGreen: isGitLab ? pipelineRequired || (tested?.head === head && tested.base === current.base)
        : !needsRetest(baseline, current),
      reviewRequired: needed,
      review: needed ? reviewGate(dir, cfg, n) : { ok: true },
    }));
    if (!gate.ok) throw new Stop(4, 'gate refused: ' + gate.reason);
    if (cfg.mergeGate) {
      const g = time('mergeGate', () => common.run(cfg.mergeGate, [], { shell: true, cwd: dir, env: deliverEnv(cfg, { pr: n, branch, head }) }));
      if (g.status !== 0) throw new Stop(4, 'merge gate refused (' + cfg.mergeGate + '):' + '\n' + common.tail((g.stdout || '') + '\n' + (g.stderr || ''), 20));
    }
    if (flags['wait-for-checks'] && !pipelineRequired) {
      time('checks', () => waitForChecks(cfg, forge, n, head, dir, baseline.base));
    }
    try {
      time('merge', () => forge.mergePr(n, { headSha: head, squash: flags.squash, authorEmail: flags['author-email'] }));
    } catch (error) { throw new Stop(4, 'merge refused: ' + error.message); }
    merged = head;
    say('merged PR ' + n + ' at ' + head.slice(0, 8));
    if (isGitLab) return await finishDelivery({ cfg, forge, dir, branch, cleanupRoot, n, merged, recordTime });
  } finally {
    common.releaseLock(lockFile);
  }
  return finishDelivery({ cfg, forge, dir, branch, n, merged, recordTime });
}

// After the merge, failures exit 1. Keep GitLab's worktree available to retry deploy.
async function finishDelivery({ cfg, forge, dir, branch, cleanupRoot, n, merged, recordTime }) {
  const isGitLab = cfg.forge === 'gitlab';
  // GitLab holds the merge lock here. Keep progress outside the worktree being removed.
  const progress = isGitLab ? path.join(common.parallelHome(), forge.lockKey + '-mr-' + n) : null;
  const finished = (step) => progress && fs.statSync(progress + step, { throwIfNoEntry: false });
  const mark = (step) => fs.writeFileSync(progress + step, '', { flag: 'wx' });
  const problems = [];
  // The repo root, read before cleanup removes the worktree: deploy.command runs from there.
  let root = null;
  try { root = cleanupRoot || mainRoot(dir); } catch (_) { root = null; }
  const cleanup = () => {
    const started = performance.now();
    try {
      if (branch.startsWith('pr/')) {
        const r = common.run(process.execPath, [path.join(__dirname, 'worktree.cjs'), 'remove', branch.slice(3), '--delete-branch'], { cwd: cleanupRoot || mainRoot(dir) });
        if (r.status !== 0) problems.push('cleanup: ' + common.tail(r.stderr, 5));
      }
    } catch (e) { problems.push('cleanup: ' + e.message); }
    finally { recordTime('cleanup', started); }
  };
  if (!isGitLab) cleanup();
  const deployStarted = performance.now();
  try {
    if (finished('.done')) return 0;
    if (!finished('.deployed')) {
      if (isGitLab || cfg.deploy.mode === 'vps-actions' || cfg.deploy.mode === 'command') {
        merged = forge.mergeCommit(n);
        if (!merged) throw new Error('could not identify the merge commit for deploy');
      }
      await deploy(cfg, forge, merged, { pr: n, branch, root });
      if (isGitLab) mark('.deployed');
    }
  } catch (e) { problems.push(e.message); }
  finally { recordTime('deploy', deployStarted); }
  if (isGitLab && !problems.length) {
    cleanup();
    if (!problems.length) {
      try { mark('.done'); } catch (e) { problems.push(e.message); }
    }
  }
  if (problems.length) {
    for (const p of problems) say('POST-MERGE PROBLEM: ' + p);
    return 1;
  }
  say('done');
  return 0;
}

function waitForChecks(cfg, forge, n, head, dir, testedBase) {
  say(cfg.forge === 'gitlab' ? 'waiting for GitLab pipeline on MR ' + n : 'waiting for GitHub checks on PR ' + n);
  try { forge.waitChecks(n, head); } catch (error) { throw new Stop(4, error.message); }
  const fetched = common.git(dir, ['fetch', 'origin', cfg.baseBranch]);
  if (fetched.status !== 0 || sha(dir, 'origin/' + cfg.baseBranch) !== testedBase) {
    throw new Stop(4, 'could not confirm the tested base after CI; rerun delivery');
  }
}

module.exports = { deliver, stopReason, reviewGate, deliveryLockFile, deliverEnv, needRetest, decideGate, isDocsOnly, dirtyFiles, inWindow, checkHealth, shellQuote, dependencyChanges };

if (require.main === module) {
  deliver(process.argv.slice(2)).then((code) => process.exit(code), (e) => {
    console.error('[deliver] ' + e.message);
    process.exit(e.exitCode || 2);
  });
}
