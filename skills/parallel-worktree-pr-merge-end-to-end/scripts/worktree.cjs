'use strict';
// One isolated worktree + branch per task, outside the main checkout.
//   node worktree.cjs new <task-slug>      -> prints the new folder
//   node worktree.cjs list
//   node worktree.cjs own-deps              -> (inside a task worktree) drop the shared dependency links
//   node worktree.cjs remove <slug> [--delete-branch]
const fs = require('fs');
const path = require('path');
const { git, gitOut, parseFlags } = require('./common.cjs');
const { loadConfig, mainRoot, resolveWorktreeDir } = require('./config.cjs');

// PURE
function slugify(text) {
  return String(text).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 50).replace(/-+$/g, '');
}

// PURE. Output of `git worktree list --porcelain` -> [{path, head, branch}]
function parseWorktreeList(text) {
  const out = [];
  let cur = null;
  for (const line of String(text).split(/\r?\n/)) {
    if (line.startsWith('worktree ')) {
      cur = { path: line.slice(9), head: null, branch: null };
      out.push(cur);
    } else if (cur && line.startsWith('HEAD ')) cur.head = line.slice(5);
    else if (cur && line.startsWith('branch ')) cur.branch = line.slice(7).replace(/^refs\/heads\//, '');
  }
  return out;
}

// Removes a symlink / junction WITHOUT following it. Never touches the target.
// Returns 'removed' | 'absent' | 'not-a-link'.
function removeLink(p) {
  let st;
  try {
    st = fs.lstatSync(p);
  } catch (e) {
    if (e.code === 'ENOENT') return 'absent';
    throw e;
  }
  if (!st.isSymbolicLink()) return 'not-a-link';
  try {
    fs.unlinkSync(p);
  } catch (_) {
    fs.rmdirSync(p); // Windows junction: removes the reparse point only
  }
  return 'removed';
}

// Removes the dependency links of a worktree, shallowest first. A path reached through a link
// is skipped ('inside-a-link'): following it would delete inside the shared folder.
function removeDependencyLinks(top, deps) {
  const depth = (dep) => path.normalize(dep).split(path.sep).filter(Boolean).length;
  const results = new Map();
  for (const dep of [...deps].sort((a, b) => depth(a) - depth(b))) {
    const parts = path.normalize(dep).split(path.sep).filter(Boolean);
    let parent = top;
    let throughLink = false;
    for (const part of parts.slice(0, -1)) {
      parent = path.join(parent, part);
      if (fs.lstatSync(parent, { throwIfNoEntry: false })?.isSymbolicLink()) { throughLink = true; break; }
    }
    results.set(dep, throughLink ? 'inside-a-link' : removeLink(path.join(top, dep)));
  }
  return deps.map((dep) => ({ dep, result: results.get(dep) }));
}

// Finds links anywhere in a tree without entering them, and removes them.
function removeAllLinks(dir) {
  let n = 0;
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch (_) {
    return 0;
  }
  for (const e of entries) {
    const p = path.join(dir, e.name);
    if (e.isSymbolicLink()) {
      if (removeLink(p) === 'removed') n++;
    } else if (e.isDirectory() && e.name !== '.git') n += removeAllLinks(p);
  }
  return n;
}

function linkDependency(src, dest) {
  const st = fs.statSync(src);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  const type = st.isDirectory() ? (process.platform === 'win32' ? 'junction' : 'dir') : 'file';
  fs.symlinkSync(src, dest, type);
}

// Submodules whose folder is empty or whose checkout is not the commit the branch records (the base or a
// pointer bump moved it) are checked out at that commit. A worktree starts with empty submodule folders,
// and hooks or tests that read them fail; a stale one fails the "uncommitted changes" checks.
// The objects come from the main checkout's modules, so this does not clone anything again.
// A submodule checkout is moved only when nothing in it would be lost: no local change, and its commit is
// behind the recorded one or already on a remote branch. Otherwise it is left as it is, with a note.
function alignSubmodules(dir) {
  if (!fs.existsSync(path.join(dir, '.gitmodules'))) return [];
  const st = git(dir, ['submodule', 'status', '--recursive']);
  if (st.status !== 0) return ['could not read the submodules: ' + (st.stderr || '').trim().split(/\r?\n/).slice(-1)[0]];
  const notes = [];
  const move = [];
  for (const line of st.stdout.split(/\r?\n/)) {
    if (!/^[-+]/.test(line)) continue;
    const folder = line.slice(1).trim().split(/\s+/)[1];
    if (line[0] === '-') { move.push(folder); continue; }
    const sub = path.join(dir, folder);
    const recorded = git(dir, ['rev-parse', 'HEAD:' + folder]).stdout.trim();
    const clean = git(sub, ['status', '--porcelain']).stdout.trim() === '';
    const behind = recorded && git(sub, ['merge-base', '--is-ancestor', 'HEAD', recorded]).status === 0;
    const pushed = git(sub, ['branch', '-r', '--contains', 'HEAD']).stdout.trim() !== '';
    if (clean && (behind || pushed)) move.push(folder);
    else notes.push(folder + ' is not at the recorded commit and has local work: left as it is');
  }
  if (!move.length) return notes;
  const up = git(dir, ['submodule', 'update', '--init', '--recursive', '--'].concat(move));
  if (up.status !== 0) return notes.concat('could not initialize submodules: ' + (up.stderr || '').trim().split(/\r?\n/).slice(-3).join(' '));
  return notes.concat('submodules checked out at the recorded commit: ' + move.join(', '));
}

// Fills a worktree, also one made without this script (git worktree add, another tool): submodules as
// above, then the shared dependency folders it lacks are linked from the main checkout. A branch that
// changes its dependencies keeps its own folders (skipDependencies).
function fillWorktree(dir, root, cfg, opts = {}) {
  const notes = alignSubmodules(dir);
  if (opts.skipDependencies) return notes;
  for (const dep of cfg.linkDependencies || []) {
    const src = path.join(root, dep);
    const dest = path.join(dir, dep);
    if (path.resolve(src) === path.resolve(dest)) continue;
    if (!fs.existsSync(src)) { notes.push('skipped ' + dep + ' (not in the main checkout)'); continue; }
    if (fs.lstatSync(dest, { throwIfNoEntry: false })) continue;
    try { linkDependency(src, dest); notes.push('linked ' + dep + ' from the main checkout'); } catch (e) { notes.push('could not link ' + dep + ': ' + e.message); }
  }
  return notes;
}

function createWorktree(cwd, rawSlug) {
  const slug = slugify(rawSlug);
  if (!slug) throw Object.assign(new Error('task slug is empty after cleaning'), { exitCode: 2 });
  const root = mainRoot(cwd);
  const cfg = loadConfig(root);
  const base = cfg.baseBranch;
  const dir = path.join(resolveWorktreeDir(root, cfg), slug);
  const branch = 'pr/' + slug;
  if (fs.existsSync(dir)) throw Object.assign(new Error('folder already exists: ' + dir), { exitCode: 2 });
  if (git(root, ['rev-parse', '--verify', '--quiet', 'refs/heads/' + branch]).status === 0) {
    throw Object.assign(new Error('branch already exists: ' + branch), { exitCode: 2 });
  }
  const f = git(root, ['fetch', 'origin', base]);
  if (f.status !== 0) throw Object.assign(new Error('could not fetch origin/' + base + ': ' + f.stderr.trim()), { exitCode: 2 });
  fs.mkdirSync(path.dirname(dir), { recursive: true });
  const add = git(root, ['worktree', 'add', '--no-track', '-b', branch, dir, 'origin/' + base]);
  if (add.status !== 0) throw Object.assign(new Error('git worktree add failed: ' + add.stderr.trim()), { exitCode: 2 });
  const notes = fillWorktree(dir, root, cfg);
  return { dir, branch, notes };
}

// Replaces the shared dependency links of the current task worktree with nothing,
// so the next install creates a private folder there. The shared folder is untouched.
function ownDependencies(cwd) {
  const top = gitOut(cwd, ['rev-parse', '--path-format=absolute', '--show-toplevel']);
  const root = mainRoot(cwd);
  if (path.resolve(top) === path.resolve(root)) {
    throw Object.assign(new Error('run this inside a task worktree, not in the main checkout'), { exitCode: 2 });
  }
  const cfg = loadConfig(root);
  return removeDependencyLinks(top, cfg.linkDependencies);
}

function removeWorktree(cwd, rawSlug, deleteBranch) {
  const slug = slugify(rawSlug);
  const root = mainRoot(cwd);
  const cfg = loadConfig(root);
  const dir = path.join(resolveWorktreeDir(root, cfg), slug);
  const branch = 'pr/' + slug;
  if (!slug) throw Object.assign(new Error('slug is empty'), { exitCode: 2 });
  const links = [];
  if (fs.existsSync(dir)) {
    // 1. unlink dependencies first, so nothing below can reach the main checkout
    for (const r of removeDependencyLinks(dir, cfg.linkDependencies)) links.push(r.result);
    removeAllLinks(dir);
    // --force twice: also removes a worktree with initialized submodules or a stale lock.
    const r = git(root, ['worktree', 'remove', '--force', '--force', dir]);
    if (r.status !== 0 && fs.existsSync(dir)) {
      // Windows: a file held open (editor, terminal, indexer) makes rmdir fail with EBUSY. Retry, then leave the
      // folder for the stale-worktree sweep instead of failing a delivery that already merged.
      try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 }); }
      catch (e) { if (!['EBUSY', 'EPERM', 'ENOTEMPTY'].includes(e.code)) throw e; }
    }
  }
  git(root, ['worktree', 'prune']);
  if (deleteBranch) git(root, ['branch', '-D', branch]);
  const left = fs.existsSync(dir);
  return { dir, branch, left };
}

function main(argv) {
  const cmd = argv[0];
  try {
    const { flags, rest } = parseFlags(argv.slice(1), { 'delete-branch': 'bool' });
    if (cmd === 'new' && rest[0]) {
      const r = createWorktree(process.cwd(), rest.join(' '));
      for (const n of r.notes) console.error('[worktree] ' + n);
      console.error('[worktree] branch ' + r.branch);
      console.log(r.dir);
      return 0;
    }
    if (cmd === 'list') {
      const root = mainRoot(process.cwd());
      const items = parseWorktreeList(gitOut(root, ['worktree', 'list', '--porcelain']));
      for (const w of items) console.log((w.branch || '(detached)') + '\t' + w.path);
      return 0;
    }
    if (cmd === 'own-deps') {
      for (const r of ownDependencies(process.cwd())) {
        console.error('[worktree] ' + r.dep + ': ' + (r.result === 'removed' ? 'shared link removed' : r.result));
      }
      console.error('[worktree] install the dependencies in this worktree now; the shared folder was not touched');
      return 0;
    }
    if (cmd === 'remove' && rest[0]) {
      const r = removeWorktree(process.cwd(), rest[0], !!flags['delete-branch']);
      console.error(r.left
        ? '[worktree] ' + r.dir + ' is locked by another program and was left behind: the stale-worktree sweep removes it later'
        : '[worktree] removed ' + r.dir);
      return 0;
    }
  } catch (e) {
    console.error('[worktree] ' + e.message);
    return e.exitCode || 2;
  }
  console.error('usage: worktree.cjs new <task-slug> | list | own-deps | remove <slug> [--delete-branch]');
  return 2;
}

module.exports = { slugify, parseWorktreeList, removeLink, removeDependencyLinks, removeAllLinks, alignSubmodules, fillWorktree, createWorktree, ownDependencies, removeWorktree };

if (require.main === module) process.exit(main(process.argv.slice(2)));
