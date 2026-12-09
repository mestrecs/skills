'use strict';
// Keep a submodule pointer in step with a merged pull request of the submodule's own repository.
// When the delivery text (title, body or commit messages) cites `owner/name#12` or `<folder>#12` for a
// repository listed in `submodules`, and that pull request is merged and ahead of the pointer this
// branch has, delivery moves the pointer to the merge commit and commits it ("chore(<folder>): ...").
// GitHub only (it asks `gh`). Nothing is checked out: only the pointer in the index changes.
const common = require('./common.cjs');
const { citations } = require('./pr-body.cjs');

function currentPointer(dir, folder) {
  const r = common.git(dir, ['ls-tree', 'HEAD', '--', folder]);
  const m = /^160000 commit ([0-9a-f]{40})\t/.exec(r.status === 0 ? r.stdout : '');
  return m ? m[1] : null;
}

function ghJson(gh, args) {
  const r = gh(args, { timeout: 60000 });
  if (r.status !== 0) throw new Error(common.tail(r.stderr || r.stdout, 5));
  return JSON.parse(r.stdout || 'null');
}

// Returns [{ folder, repo, number, sha, bumped, note }]. Never throws for a pull request it cannot read:
// the note says why nothing moved, and delivery goes on.
function bumpPointers(dir, cfg, text, gh = common.gh) {
  const out = [];
  if (!(cfg.submodules || []).length) return out;
  for (const c of citations(text, cfg.submodules)) {
    const item = { folder: c.sub.path, repo: c.sub.repo, number: c.number, sha: null, bumped: false, note: '' };
    out.push(item);
    try {
      if (cfg.forge !== 'github') { item.note = 'submodule pointers follow GitHub pull requests only'; continue; }
      const pr = ghJson(gh, ['pr', 'view', String(c.number), '--repo', c.sub.repo, '--json', 'state,mergeCommit']);
      const sha = pr && pr.mergeCommit && pr.mergeCommit.oid;
      if (!pr || pr.state !== 'MERGED' || !sha) { item.note = 'not merged yet: pointer left as it is'; continue; }
      item.sha = sha;
      const now = currentPointer(dir, c.sub.path);
      if (!now) { item.note = c.sub.path + ' is not a submodule in this branch'; continue; }
      if (now === sha) { item.note = 'pointer already there'; continue; }
      const cmp = ghJson(gh, ['api', 'repos/' + c.sub.repo + '/compare/' + now + '...' + sha, '--jq', '{status: .status}']);
      if (!cmp || cmp.status !== 'ahead') { item.note = 'merge commit is ' + (cmp && cmp.status) + ' the current pointer: left as it is'; continue; }
      const u = common.git(dir, ['update-index', '--add', '--cacheinfo', '160000,' + sha + ',' + c.sub.path]);
      if (u.status !== 0) { item.note = 'could not update the pointer: ' + u.stderr.trim(); continue; }
      const m = common.git(dir, ['commit', '-m', 'chore(' + c.sub.path + '): point to ' + c.sub.repo + '#' + c.number + ' (' + sha.slice(0, 8) + ')']);
      if (m.status !== 0) { item.note = 'could not commit the pointer: ' + (m.stderr || m.stdout).trim(); continue; }
      item.bumped = true;
    } catch (e) {
      item.note = 'could not read ' + c.sub.repo + '#' + c.number + ': ' + e.message;
    }
  }
  return out;
}

module.exports = { currentPointer, bumpPointers };
