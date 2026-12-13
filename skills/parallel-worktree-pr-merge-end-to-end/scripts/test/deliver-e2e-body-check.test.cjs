'use strict';
const test = require('node:test');
const assert = require('node:assert');
const h = require('./_helpers.cjs');

// The PR text is checked before the suite: a refusal that only the text causes costs no suite run and no review.
test('e2e: bodyCheck refuses -> exit 4 before the suite, no PR, nothing merged', () => {
  const w = h.makeWorld({ bodyCheck: 'node -e "console.log(\'BODY: missing owner request line\');process.exit(1)"' });
  const before = h.mainSha(w);
  const dir = h.newTask(w, 'body-refused');
  const r = h.deliver(w, dir);
  assert.strictEqual(r.status, 4, r.stderr);
  assert.match(r.stderr, /body check refused/);
  assert.match(r.stderr, /BODY: missing owner request line/);
  assert.strictEqual(h.runs(w), 0, 'the suite did not run');
  assert.strictEqual(h.ghState(w).prs.length, 0, 'no PR opened');
  assert.strictEqual(h.mainSha(w), before);
});

test('e2e: bodyCheck may complete the text; the PR carries the completed text and sees title and env', () => {
  const script = "const fs=require('fs');const f=process.env.DELIVER_BODY_FILE;" +
    "fs.writeFileSync(f,fs.readFileSync(f,'utf8')+'\\nchecked: '+process.env.DELIVER_TITLE+' on '+process.env.DELIVER_BRANCH+' head '+(process.env.DELIVER_HEAD||'').length+' pr ['+(process.env.DELIVER_PR||'')+']\\n');";
  const w = h.makeWorld({ bodyCheck: 'node check-body.cjs' });
  const dir = h.newTask(w, 'body-completed', { 'check-body.cjs': script + '\n' });
  const r = h.deliver(w, dir, ['--title', 'feat: body check']);
  assert.strictEqual(r.status, 0, r.stderr);
  const pr = h.ghState(w).prs[0];
  assert.match(pr.body, /What and why\./);
  assert.match(pr.body, /checked: feat: body check on pr\/body-completed head 40 pr \[\]/);
  assert.strictEqual(h.runs(w), 1);
});
