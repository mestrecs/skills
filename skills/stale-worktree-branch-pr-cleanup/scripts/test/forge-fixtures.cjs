// GENERATED from shared/forge-fixtures.cjs by scripts/sync-shared.cjs - edit shared/forge-fixtures.cjs, then run: node scripts/sync-shared.cjs
'use strict';

const FAKE_GH = `'use strict';
const fs = require('fs'); const cp = require('child_process');
const env = Object.assign({}, process.env); for (const k of ['GIT_DIR','GIT_WORK_TREE','GIT_INDEX_FILE']) delete env[k];
const a = process.argv.slice(2);
const sf = process.env.FAKE_GH_STATE; const origin = process.env.FAKE_ORIGIN;
const st = fs.existsSync(sf) ? JSON.parse(fs.readFileSync(sf, 'utf8')) : { prs: [], calls: [] };
const save = () => fs.writeFileSync(sf, JSON.stringify(st));
const opt = (n) => { const i = a.indexOf(n); return i < 0 ? null : a[i + 1]; };
const git = (...x) => cp.execFileSync('git', ['--git-dir', origin, ...x], { env, encoding: 'utf8' }).trim();
st.calls.push(a.slice(0, 2).join(' '));
if (a[0] === '--version') { console.log('gh fake'); process.exit(0); }
if (a[0] === 'auth') process.exit(0);
if (a[0] === 'api') {
  const endpoint = new URL('https://example.invalid/' + a[1]);
  const match = /^\\/repos\\/acme\\/widgets\\/pulls(?:\\/(\\d+))?$/.exec(endpoint.pathname);
  if (!match || opt('--hostname') !== 'github.com') process.exit(1);
  const state = endpoint.searchParams.get('state');
  const base = endpoint.searchParams.get('base');
  if (match[1]) console.log(JSON.stringify({ mergeable: st.prs.find((p) => p.number === Number(match[1]))?.mergeable }));
  else console.log(JSON.stringify(st.prs.filter((p) => (state === 'closed' ? p.state === 'merged' : p.state === 'open') &&
    (!base || p.base === base)).map((p) => ({ number: p.number, updated_at: p.updatedAt, draft: p.draft,
      merged_at: p.state === 'merged' ? '2020-01-01T00:00:00Z' : null, base: { ref: p.base },
      head: { ref: p.head, sha: p.sha, repo: { full_name: p.repo || 'acme/widgets' } } }))));
} else if (a[0] === 'pr' && a[1] === 'list') {
  const state = opt('--state'); const head = opt('--head');
  console.log(JSON.stringify(st.prs.filter((p) => p.head === head && p.state === state).map((p) => ({ number: p.number, url: 'https://example.invalid/pr/' + p.number }))));
} else if (a[0] === 'pr' && a[1] === 'create') {
  st.prs.push({ number: st.prs.length + 1, head: opt('--head'), title: opt('--title'), body: fs.readFileSync(opt('--body-file') === '-' ? 0 : opt('--body-file'), 'utf8'), state: 'open' });
  save(); console.log('https://example.invalid/pr/' + st.prs.length);
} else if (a[0] === 'pr' && a[1] === 'edit') { save(); }
else if (a[0] === 'pr' && a[1] === 'view') {
  const p = st.prs.find((x) => x.number === Number(a[2]));
  console.log(JSON.stringify({ headRefOid: git('rev-parse', 'refs/heads/' + p.head), headRefName: p.head, title: p.title, body: p.body, mergeCommit: p.mergeSha ? { oid: p.mergeSha } : null }));
} else if (a[0] === 'pr' && a[1] === 'checks') {
  if (!a.includes('--watch')) process.exit(1);
  if (process.env.FAKE_CHECKS_FAIL) { save(); console.error('checks failed'); process.exit(1); }
} else if (a[0] === 'pr' && a[1] === 'merge') {
  const p = st.prs.find((x) => x.number === Number(a[2])); const want = opt('--match-head-commit');
  const have = git('rev-parse', 'refs/heads/' + p.head);
  st.calls.push('MATCH ' + want + ' HAVE ' + have);
  if (a.includes('--squash')) st.calls.push('SQUASH');
  if (opt('--author-email')) st.calls.push('AUTHOR ' + opt('--author-email'));
  if (!want || want !== have) { save(); console.error('head commit does not match'); process.exit(1); }
  try { git('merge-base', '--is-ancestor', 'refs/heads/main', have); } catch (_) { save(); console.error('not fast-forward'); process.exit(1); }
  git('update-ref', 'refs/heads/main', have); p.state = 'merged'; p.mergeSha = have; save();
} else { console.error('fake gh: unsupported ' + a.join(' ')); process.exit(1); }
save();
`;

const FAKE_GLAB = `'use strict';
const fs = require('fs'); const cp = require('child_process'); const assert = require('assert');
const a = process.argv.slice(2);
const opt = (n) => { const i = a.indexOf(n); return i < 0 ? null : a[i + 1]; };
const fail = (code, message) => { console.error('glab: ' + code + ' ' + message); process.exit(1); };
if (a[0] === '--version') { console.log('glab 1.58.0'); process.exit(0); }
assert.equal(opt('--hostname'), 'gitlab.example.invalid');
assert.equal(process.env.GITLAB_HOST, 'gitlab.example.invalid');
assert.ok(!Object.hasOwn(process.env, 'GITLAB_TOKEN'));
if (a[0] === 'auth') { assert.equal(a[1], 'status'); process.exit(0); }
assert.equal(a[0], 'api');
const endpoint = new URL('https://example.invalid/' + a[1]);
const match = /^\\/projects\\/acme%2Fplatform%2Fwidgets\\/merge_requests(?:\\/(\\d+)(\\/merge)?)?$/.exec(endpoint.pathname);
assert.ok(match);
const [, iid, merge] = match;
const method = opt('--method');
const sf = process.env.FAKE_GH_STATE;
const st = fs.existsSync(sf) ? JSON.parse(fs.readFileSync(sf, 'utf8')) : { prs: [], calls: [] };
const save = () => fs.writeFileSync(sf, JSON.stringify(st));
const git = (...args) => cp.execFileSync('git', ['--git-dir', process.env.FAKE_ORIGIN, ...args], { encoding: 'utf8' }).trim();
const head = (p) => git('rev-parse', 'refs/heads/' + p.head);
const emit = (data) => { save(); console.log(JSON.stringify(data)); };
const mr = (p) => ({ iid: p.number, sha: p.sha || head(p), source_branch: p.head,
  target_branch: p.base, source_project_id: 10, target_project_id: 10,
  state: p.state === 'open' ? 'opened' : p.state, title: p.title, description: p.body, merge_commit_sha: p.mergeSha,
  updated_at: p.updatedAt, draft: p.draft, has_conflicts: p.mergeable === undefined ? undefined : !p.mergeable });
const p = st.prs.find((item) => item.number === Number(iid));
if (method === 'GET' && !iid) {
  assert.equal(endpoint.searchParams.get('scope'), 'all');
  const state = endpoint.searchParams.get('state') === 'opened' ? 'open' : 'merged';
  const source = endpoint.searchParams.get('source_branch');
  const target = endpoint.searchParams.get('target_branch');
  if (process.env.PARALLEL_PR_GLAB && (!source || !target)) fail(400, 'source_branch and target_branch are required for delivery');
  st.calls.push('mr list ' + state);
  emit(st.prs.filter((item) => item.state === state && (source === null || item.head === source) &&
    (target === null || item.base === target)).map(mr));
} else if (method === 'GET') {
  if (!p) fail(404, 'MR was not found');
  st.calls.push('mr view');
  const info = mr(p);
  info.head_pipeline = { sha: process.env.FAKE_PIPELINE_SHA || info.sha,
    status: process.env.FAKE_CHECKS_FAIL ? 'failed' : 'success' };
  if (info.state === 'opened') st.calls.push('PIPELINE ' + info.head_pipeline.sha + ' ' + info.head_pipeline.status);
  emit(info);
} else {
  assert.equal(opt('--header'), 'Content-Type: application/json');
  assert.equal(opt('--input'), '-');
  const input = JSON.parse(fs.readFileSync(0, 'utf8'));
  if (method === 'POST' && !iid) {
    const existing = st.prs.find((item) => item.head === input.source_branch && item.base === input.target_branch && item.state === 'open');
    if (existing) {
      save();
      const response = JSON.stringify({ message: ['Another open merge request already exists for this source branch: !' + existing.number] });
      if (process.env.FAKE_GLAB_NO_CONFLICT_STATUS) { console.error('glab: ' + response); process.exit(1); }
      fail(409, response);
    }
    st.calls.push('mr create');
    const created = { number: st.prs.length + 1, head: input.source_branch, base: input.target_branch,
      title: input.title, body: input.description, state: 'open' };
    st.prs.push(created);
    emit(mr(created));
  } else if (p && method === 'PUT' && !merge) {
    st.calls.push('mr edit');
    p.title = input.title; p.body = input.description;
    emit(mr(p));
  } else if (p && method === 'PUT' && merge) {
    st.calls.push('mr merge');
    const have = head(p);
    st.calls.push('MATCH ' + input.sha + ' HAVE ' + have);
    if (input.squash) st.calls.push('SQUASH');
    if (!input.sha || input.sha !== have) { save(); fail(409, 'SHA does not match HEAD of source branch'); }
    if (p.state !== 'open') fail(405, 'already merged');
    git('merge-base', '--is-ancestor', 'refs/heads/' + p.base, have);
    const landed = input.squash ? git('-c', 'user.name=Test', '-c', 'user.email=test@example.com',
      'commit-tree', have + '^{tree}', '-p', git('rev-parse', 'refs/heads/' + p.base), '-m', 'Squashed MR') : have;
    git('update-ref', 'refs/heads/' + p.base, landed);
    p.state = 'merged'; p.sha = have; p.mergeSha = landed;
    if (process.env.FAKE_GLAB_DROP_MERGE_RESPONSE) { save(); process.exit(1); }
    emit(mr(p));
  } else fail(400, 'unsupported operation');
}
`;

module.exports = { FAKE_GH, FAKE_GLAB };
