'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

// Give Git and the forge CLIs their normal config locations and SSH agent.
// Leave credential overrides, traces and Git repository overrides out.
const runtime = /^(PATH|PATHEXT|SYSTEMROOT|WINDIR|COMSPEC|SYSTEMDRIVE|HOME|USERPROFILE|HOMEDRIVE|HOMEPATH|APPDATA|LOCALAPPDATA|PROGRAMDATA|PROGRAMFILES(\(X86\))?|TMP|TEMP|TMPDIR|XDG_(CONFIG|CACHE|DATA|STATE)_HOME|SSH_AUTH_SOCK)$/i;
const shaPattern = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

function run(cwd, command, args, options = {}) {
  const env = Object.create(null);
  for (const key of Object.keys(process.env)) {
    if (runtime.test(key)) env[key] = process.env[key];
  }
  Object.assign(env, { LC_ALL: 'C', NO_COLOR: '1', GIT_TERMINAL_PROMPT: '0',
    GH_PROMPT_DISABLED: '1', GH_NO_UPDATE_NOTIFIER: '1' }, options.env);
  return spawnSync(command, args, { cwd, encoding: 'utf8', windowsHide: true,
    timeout: 30_000, maxBuffer: 16 * 1024 * 1024, ...options, env });
}

function git(cwd, args, options) {
  // No automatic gc/maintenance: fetch would otherwise prune old worktree registrations,
  // so even a dry run changed the repo.
  return run(cwd, 'git', ['--no-optional-locks', '--no-replace-objects',
    '-c', 'gc.auto=0', '-c', 'maintenance.auto=false', ...args], options);
}

function out(cwd, args) {
  const result = git(cwd, args);
  return result.status === 0 ? result.stdout.trim() : null;
}

function worktrees(cwd) {
  const result = git(cwd, ['worktree', 'list', '--porcelain', '-z']);
  if (result.status !== 0) throw new Error('Cannot read the worktree registry.');
  const entries = [];
  for (const field of result.stdout.split('\0')) {
    if (field.startsWith('worktree ')) entries.push({ path: field.slice(9) });
    const entry = entries.at(-1);
    if (!entry) continue;
    if (field.startsWith('HEAD ')) entry.head = field.slice(5);
    if (field.startsWith('branch refs/heads/')) entry.branch = field.slice(18);
    if (field === 'bare') entry.bare = true;
    if (field === 'locked' || field.startsWith('locked ')) entry.locked = true;
    if (field === 'prunable' || field.startsWith('prunable ')) entry.prunable = true;
  }
  return entries;
}

function identity(dir) {
  let resolved;
  try { resolved = fs.realpathSync.native(dir); } catch (_) { resolved = path.resolve(dir); }
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function contains(dir, candidate) {
  const relative = path.relative(identity(dir), identity(candidate));
  return relative === '' || (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep));
}

function commit(cwd, ref) {
  const sha = out(cwd, ['rev-parse', '--verify', '--end-of-options', ref + '^{commit}']);
  return shaPattern.test(sha) ? sha : null;
}

function behind(cwd, tip, base) {
  if (tip === base) return { state: 'equal', commits: 0 };
  if (git(cwd, ['merge-base', '--is-ancestor', tip, base]).status !== 0) return { state: 'unknown' };
  const count = out(cwd, ['rev-list', '--count', tip + '..' + base]);
  return /^\d+$/.test(count) ? { state: 'behind', commits: Number(count) } : { state: 'unknown' };
}

module.exports = { run, git, out, worktrees, identity, contains, commit, behind, shaPattern };
