'use strict';

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');

const root = path.resolve(__dirname, '../..');
const script = 'scripts/sync-shared.cjs';
const routingCopy = 'skills/claude-code-subagent-model-routing/scripts/cli-process.cjs';
const deliveryCopy = 'skills/parallel-worktree-pr-merge-end-to-end/scripts/review-round.cjs';

function runSync(root, args = []) {
  const result = spawnSync(process.execPath, [script, ...args], { cwd: root, encoding: 'utf8' });
  assert.ifError(result.error);
  return result;
}

function tempRepo(t) {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'skills-sync-shared-'));
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
  fs.mkdirSync(path.join(temp, 'scripts'));
  fs.copyFileSync(path.join(root, script), path.join(temp, script));
  fs.cpSync(path.join(root, 'shared'), path.join(temp, 'shared'), { recursive: true });
  const result = runSync(temp);
  assert.equal(result.status, 0, result.stderr);
  return temp;
}

test('--check accepts synchronized files and preserves the source line endings and shebang', (t) => {
  const temp = tempRepo(t);
  const source = 'shared/cli-process.cjs';
  const shebang = '#!/usr/bin/env node\n';
  const body = fs.readFileSync(path.join(temp, source), 'utf8');
  fs.writeFileSync(path.join(temp, source), shebang + body);

  const sync = runSync(temp);
  assert.equal(sync.status, 0, sync.stderr);
  const header = `// GENERATED from ${source} by ${script} - edit ${source}, then run: node ${script}\n`;
  assert.equal(fs.readFileSync(path.join(temp, routingCopy), 'utf8'), shebang + header + body);

  const check = runSync(temp, ['--check']);
  assert.equal(check.status, 0, check.stderr);
  assert.equal(check.stderr, '');
});

test('--check names every edited copy and leaves its edits in place', (t) => {
  const temp = tempRepo(t);
  const edited = new Map();
  for (const copy of [routingCopy, deliveryCopy]) {
    const destination = path.join(temp, copy);
    const content = fs.readFileSync(destination, 'utf8').replace('GENERATED', 'GENERATed');
    fs.writeFileSync(destination, content);
    edited.set(destination, content);
  }

  const check = runSync(temp, ['--check']);
  assert.equal(check.status, 1, check.stderr);
  assert.deepEqual(check.stderr.trim().split(/\r?\n/), [routingCopy, deliveryCopy]);
  for (const [destination, content] of edited) {
    assert.equal(fs.readFileSync(destination, 'utf8'), content);
  }
});

test('--check names a missing copy and leaves it missing', (t) => {
  const temp = tempRepo(t);
  const destination = path.join(temp, routingCopy);
  fs.unlinkSync(destination);

  const check = runSync(temp, ['--check']);
  assert.equal(check.status, 1, check.stderr);
  assert.equal(check.stderr.trim(), routingCopy);
  assert.equal(fs.existsSync(destination), false);
});
