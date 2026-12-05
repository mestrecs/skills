'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { git, out, run, commit, behind, identity, contains, shaPattern } = require('./git.cjs');
const { remoteHead } = require('./config.cjs');

const unknown = () => ({ state: 'unknown' });

function inTemporaryRepo(child, pinned, tip, branch) {
  const source = out(child, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
  const format = out(child, ['rev-parse', '--show-object-format']);
  if (!source || !['sha1', 'sha256'].includes(format) || !commit(child, pinned)) return unknown();
  let tmp;
  try {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'stale-cleanup-submodule-'));
    if (git(tmp, ['init', '--bare', '--object-format=' + format]).status !== 0) return unknown();
    // Borrow the existing objects and read origin from Git config. The URL
    // never needs to be copied or placed on the command line.
    fs.writeFileSync(path.join(tmp, 'objects', 'info', 'alternates'), path.join(source, 'objects') + '\n');
    const fetch = git(child, ['--git-dir=' + tmp, '-c', 'include.path=' + path.join(source, 'config'),
      '-c', 'core.bare=true', 'fetch', '--no-tags', '--no-recurse-submodules', '--no-auto-maintenance',
      '--refmap=', 'origin', 'refs/heads/' + branch]);
    if (fetch.status !== 0 || !commit(tmp, tip)) return unknown();
    return behind(tmp, pinned, tip);
  } catch (_) {
    return unknown();
  } finally {
    if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
  }
}

function submodule(root, name, pinned) {
  const child = path.resolve(root, name);
  if (!contains(root, child) || identity(root) === identity(child)) return unknown();
  const top = out(child, ['rev-parse', '--show-toplevel']);
  if (!top || identity(top) !== identity(child)) return unknown();
  const { ref, sha } = remoteHead(child);
  if (!ref || !sha) return unknown();
  return commit(child, sha) ? behind(child, pinned, sha) : inTemporaryRepo(child, pinned, sha, ref);
}

function addDrift(add, kind, name, drift) {
  add(kind, name, 'reportOnly', drift.state === 'behind' ?
    'behind by ' + drift.commits + (drift.commits === 1 ? ' commit' : ' commits') : drift.state, drift);
}

function reportDrift(root, cfg, base, add) {
  const tree = git(root, ['ls-tree', '-r', '-z', base]);
  if (tree.status !== 0) addDrift(add, 'submodule scan', 'base tree', unknown());
  else for (const record of tree.stdout.split('\0')) {
    const entry = /^160000 commit ([0-9a-f]+)\t([\s\S]+)$/.exec(record);
    if (entry) addDrift(add, 'submodule', entry[2], submodule(root, entry[2], entry[1]));
  }
  if (cfg.deployCheck) {
    const result = run(root, cfg.deployCheck.command, [], { shell: true, timeout: 10_000,
      killSignal: 'SIGKILL', maxBuffer: 16 * 1024 });
    const sha = result.status === 0 ? result.stdout.trim() : '';
    addDrift(add, 'deploy', cfg.baseBranch, shaPattern.test(sha) ?
      { ...behind(root, sha, base), sha } : unknown());
  }
}

module.exports = { reportDrift };
