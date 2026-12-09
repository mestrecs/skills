'use strict';
// review.command: a project's own review step (its reviewer, its report format) runs in place of the
// engines and leaves the same reviews/REVIEW-PR<n>.md, so the rest of the delivery does not change.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const h = require('./_helpers.cjs');

// The project reviewer: writes the review file with the verdict asked for, commits and pushes it.
function reviewerScript(dir, verdict, exitCode) {
  const file = path.join(dir, 'project-review.cjs');
  fs.writeFileSync(file, [
    "const fs=require('fs');const cp=require('child_process');",
    "const g=(a)=>cp.execFileSync('git',a,{encoding:'utf8'}).trim();",
    "fs.writeFileSync(require('path').join(process.cwd(),'seen-env.json'),JSON.stringify({pr:process.env.DELIVER_PR,branch:process.env.DELIVER_BRANCH,head:process.env.DELIVER_HEAD}));",
    'if (' + Number(exitCode || 0) + ') process.exit(' + Number(exitCode || 0) + ');',
    "const head=g(['rev-parse','HEAD']);",
    "fs.mkdirSync('reviews',{recursive:true});",
    "fs.writeFileSync('reviews/REVIEW-PR'+process.env.DELIVER_PR+'.md','VERDICT: " + verdict + "\\nREVIEWED-HEAD: '+head+'\\n\\nProject reviewer.\\n');",
    "g(['add','reviews/REVIEW-PR'+process.env.DELIVER_PR+'.md']);g(['commit','-m','review']);",
    "g(['push','origin','HEAD:refs/heads/'+process.env.DELIVER_BRANCH]);",
  ].join('\n') + '\n');
  return 'node ' + JSON.stringify(file);
}

function worldWith(verdict, exitCode) {
  const scripts = h.tmpDir('ppr-review-cmd-');
  const w = h.makeWorld();
  const cfgFile = path.join(w.repo, '.parallel-pr.json');
  const cfg = JSON.parse(fs.readFileSync(cfgFile, 'utf8'));
  cfg.review.command = reviewerScript(scripts, verdict, exitCode);
  fs.writeFileSync(cfgFile, JSON.stringify(cfg, null, 2));
  fs.writeFileSync(path.join(w.repo, '.gitignore'), 'node_modules\nseen-env.json\n');
  h.git(w.repo, ['add', '.parallel-pr.json', '.gitignore']);
  h.git(w.repo, ['commit', '-m', 'project review command']);
  h.git(w.repo, ['push', 'origin', 'main']);
  return w;
}

test('e2e: review.command approves -> merge, the engines are never asked, the command sees the delivery env', () => {
  const w = worldWith('APPROVE', 0);
  // the engine would BLOCK: if delivery asked it, the merge would not happen
  w.env.FAKE_ENGINE_VERDICT = 'BLOCK';
  const dir = h.newTask(w, 'critical-change', { 'secure/a.txt': 'x\n' });
  const r = h.deliver(w, dir);
  assert.strictEqual(r.status, 0, r.stderr);
  assert.match(r.stderr, /running the project review command/);
  assert.doesNotMatch(r.stderr, /asking another model/);
  assert.ok(h.originFiles(w).includes('secure/a.txt'), 'merged');
  assert.ok(h.originFiles(w).some((f) => /^reviews\/REVIEW-PR\d+\.md$/.test(f)), 'the review file merged with the change');
});

test('e2e: review.command blocks or fails -> exit 3, nothing merged', () => {
  const block = worldWith('BLOCK', 0);
  const d1 = h.newTask(block, 'blocked', { 'secure/b.txt': 'x\n' });
  const r1 = h.deliver(block, d1);
  assert.strictEqual(r1.status, 3, r1.stderr);
  assert.ok(!h.originFiles(block).includes('secure/b.txt'));

  const fails = worldWith('APPROVE', 5);
  const d2 = h.newTask(fails, 'reviewer-down', { 'secure/c.txt': 'x\n' });
  const r2 = h.deliver(fails, d2);
  assert.strictEqual(r2.status, 3, r2.stderr);
  assert.match(r2.stderr, /review did not finish \(exit 5\)/);
  assert.ok(!h.originFiles(fails).includes('secure/c.txt'));
});
