'use strict';
// Resolves a merge conflict with the base branch during a delivery, in two tries:
//   1. Mergiraf (https://mergiraf.org), a syntax-aware merge driver, when the binary is installed;
//   2. the configured review engine, which edits the conflicting files.
// Neither try is trusted. What comes out is a new head: the delivery runs the whole suite and the review gate on it
// again before anything merges. Any failure leaves the worktree exactly as it was (merge aborted, no merge in
// progress) and the delivery stops with exit 5 and the reason.
const fs = require('fs');
const os = require('os');
const path = require('path');
const common = require('./common.cjs');
const review = require('./review.cjs');
const mergirafInstall = require('./mergiraf-install.cjs');

const MARKER_LINES = [/^<<<<<<< /, /^=======$/, /^>>>>>>> /, /^\|\|\|\|\|\|\| /];

// ---------- pure ----------

// PURE. Is automatic resolution switched on in this config at all?
function autoResolveEnabled(cfg) {
  const s = (cfg && cfg.sync) || {};
  return s.mergiraf !== false || s.engineResolve !== false;
}

// PURE. How many conflict-marker lines the text has.
function markerCount(text) {
  let n = 0;
  for (const line of String(text).split(/\r?\n/)) if (MARKER_LINES.some((re) => re.test(line))) n++;
  return n;
}

// PURE. The `git -c ...` arguments that run Mergiraf as the merge driver for this one command, nothing written to
// the repository's config. `driver` is the command git runs (it fills in %O %A %B ...).
function mergirafGitArgs(driver, attributesFile) {
  return ['-c', 'merge.mergiraf.name=mergiraf',
    '-c', 'merge.mergiraf.driver=' + driver + ' merge --git %O %A %B -s %S -x %X -y %Y -p %P -l %L',
    '-c', 'core.attributesFile=' + attributesFile];
}

// PURE. The prompt for the engine.
function enginePrompt({ base, branch, files }) {
  return [
    'You are resolving a git merge. origin/' + base + ' is being merged into the branch ' + branch + ' in the current directory,',
    'and git stopped with conflicts. The merge is in progress; the files below still have conflict markers.',
    '',
    'Files in conflict:',
    ...files.map((f) => '- ' + f),
    '',
    'Rules:',
    '- Preserve the intent of both sides: keep what the branch added or changed AND what the base added or changed.',
    '- Remove every conflict marker (lines starting with <<<<<<<, =======, >>>>>>>) from those files.',
    '- The result must be valid, working code or text for each file (no duplicated declarations or parameters, no leftover halves).',
    '- Only edit the files listed above. Do not stage anything.',
    '- Do not run git commit, git merge, git rebase, git reset, git checkout or git push. The caller finishes the merge.',
    '- Never print or write secrets.',
    '',
    'Reply with one short line saying what you did.',
  ].join('\n');
}

// ---------- git helpers ----------

function unmergedFiles(dir) {
  const r = common.git(dir, ['-c', 'core.quotePath=false', 'diff', '--name-only', '--diff-filter=U']);
  return r.status === 0 ? r.stdout.split(/\r?\n/).filter(Boolean) : [];
}

// Conflicted paths that are submodule pointers (mode 160000). Neither Mergiraf nor an engine editing files can pick
// a commit for a submodule, so such a conflict stops at once instead of spending minutes of an engine on it.
function conflictedSubmodules(dir) {
  const r = common.git(dir, ['-c', 'core.quotePath=false', 'ls-files', '-u']);
  if (r.status !== 0) return [];
  return [...new Set(r.stdout.split(/\r?\n/).filter((l) => l.startsWith('160000 ')).map((l) => l.slice(l.indexOf('\t') + 1)))];
}

function mergeInProgress(dir) {
  return common.git(dir, ['rev-parse', '-q', '--verify', 'MERGE_HEAD']).status === 0;
}

// The index entries of every file outside the conflict, one line each. Compared before and after the engine: a file
// it staged outside the conflict would otherwise go into the merge commit unseen (`git diff` shows only unstaged edits).
function indexOutside(dir, files) {
  const conflict = new Set(files);
  const r = common.git(dir, ['-c', 'core.quotePath=false', 'ls-files', '-s']);
  if (r.status !== 0) return null;
  return r.stdout.split(/\r?\n/).filter((line) => line && !conflict.has(line.slice(line.indexOf('\t') + 1))).join('\n');
}

function stageText(dir, stage, file) {
  const r = common.git(dir, ['show', ':' + stage + ':' + file]);
  return r.status === 0 ? r.stdout : '';
}

// Back to what the worktree was before the merge: merge aborted, a commit the engine made undone, edits it made
// outside the merge (`merge --abort` keeps those) discarded, files it created removed. The worktree was clean when the
// delivery started, so nothing of the author's is lost; ignored files are never touched.
// Returns true when no merge is in progress and HEAD is back.
function restore(dir, preHead, untrackedBefore) {
  if (mergeInProgress(dir)) common.git(dir, ['merge', '--abort']);
  common.git(dir, ['reset', '--hard', preHead]);
  for (const file of review.untrackedFiles(dir)) {
    if (untrackedBefore.has(file)) continue;
    const target = path.resolve(dir, file);
    if (!target.startsWith(path.resolve(dir) + path.sep)) continue;
    fs.rmSync(target, { force: true, recursive: true });
  }
  return !mergeInProgress(dir) && common.git(dir, ['rev-parse', 'HEAD']).stdout.trim() === preHead;
}

// After the engine: check what it left and finish the merge. Returns null when the merge commit was made, or the
// reason it was not (the caller restores).
function finishMerge(dir, files, untrackedBefore, indexBefore) {
  if (!mergeInProgress(dir)) return 'the engine ended the merge itself';
  for (const file of files) {
    const target = path.join(dir, file);
    if (!fs.existsSync(target)) continue; // resolved by deleting the file
    let text;
    try { text = fs.readFileSync(target, 'utf8'); } catch (e) { return 'cannot read ' + file + ': ' + e.message; }
    // A marker-looking line that all three versions already had (a heading underline of seven "=") is not a leftover.
    const allowed = Math.max(...[1, 2, 3].map((n) => markerCount(stageText(dir, n, file))));
    if (markerCount(text) > allowed) return 'conflict markers left in ' + file;
  }
  const indexNow = indexOutside(dir, files);
  if (indexBefore === null || indexNow !== indexBefore) return 'the engine staged files outside the conflict';
  if (common.git(dir, ['add', '-A', '--', ...files]).status !== 0) return 'could not stage the resolved files';
  const still = unmergedFiles(dir);
  if (still.length) return 'still unmerged: ' + still.slice(0, 5).join(', ');
  const stray = common.git(dir, ['-c', 'core.quotePath=false', 'diff', '--name-only']).stdout.split(/\r?\n/).filter(Boolean);
  if (stray.length) return 'the engine edited files outside the conflict: ' + stray.slice(0, 5).join(', ');
  const created = [...review.untrackedFiles(dir)].filter((f) => !untrackedBefore.has(f));
  if (created.length) return 'the engine created files: ' + created.slice(0, 5).join(', ');
  const c = common.git(dir, ['commit', '--no-edit']);
  if (c.status !== 0) return 'the merge commit was refused: ' + common.tail(((c.stdout || '') + '\n' + (c.stderr || '')).trim(), 12);
  return null;
}

// ---------- Mergiraf ----------

// How to call Mergiraf: the stub of the tests (PARALLEL_PR_BIN_MERGIRAF, a node script), the copy that
// mergiraf-install.cjs put in <PARALLEL_PR_HOME>/bin, or the binary on the PATH.
function mergirafCommand() {
  const stub = process.env.PARALLEL_PR_BIN_MERGIRAF;
  const q = (s) => "'" + String(s).replace(/\\/g, '/').replace(/'/g, "'\\''") + "'";
  if (stub) return { cmd: process.execPath, args: [stub], driver: q(process.execPath) + ' ' + q(stub) };
  const own = mergirafInstall.binPath();
  if (fs.existsSync(own)) return { cmd: own, args: [], driver: q(own) };
  return { cmd: 'mergiraf', args: [], driver: 'mergiraf' };
}

function mergirafAvailable() {
  const m = mergirafCommand();
  return common.run(m.cmd, m.args.concat(['--version']), { timeout: 20000 }).status === 0;
}

// Tries the merge once more with Mergiraf as the driver. The attributes file lives in the system temp folder and is
// removed at once; nothing is written to the repository or its config.
function mergeWithMergiraf(dir, base) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'deliver-mergiraf-'));
  try {
    const attributes = path.join(tmp, 'attributes');
    fs.writeFileSync(attributes, '* merge=mergiraf\n');
    const m = mergirafCommand();
    return common.git(dir, mergirafGitArgs(m.driver, attributes.replace(/\\/g, '/')).concat(['merge', '--no-edit', 'origin/' + base]));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

// ---------- the resolution ----------

// A plain `git merge origin/<base>` just stopped on conflicts (`files`, merge in progress). Returns { ok, reason }.
// ok: the merge commit exists. Otherwise the worktree is back as it was.
function resolveConflict({ dir, base, cfg, record, files, maxWaitMs }) {
  const sync = cfg.sync || {};
  const preHead = common.git(dir, ['rev-parse', 'HEAD']).stdout.trim();
  const untrackedBefore = review.untrackedFiles(dir);
  const branch = common.git(dir, ['rev-parse', '--abbrev-ref', 'HEAD']).stdout.trim();
  const logFile = path.join(common.parallelHome(), 'queue.jsonl');
  const log = (method, started, ok, extra) => common.appendLog(logFile, Object.assign(
    { event: 'sync-resolve', repo: cfg.repo, branch, method, files: files.length, ms: Date.now() - started, ok }, extra || {}));
  const fail = (reason) => {
    const back = restore(dir, preHead, untrackedBefore);
    return { ok: false, reason: reason + (back ? '' : '; the worktree could not be restored, check git status') };
  };
  const say = (msg) => console.error('[deliver] ' + msg);
  let reason = 'automatic resolution is off';
  const pointers = conflictedSubmodules(dir);
  if (pointers.length) return fail('a submodule pointer is in conflict (' + pointers.slice(0, 3).join(', ') + '); pick its commit by hand');

  const hasMergiraf = sync.mergiraf !== false && mergirafAvailable();
  if (sync.mergiraf !== false && !hasMergiraf) say('Mergiraf is not installed, so the conflict goes straight to the engine (install it once: node scripts/mergiraf-install.cjs)');
  if (hasMergiraf) {
    say(files.length + ' file(s) in conflict with ' + base + ': trying Mergiraf');
    common.git(dir, ['merge', '--abort']);
    const started = Date.now();
    const r = mergeWithMergiraf(dir, base);
    if (r.status === 0 && !mergeInProgress(dir)) {
      log('mergiraf', started, true);
      record.syncResolvedBy = 'mergiraf';
      return { ok: true };
    }
    reason = 'Mergiraf did not resolve it';
    log('mergiraf', started, false);
    if (!restore(dir, preHead, untrackedBefore)) return { ok: false, reason: reason + '; the worktree could not be restored, check git status' };
    // the engine starts from git's own conflict, not from what Mergiraf left
    if (sync.engineResolve !== false) {
      const again = common.git(dir, ['merge', '--no-edit', 'origin/' + base]);
      if (again.status === 0) { record.syncResolvedBy = 'git'; return { ok: true }; }
      if (!unmergedFiles(dir).length) return fail('the merge failed without a conflict: ' + common.tail((again.stderr || '').trim(), 5));
    }
  }

  if (sync.engineResolve === false) return fail(reason);

  say(files.length + ' file(s) in conflict with ' + base + ': asking the review engine to resolve them');
  const started = Date.now();
  const indexBefore = indexOutside(dir, files);
  const run = review.runEngineEdit({ cfg, dir, maxWaitMs, pr: record.pr, prompt: enginePrompt({ base, branch, files }) });
  reason = run.ok ? finishMerge(dir, files, untrackedBefore, indexBefore) : 'the engine did not finish: ' + run.error;
  if (reason) {
    log('engine', started, false, run.engine ? { engine: run.engine } : {});
    return fail(reason);
  }
  log('engine', started, true, { engine: run.engine });
  record.syncResolvedBy = 'engine';
  return { ok: true };
}

module.exports = { autoResolveEnabled, markerCount, mergirafGitArgs, enginePrompt, resolveConflict, unmergedFiles, mergeInProgress, mergirafAvailable, mergirafCommand };
