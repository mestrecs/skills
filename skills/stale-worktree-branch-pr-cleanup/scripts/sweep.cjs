'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { git, out, commit, worktrees, identity, contains, shaPattern } = require('./git.cjs');
const { repository, loadConfig, duration } = require('./config.cjs');
const { inspectForge } = require('./forge.cjs');
const { decideCleanup } = require('./cleanup-decision.cjs');
const { reportDrift } = require('./drift.cjs');

const usage = 'Usage: node sweep.cjs [--apply] [--json] [--remote] [--hours N] [--days N]';

function options(argv) {
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i].slice(2);
    if (!argv[i].startsWith('--') || Object.hasOwn(flags, flag)) throw new Error(usage);
    if (['apply', 'json', 'remote'].includes(flag)) flags[flag] = true;
    else if (['hours', 'days'].includes(flag) && /^\d+(?:\.\d+)?$/.test(argv[i + 1] || '') &&
      duration(Number(argv[i + 1]))) flags[flag] = Number(argv[++i]);
    else throw new Error(usage);
  }
  return flags;
}

function report(flags, status, items) {
  const totals = { removed: 0, wouldRemove: 0, kept: 0, reportOnly: 0 };
  for (const item of items) totals[item.action]++;
  if (flags.json) console.log(JSON.stringify({ mode: flags.apply ? 'apply' : 'dry-run', status, totals, items }, null, 2));
  else {
    const count = flags.apply ? totals.removed + ' removed' : totals.wouldRemove + ' would remove';
    console.log(count + ', ' + totals.kept + ' kept, ' + totals.reportOnly + ' report-only');
    const verbs = { removed: 'removed', wouldRemove: 'would remove', kept: 'kept', reportOnly: 'report' };
    const escape = (value) => value.replace(/[\x00-\x1f\x7f]/g, (char) => JSON.stringify(char).slice(1, -1));
    for (const item of items) {
      console.log(verbs[item.action] + ' ' + item.kind + ' ' + escape(item.name) + ' (' + escape(item.reason) + ')');
    }
  }
  return status;
}

function acquireLock(commonDir) {
  const file = path.join(commonDir, 'stale-cleanup.lock');
  let fd;
  try { fd = fs.openSync(file, 'wx', 0o600); } catch (error) {
    if (error.code === 'EEXIST') return null;
    throw error;
  }
  const release = () => {
    try { fs.rmSync(file, { force: true }); } catch (_) { /* leave the lock for inspection */ }
  };
  try {
    try { fs.writeFileSync(fd, String(process.pid) + '\n'); } finally { fs.closeSync(fd); }
  } catch (error) {
    release();
    throw error;
  }
  process.once('exit', release);
  return () => { process.removeListener('exit', release); release(); };
}

function branches(root, prefix) {
  const result = git(root, ['for-each-ref', '--format=%(refname)%00%(objectname)%00%(symref)', prefix]);
  if (result.status !== 0) throw new Error('Cannot read branch refs.');
  return result.stdout.split(/\r?\n/).filter(Boolean).map((line) => {
    const [ref, sha, target] = line.split('\0');
    return { ref, sha, target, name: ref.slice(prefix.length) };
  }).filter((branch) => !branch.target && shaPattern.test(branch.sha));
}

function remoteHeads(root) {
  const result = git(root, ['ls-remote', '--heads', 'origin']);
  if (result.status !== 0) return null;
  const prefix = 'refs/heads/';
  return result.stdout.split(/\r?\n/).flatMap((line) => {
    const [sha, ref] = line.split('\t');
    return shaPattern.test(sha) && ref?.startsWith(prefix) ? [{ sha, name: ref.slice(prefix.length) }] : [];
  });
}

function mergeEvidence(root, base, forge, name, sha) {
  const log = git(root, ['log', '--format=%H', '-1', base + '..' + sha, '--']);
  if (log.status !== 0) return { remove: false, reason: 'cannot read branch history' };
  const logEmpty = log.stdout === '';
  const exactMergedHead = forge.merged?.get(name)?.has(sha) === true;
  const decision = decideCleanup({ logEmpty, exactMergedHead }, false);
  return decision.remove ? { ...decision, ancestry: logEmpty, reason: logEmpty ? 'merged by ancestry' : 'merged PR/MR matches tip' } : decision;
}

function activeOperation(dir) {
  return ['rebase-merge', 'rebase-apply', 'MERGE_HEAD', 'CHERRY_PICK_HEAD', 'BISECT_START',
    'REVERT_HEAD', 'sequencer', 'index.lock'].some((name) =>
    fs.statSync(path.join(dir, name), { throwIfNoEntry: false }));
}

function isLinkedPath(dir, name) {
  for (const part of name.split('/').filter(Boolean)) {
    dir = path.join(dir, part);
    if (fs.lstatSync(dir).isSymbolicLink()) return true;
  }
  return false;
}

// Ignored folders that a build or an install recreates. A worktree whose only
// ignored content is whole folders with these names can be removed. Anything
// else ignored (.env, local data, single files) still keeps the worktree.
const BUILD_DIRS = new Set(['node_modules', 'target', 'dist', 'build', '.next', '.nuxt', '.svelte-kit',
  '.turbo', '.parcel-cache', '.vite', '.cache', 'coverage', '__pycache__', '.pytest_cache', '.mypy_cache',
  '.ruff_cache', '.gradle', '.venv', 'venv', '.tox']);

function isBuildOutput(name) {
  return name.endsWith('/') && BUILD_DIRS.has(name.split('/').at(-2));
}

// Personal files someone may have dropped inside a build folder. Git lists an
// ignored folder once, so its contents are checked here before removal.
// Installed packages ship test keys and certificates, so inside package
// folders only .env files count.
const PACKAGE_DIRS = new Set(['node_modules', '.venv', 'venv', '.tox']);
const ENV_FILE = /^\.env(?!\.(?:example|sample|template|dist)$)/i;
const KEY_FILE = /\.(?:pem|key|p12|pfx|jks|keystore)$|^id_(?:rsa|dsa|ecdsa|ed25519)$/i;

function personalFileIn(root, name) {
  const start = name.replace(/\/$/, '');
  const pending = [{ rel: start, inPackage: start.split('/').some((part) => PACKAGE_DIRS.has(part)) }];
  while (pending.length) {
    const { rel, inPackage } = pending.pop();
    for (const item of fs.readdirSync(path.join(root, rel), { withFileTypes: true })) {
      const child = rel + '/' + item.name;
      if (item.isSymbolicLink()) continue;
      if (item.isDirectory()) pending.push({ rel: child, inPackage: inPackage || PACKAGE_DIRS.has(item.name) });
      else if (ENV_FILE.test(item.name) || (!inPackage && KEY_FILE.test(item.name))) return child;
    }
  }
  return null;
}

function assessWorktree(entry, root, cwd, protectedNames, staleMs, now, evidence) {
  if (identity(entry.path) === identity(root)) return 'main worktree';
  if (contains(entry.path, cwd)) return 'current worktree';
  if (entry.locked) return 'locked';
  if (protectedNames.has(entry.branch)) return 'protected branch';
  if (entry.prunable) return 'missing or invalid worktree';
  try {
    const dir = out(entry.path, ['rev-parse', '--absolute-git-dir']);
    const top = out(entry.path, ['rev-parse', '--show-toplevel']);
    if (!dir || !top || identity(top) !== identity(entry.path)) return 'cannot verify worktree';
    if (activeOperation(dir)) return 'Git operation in progress';
    if (!entry.branch) return 'no branch (detached HEAD)';
    // "matching" lists an ignored folder once instead of every file inside it.
    const status = git(entry.path, ['status', '--porcelain', '-z', '--ignored=matching', '--untracked-files=all', '--ignore-submodules=none']);
    if (status.status !== 0) return 'cannot verify worktree status';
    const records = status.stdout.split('\0').filter(Boolean);
    if (records.some((record) => !record.startsWith('!! '))) return 'has uncommitted changes';
    const ignored = [];
    const buildOutput = [];
    for (const record of records) {
      const name = record.slice(3);
      if (isLinkedPath(entry.path, name)) continue;
      const personal = isBuildOutput(name) ? personalFileIn(entry.path, name) : name;
      if (personal) ignored.push(personal);
      else buildOutput.push(name);
      if (ignored.length === 3) break;
    }
    if (ignored.length) return 'has ignored files: ' + ignored.join(', ');
    entry.buildOutput = buildOutput.slice(0, 3);
    const tip = out(entry.path, ['show', '-s', '--format=%ct', entry.head, '--']);
    const index = fs.statSync(path.join(dir, 'index'));
    if (!/^\d+$/.test(tip) || !index.isFile()) return 'cannot verify worktree age';
    if (now - Math.max(Number(tip) * 1000, index.mtimeMs) < staleMs) return 'recent activity';
  } catch (_) { return 'cannot verify worktree state'; }
  const proof = evidence(entry.branch, entry.head);
  return proof.remove ? null : proof.reason;
}

function removeWorktree(root, entry, assess, baseRef, base) {
  if (git(root, ['worktree', 'lock', '--reason', 'stale cleanup', '--', entry.path]).status !== 0) {
    return 'Git could not lock worktree';
  }
  let keep;
  let unlocked;
  try {
    keep = assess(entry);
    if (!keep) {
      const baseUnchanged = commit(root, baseRef) === base;
      const live = worktrees(root).find((item) => identity(item.path) === identity(entry.path));
      if (!live?.locked || live.head !== entry.head || live.branch !== entry.branch || !baseUnchanged) {
        keep = 'worktree or base changed';
      }
    }
  } finally {
    unlocked = git(root, ['worktree', 'unlock', '--', entry.path]).status === 0;
  }
  if (!unlocked) return 'Git could not unlock worktree';
  if (keep) return keep;
  return git(root, ['-c', 'status.showUntrackedFiles=all', 'worktree', 'remove', '--', entry.path]).status === 0 ?
    null : 'Git refused removal';
}

function operationBranches(commonDir) {
  const registry = path.join(commonDir, 'worktrees');
  let linked;
  try { linked = fs.readdirSync(registry, { withFileTypes: true }); } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    linked = [];
  }
  const dirs = [commonDir, ...linked.filter((entry) => entry.isDirectory()).map((entry) => path.join(registry, entry.name))];
  const held = new Set();
  for (const dir of dirs) {
    for (const marker of ['rebase-merge/head-name', 'rebase-apply/head-name', 'BISECT_START']) {
      let name;
      try { name = fs.readFileSync(path.join(dir, marker), 'utf8').trimEnd(); } catch (error) {
        if (error.code === 'ENOENT') continue;
        throw error;
      }
      if (marker === 'BISECT_START' && name && !name.startsWith('refs/heads/')) name = 'refs/heads/' + name;
      if (name.startsWith('refs/heads/')) held.add(name);
    }
  }
  return held;
}

function checkedOut(root, branch) {
  const location = out(root, ['for-each-ref', '--format=%(worktreepath)', branch.ref]);
  if (location === null) throw new Error('Cannot verify branch checkout state.');
  return location;
}

function prunedNames(result) {
  return (result.stdout + '\n' + result.stderr).split(/\r?\n/).flatMap((line) => {
    const match = /^Removing worktrees[/\\](.+?): /.exec(line);
    return match ? [match[1]] : [];
  });
}

function prune(root, apply, add) {
  const args = ['worktree', 'prune', '--verbose', '--expire=now'];
  const inspect = git(root, [...args, '--dry-run']);
  if (inspect.status !== 0) {
    add('prune', 'worktree registry', 'kept', 'Git could not check stale registrations');
    return;
  }
  const names = prunedNames(inspect);
  if (!names.length) return;
  const result = apply ? git(root, args) : null;
  const removed = new Set(result?.status === 0 ? prunedNames(result) : []);
  for (const name of new Set([...names, ...removed])) {
    const done = removed.has(name);
    add('prune', name, apply ? (done ? 'removed' : 'kept') : 'wouldRemove',
      apply && !done ? 'Git did not prune this registration' : 'stale worktree registration');
  }
}

function orphans(root, roots, entries, add) {
  const used = new Set(entries.map((entry) => identity(entry.path)));
  const seen = new Set();
  for (const folder of roots) {
    const dir = path.resolve(root, folder);
    try {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const candidate = path.join(dir, entry.name);
        const key = identity(candidate);
        if (!entry.isDirectory() || used.has(key) || seen.has(key)) continue;
        seen.add(key);
        add('orphan', candidate, 'reportOnly', 'not registered to this repository');
      }
    } catch (_) { add('orphan scan', dir, 'reportOnly', 'cannot list directory'); }
  }
}

function originPushMatches(root) {
  const fetch = out(root, ['remote', 'get-url', 'origin']);
  const push = out(root, ['remote', 'get-url', '--push', '--all', 'origin']);
  return fetch && fetch === push;
}

function deleteLocal(root, commonDir, branch, proof, baseRef, base) {
  if (operationBranches(commonDir).has(branch.ref)) return 'checked out';
  if (commit(root, baseRef) !== base || out(root, ['symbolic-ref', '-q', branch.ref])) return 'branch or base changed';
  if (commit(root, branch.ref) !== branch.sha) return 'branch tip changed';
  if (proof.ancestry && git(root, ['merge-base', '--is-ancestor', branch.sha, baseRef]).status !== 0) {
    return 'cannot verify branch ancestry';
  }
  if (worktrees(root).some((entry) => entry.branch === branch.name)) return 'checked out';
  const result = git(root, ['update-ref', '--no-deref', '-d', branch.ref, branch.sha]);
  if (result.status === 0) return null;
  return commit(root, branch.ref) !== branch.sha ? 'branch tip changed' : 'Git refused deletion';
}

function sweep(repo, cwd, flags, add) {
  const { root, commonDir, entries } = repo;
  const fetch = ['fetch', '--no-recurse-submodules', '--no-prune-tags', '--no-tags', '--refmap='];
  const liveHeads = flags.apply ? null : remoteHeads(root);
  // Preview needs the objects without updating any refs. Apply prunes only
  // origin's own tracking refs: configured specs that map into
  // refs/remotes/origin/. Specs that write elsewhere (local branches, tags) are
  // never used. The base branch is refreshed right after, in any case.
  const trackingSpec = /^\+?refs\/heads\/[^:]+:refs\/remotes\/origin\/[^:]+$/;
  const branchSpecs = (out(root, ['config', '--get-all', 'remote.origin.fetch']) || '').split(/\r?\n/)
    .filter((spec) => trackingSpec.test(spec));
  const fetched = flags.apply ?
    (branchSpecs.length ? git(root, [...fetch, '--prune', 'origin', ...branchSpecs]) : { status: 0 }) :
    liveHeads?.length && git(root, ['-c', 'remote.origin.followRemoteHEAD=never',
      ...fetch, '--no-prune', '--no-write-fetch-head', '--stdin', 'origin'],
    { input: [...new Set(liveHeads.map((branch) => branch.sha))].join('\n') + '\n' });
  if (fetched?.status !== 0) {
    add('fetch', 'origin', 'reportOnly', 'fetch failed. No deletions attempted');
    return 4;
  }
  const { cfg, forge: context } = loadConfig(repo);
  const baseRef = 'refs/remotes/origin/' + cfg.baseBranch;
  if (flags.apply && git(root, [...fetch, '--no-prune', 'origin',
    '+refs/heads/' + cfg.baseBranch + ':' + baseRef]).status !== 0) {
    add('fetch', 'origin', 'reportOnly', 'fetch of the base branch failed. No deletions attempted');
    return 4;
  }
  const base = flags.apply ? commit(root, baseRef) :
    liveHeads.find((branch) => branch.name === cfg.baseBranch)?.sha;
  if (!base || (!flags.apply && commit(root, base) !== base)) throw new Error('Cannot verify the fetched origin base branch.');
  const local = branches(root, 'refs/heads/');
  const remote = liveHeads ?? branches(root, 'refs/remotes/origin/');
  const now = Date.now();
  const forge = inspectForge(context, cfg.baseBranch, now - (flags.days ?? cfg.stalePrDays) * 86_400_000);
  if (forge.error || forge.skipped) add('forge', context.name, 'reportOnly', forge.error || forge.skipped);
  const protectedNames = new Set(cfg.protectedBranches);
  const evidence = (name, sha) => mergeEvidence(root, base, forge, name, sha);
  const wouldRemove = new Set();
  const mutation = flags.apply ? 'removed' : 'wouldRemove';

  for (const entry of entries) {
    const assess = (item) => assessWorktree(item, root, cwd, protectedNames, (flags.hours ?? cfg.staleHours) * 3_600_000, now, evidence);
    let keep = assess(entry);
    if (!keep && flags.apply) keep = removeWorktree(root, entry, assess, baseRef, base);
    if (!keep && !flags.apply) wouldRemove.add(identity(entry.path));
    const output = entry.buildOutput?.length ? ', with build output ' + entry.buildOutput.join(', ') : '';
    add('worktree', entry.path, keep ? 'kept' : mutation, keep || evidence(entry.branch, entry.head).reason + output);
  }

  const held = operationBranches(commonDir);
  for (const branch of local) {
    let keep = protectedNames.has(branch.name) ? 'protected branch' : null;
    if (!keep) {
      const location = checkedOut(root, branch);
      if (location && !wouldRemove.has(identity(location))) keep = contains(location, cwd) ? 'current branch' : 'checked out';
      else if (held.has(branch.ref)) keep = 'checked out';
    }
    const proof = keep ? null : evidence(branch.name, branch.sha);
    if (proof && !proof.remove) keep = proof.reason;
    if (!keep && flags.apply) keep = deleteLocal(root, commonDir, branch, proof, baseRef, base);
    add('local branch', branch.name, keep ? 'kept' : mutation, keep || proof.reason);
  }

  const removeRemote = flags.remote;
  for (const branch of remote) {
    if (protectedNames.has(branch.name)) {
      add('remote branch', branch.name, 'kept', 'protected branch');
      continue;
    }
    const proof = evidence(branch.name, branch.sha);
    if (!proof.remove) continue;
    if (!removeRemote) add('remote branch', branch.name, 'reportOnly', proof.reason);
    else if (!flags.apply) add('remote branch', branch.name, 'wouldRemove', proof.reason);
    else if (!originPushMatches(root) || commit(root, baseRef) !== base) {
      add('remote branch', branch.name, 'kept', 'origin push target or base cannot be verified');
    } else {
      const ref = 'refs/heads/' + branch.name;
      const push = git(root, ['push', '--no-follow-tags', '--recurse-submodules=no', '--no-mirror',
        '--force-with-lease=' + ref + ':' + branch.sha, 'origin', ':' + ref]);
      add('remote branch', branch.name, push.status === 0 ? 'removed' : 'kept',
        push.status === 0 ? proof.reason : 'Git refused leased deletion');
    }
  }

  prune(root, flags.apply, add);
  orphans(root, cfg.worktreeRoots, worktrees(root), add);
  for (const pr of forge.open || []) {
    add(context.name === 'gitlab' ? 'MR' : 'PR', '#' + pr.number, 'reportOnly',
      'stale, ' + (pr.draft ? 'draft' : 'ready') + ', conflicts ' +
      (pr.conflicts === null ? 'unknown' : pr.conflicts ? 'yes' : 'no'), pr);
  }
  reportDrift(root, cfg, base, add);
  return forge.error ? 4 : 0;
}

function main(argv, cwd = process.cwd()) {
  const items = [];
  const add = (kind, name, action, reason, details = {}) => items.push({ kind, name, action, reason, ...details });
  let flags = { json: argv.includes('--json'), apply: argv.includes('--apply') };
  let release;
  let status;
  try {
    flags = options(argv);
    const repo = repository(cwd);
    release = acquireLock(repo.commonDir);
    if (release) status = sweep(repo, cwd, flags, add);
    else {
      add('sweep', 'lock', 'reportOnly', 'busy');
      status = 3;
    }
  } catch (error) {
    add('sweep', 'error', 'reportOnly', error.code ? 'Cannot access repository state.' : error.message);
    status = 2;
  } finally { if (release) release(); }
  return report(flags, status, items);
}

module.exports = { main };
if (require.main === module) process.exitCode = main(process.argv.slice(2));
