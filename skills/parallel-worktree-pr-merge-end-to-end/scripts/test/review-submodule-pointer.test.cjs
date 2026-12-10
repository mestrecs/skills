'use strict';
// Field report (2026-12-09): a reviewer's fix commit carried the submodule pointer, because the submodule checkout
// had drifted during the review. The push of the review was then refused. A reviewer never moves a submodule pointer.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const h = require('./_helpers.cjs');
const review = require('../review.cjs');

// commitLeftovers runs git in this process: give it the same test identity the helper uses, so the test never
// depends on the machine's global git config.
const ID = { GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.com', GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.com' };
function withIdentity(fn) {
  const saved = {};
  for (const k of Object.keys(ID)) { saved[k] = process.env[k]; process.env[k] = ID[k]; }
  try { return fn(); } finally { for (const k of Object.keys(ID)) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; } }
}

test('reviewer leftovers are committed without the submodule pointer', () => {
  const w = h.makeWorld();
  const lib = path.join(w.tmp, 'lib.git');
  const libWork = path.join(w.tmp, 'lib-work');
  h.git(w.tmp, ['init', '--bare', '-b', 'main', lib]);
  h.git(w.tmp, ['-c', 'init.defaultBranch=main', 'clone', lib, libWork]);
  fs.writeFileSync(path.join(libWork, 'inside.txt'), 'v1\n');
  h.git(libWork, ['add', 'inside.txt']);
  h.git(libWork, ['commit', '-m', 'lib v1']);
  h.git(libWork, ['push', 'origin', 'main']);
  h.git(w.repo, ['-c', 'protocol.file.allow=always', 'submodule', 'add', lib, 'lib']);
  h.git(w.repo, ['commit', '-m', 'add submodule']);
  const pointerBefore = h.git(w.repo, ['rev-parse', 'HEAD:lib']).trim();

  // The submodule checkout drifts (a new commit inside it) and the reviewer also fixes a real file.
  const sub = path.join(w.repo, 'lib');
  h.git(sub, ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '--allow-empty', '-m', 'drift']);
  fs.writeFileSync(path.join(w.repo, 'fixed.txt'), 'fixed\n');

  assert.deepStrictEqual([...review.submodulePaths(w.repo)], ['lib']);
  assert.strictEqual(withIdentity(() => review.commitLeftovers(w.repo, [])), true);
  const changed = h.git(w.repo, ['show', '--name-only', '--format=', 'HEAD']).trim().split(/\r?\n/);
  assert.deepStrictEqual(changed, ['fixed.txt']);
  assert.strictEqual(h.git(w.repo, ['rev-parse', 'HEAD:lib']).trim(), pointerBefore, 'pointer unchanged');
});

test('only a drifted submodule and nothing else: no commit at all', () => {
  const w = h.makeWorld();
  const lib = path.join(w.tmp, 'lib.git');
  const libWork = path.join(w.tmp, 'lib-work');
  h.git(w.tmp, ['init', '--bare', '-b', 'main', lib]);
  h.git(w.tmp, ['-c', 'init.defaultBranch=main', 'clone', lib, libWork]);
  fs.writeFileSync(path.join(libWork, 'inside.txt'), 'v1\n');
  h.git(libWork, ['add', 'inside.txt']);
  h.git(libWork, ['commit', '-m', 'lib v1']);
  h.git(libWork, ['push', 'origin', 'main']);
  h.git(w.repo, ['-c', 'protocol.file.allow=always', 'submodule', 'add', lib, 'lib']);
  h.git(w.repo, ['commit', '-m', 'add submodule']);
  const head = h.git(w.repo, ['rev-parse', 'HEAD']).trim();
  h.git(path.join(w.repo, 'lib'), ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '--allow-empty', '-m', 'drift']);
  assert.strictEqual(withIdentity(() => review.commitLeftovers(w.repo, [])), false);
  assert.strictEqual(h.git(w.repo, ['rev-parse', 'HEAD']).trim(), head);
});
