'use strict';
// reserveHelper caps how many Codex/Gemini helpers run at once (codex.maxConcurrent,
// gemini.maxConcurrent). Each running helper holds a folder named after its pid.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { reserveHelper, _dropLock } = require('../cli-process.cjs');

function slotsDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'helper-slots-'));
}
function withDir(fn) {
  const dir = slotsDir();
  try { return fn(dir); } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}
const own = (dir) => path.join(dir, String(process.pid));

test('refuses when another live helper holds the only slot, and leaves nothing behind', () => withDir((dir) => {
  fs.mkdirSync(path.join(dir, String(process.ppid))); // a live process other than us
  assert.throws(() => reserveHelper(dir, 1), /all helper slots are occupied \(limit 1\)/);
  assert.ok(!fs.existsSync(own(dir)), 'no slot of ours after a refusal');
  assert.ok(!fs.existsSync(path.join(dir, 'lock')), 'lock released after a refusal');
}));

test('admits within the limit and the release frees the slot', () => withDir((dir) => {
  fs.mkdirSync(path.join(dir, String(process.ppid)));
  const release = reserveHelper(dir, 2);
  assert.ok(fs.existsSync(own(dir)));
  assert.ok(!fs.existsSync(path.join(dir, 'lock')));
  release();
  assert.ok(!fs.existsSync(own(dir)));
}));

test('slots of dead processes are removed and do not count', () => withDir((dir) => {
  const dead = '2147483646'; // far above any real pid
  fs.mkdirSync(path.join(dir, dead));
  const release = reserveHelper(dir, 1);
  assert.ok(!fs.existsSync(path.join(dir, dead)));
  release();
}));

test('folders that are not pids are ignored', () => withDir((dir) => {
  fs.mkdirSync(path.join(dir, 'notes'));
  reserveHelper(dir, 1)();
  assert.ok(fs.existsSync(path.join(dir, 'notes')));
}));

test('a leftover slot with our own pid does not block or crash', () => withDir((dir) => {
  fs.mkdirSync(own(dir));
  const release = reserveHelper(dir, 1);
  release();
  assert.ok(!fs.existsSync(own(dir)));
}));

// A lock is a folder holding one owner file named "<pid>-<tag>".
function holdLock(dir, pid) {
  const lock = path.join(dir, 'lock');
  fs.mkdirSync(lock);
  fs.writeFileSync(path.join(lock, pid + '-held'), '');
  return lock;
}
const DEAD = 2147483646; // far above any real pid

test('a start that finds the lock held by a live process waits for it, then decides', () => withDir((dir) => {
  const lock = holdLock(dir, process.ppid);
  let waits = 0;
  const release = reserveHelper(dir, 1, { wait: () => {
    waits++;
    fs.unlinkSync(path.join(lock, process.ppid + '-held'));
    fs.rmdirSync(lock);
  } });
  assert.strictEqual(waits, 1);
  assert.ok(fs.existsSync(own(dir)));
  assert.ok(!fs.existsSync(lock));
  release();
}));

test('a lock whose owner is dead is taken over at once, whatever its age', () => withDir((dir) => {
  holdLock(dir, DEAD);
  const release = reserveHelper(dir, 1, { wait: () => assert.fail('should not wait for a dead owner') });
  assert.ok(fs.existsSync(own(dir)));
  release();
}));

test('a live holder keeps the lock however old it is', () => withDir((dir) => {
  const lock = holdLock(dir, process.ppid);
  const old = new Date(Date.now() - 600000);
  fs.utimesSync(lock, old, old);
  assert.throws(() => reserveHelper(dir, 1, { lockWaitMs: 0, wait: () => {} }), /lock stayed busy/);
  assert.ok(fs.existsSync(path.join(lock, process.ppid + '-held')), 'the live holder still owns the lock');
}));

// The interleaving a race test cannot force: B reads the dead owner, A takes over and
// publishes its own lock, then B removes what it read. A's lock must survive.
test('a late takeover of a dead owner never removes the lock another start just published', () => withDir((dir) => {
  const lock = holdLock(dir, process.ppid); // A's new lock, live owner
  _dropLock(lock, DEAD + '-held');           // B acting on what it read before
  assert.ok(fs.existsSync(path.join(lock, process.ppid + '-held')), 'A still owns the lock');
}));

test('an empty lock folder (a release half done) is removed and the start goes on', () => withDir((dir) => {
  fs.mkdirSync(path.join(dir, 'lock'));
  const release = reserveHelper(dir, 1, { wait: () => assert.fail('should not wait') });
  release();
  assert.deepStrictEqual(fs.readdirSync(dir), []);
}));

test('a lock busy for longer than the wait limit is an error, not an admission', () => withDir((dir) => {
  holdLock(dir, process.ppid);
  assert.throws(() => reserveHelper(dir, 1, { lockWaitMs: 0, wait: () => {} }), /lock stayed busy/);
  assert.ok(!fs.existsSync(own(dir)));
  assert.deepStrictEqual(fs.readdirSync(dir).sort(), ['lock'], 'no slot and no candidate left behind');
}));

// Two real processes, both started and polling before either decides. The lock makes the
// outcome deterministic: one is admitted, the other sees that slot and is refused.
async function race(dir, setup) {
  const lib = path.join(__dirname, '..', 'cli-process.cjs');
  const go = path.join(dir, 'go');
  if (setup) setup(dir);
  const child = (n) => `
    const fs = require('fs');
    const { reserveHelper } = require(${JSON.stringify(lib)});
    fs.writeFileSync(${JSON.stringify(path.join(dir, 'ready-'))} + ${n}, '');
    while (!fs.existsSync(${JSON.stringify(go)})) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2);
    try {
      const release = reserveHelper(${JSON.stringify(dir)}, 1);
      process.stdout.write('OK');
      setTimeout(release, 3000);
    } catch (err) { process.stdout.write(/occupied/.test(err.message) ? 'FULL' : 'ERR ' + err.message); }`;
  const started = [];
  const run = (n) => new Promise((resolve, reject) => {
    const p = spawn(process.execPath, ['-e', child(n)]);
    started.push(p);
    let out = '';
    p.stdout.on('data', (d) => { out += d; });
    p.on('error', reject);
    p.on('close', () => resolve(out));
  });
  try {
    const both = Promise.all([run(1), run(2)]);
    const until = Date.now() + 20000;
    while (!(fs.existsSync(path.join(dir, 'ready-1')) && fs.existsSync(path.join(dir, 'ready-2')))) {
      if (Date.now() > until) throw new Error('children did not start');
      await new Promise((r) => setTimeout(r, 10));
    }
    fs.writeFileSync(go, '');
    return (await both).sort();
  } finally {
    for (const p of started) { try { p.kill(); } catch (_) {} }
  }
}

test('two helpers asking for one slot at the same moment: exactly one is admitted', async () => {
  const dir = slotsDir();
  try { assert.deepStrictEqual(await race(dir), ['FULL', 'OK']); }
  finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('two helpers taking over the same dead lock at the same moment: exactly one is admitted', async () => {
  const dir = slotsDir();
  try { assert.deepStrictEqual(await race(dir, (d) => holdLock(d, DEAD)), ['FULL', 'OK']); }
  finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
