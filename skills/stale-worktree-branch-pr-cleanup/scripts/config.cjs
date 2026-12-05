'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { git, out, worktrees } = require('./git.cjs');
const { forgeContext } = require('./forge.cjs');

const filename = '.stale-cleanup.json';
const defaults = { protectedBranches: ['main', 'master', 'develop', 'dev'],
  staleHours: 2, stalePrDays: 14, remoteBranches: 'report' };
const fields = new Set(['baseBranch', 'forge', 'worktreeRoots', 'deployCheck', ...Object.keys(defaults)]);
const object = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const nonempty = (value) => typeof value === 'string' && value.trim() !== '' && !/[\u0000-\u001f\u007f]/.test(value);
const duration = (value) => Number.isFinite(value) && value >= 0;

function validBranch(root, branch) {
  return nonempty(branch) && !branch.startsWith('-') &&
    git(root, ['check-ref-format', 'refs/heads/' + branch]).status === 0;
}

function validate(root, cfg) {
  if (!object(cfg) || Object.keys(cfg).some((key) => !fields.has(key))) throw new Error('Invalid cleanup config fields.');
  const checks = {
    baseBranch: (value) => validBranch(root, value),
    protectedBranches: (value) => Array.isArray(value) && value.every((branch) => validBranch(root, branch)),
    forge: (value) => ['github', 'gitlab'].includes(value),
    worktreeRoots: (value) => Array.isArray(value) && value.every(nonempty),
    staleHours: duration,
    stalePrDays: duration,
    remoteBranches: (value) => ['report', 'delete'].includes(value),
    deployCheck: (value) => object(value) && Object.keys(value).length === 1 && nonempty(value.command),
  };
  for (const [key, value] of Object.entries(cfg)) {
    if (!checks[key](value)) throw new Error('Invalid cleanup config setting ' + key + '.');
  }
  return cfg;
}

function read(file, optional = false) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')); } catch (error) {
    if (optional && error.code === 'ENOENT') return {};
    throw new Error('Cannot read the cleanup config as JSON.');
  }
}

function remoteHead(cwd) {
  const remote = out(cwd, ['ls-remote', '--symref', 'origin', 'HEAD']);
  const ref = /^ref: refs\/heads\/(.+)\tHEAD$/m.exec(remote || '')?.[1];
  const sha = /^([a-f0-9]{40}|[a-f0-9]{64})\tHEAD$/m.exec(remote || '')?.[1];
  return { ref, sha };
}

function repository(cwd) {
  const commonDir = out(cwd, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
  if (!commonDir) throw new Error('Run from inside a Git repository.');
  const entries = worktrees(cwd);
  if (!entries.length) throw new Error('Cannot find the main worktree.');
  return { commonDir, root: entries[0].path, entries };
}

function resolved(repo, overrides) {
  const { root, entries } = repo;
  validate(root, overrides);
  const baseBranch = overrides.baseBranch ||
    out(root, ['symbolic-ref', '--quiet', 'refs/remotes/origin/HEAD'])?.match(/^refs\/remotes\/origin\/(.+)$/)?.[1] ||
    remoteHead(root).ref;
  if (!baseBranch) throw new Error('Cannot detect the base branch from origin HEAD. Set baseBranch in ' + filename + '.');
  const forge = forgeContext(root, overrides.forge);
  const cfg = { ...defaults, ...overrides, baseBranch, forge: forge.name,
    worktreeRoots: overrides.worktreeRoots ?? [...new Set(entries.slice(1).map((entry) => path.dirname(entry.path)))],
    protectedBranches: [...new Set([...defaults.protectedBranches, ...(overrides.protectedBranches ?? []), baseBranch])] };
  return { cfg, forge };
}

function loadConfig(repo) {
  return resolved(repo, read(path.join(repo.root, filename), true));
}

function settings(repo, input) {
  const existing = validate(repo.root, read(path.join(repo.root, filename), true));
  return resolved(repo, { ...existing, ...input }).cfg;
}

function writeConfig(repo, input) {
  const dest = path.join(repo.root, filename);
  const staged = dest + '.lock';
  let fd;
  try { fd = fs.openSync(staged, 'wx', 0o600); } catch (error) {
    if (error.code === 'EEXIST') throw new Error('Config write is busy. Check whether a setup process still owns the lock.');
    throw error;
  }
  try {
    try {
      fs.writeFileSync(fd, JSON.stringify(settings(repo, input), null, 2) + '\n');
    } finally { fs.closeSync(fd); }
    fs.renameSync(staged, dest);
  } catch (error) {
    fs.rmSync(staged, { force: true });
    throw error;
  }
  return dest;
}

function preview(repo, input) {
  const { deployCheck, ...cfg } = settings(repo, input);
  return { ...cfg, deployCheck: deployCheck ? 'enabled' : 'off' };
}

function main(args) {
  const usage = 'Usage: node config.cjs --recommended [--input <file>] [--write] | --validate [<file>]';
  try {
    const repo = repository(process.cwd());
    if (args[0] === '--validate' && args.length <= 2 && !args[1]?.startsWith('--')) {
      validate(repo.root, read(args[1] || path.join(repo.root, filename)));
      console.log('Cleanup config is valid.');
      return 0;
    }
    if (args[0] !== '--recommended') throw new Error(usage);
    let input = {};
    let inputSeen = false;
    let write = false;
    for (let i = 1; i < args.length; i++) {
      if (args[i] === '--write' && !write) write = true;
      else if (args[i] === '--input' && !inputSeen && args[i + 1] && !args[i + 1].startsWith('--')) {
        inputSeen = true;
        input = validate(repo.root, read(args[++i]));
      } else throw new Error(usage);
    }
    console.log(write ? writeConfig(repo, input) : JSON.stringify(preview(repo, input), null, 2));
    return 0;
  } catch (error) {
    console.error(error.code ? 'Cannot access the cleanup configuration.' : error.message);
    return 2;
  }
}

module.exports = { repository, loadConfig, remoteHead, duration };
if (require.main === module) process.exitCode = main(process.argv.slice(2));
