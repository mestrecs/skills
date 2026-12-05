'use strict';
// reserveHelper caps how many Codex/Gemini helpers run at once (codex.maxConcurrent,
// gemini.maxConcurrent). Each running helper holds a folder named after its pid.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { reserveHelper } = require('../cli-process.cjs');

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

test('a start that finds the lock busy waits for it, then decides', () => withDir((dir) => {
  const lock = path.join(dir, 'lock');
  fs.mkdirSync(lock);
  let waits = 0;
  const release = reserveHelper(dir, 1, { wait: () => { waits++; fs.rmdirSync(lock); } });
  assert.strictEqual(waits, 1);
  assert.ok(fs.existsSync(own(dir)));
  release();
}));

test('a lock left by a crashed start is ignored after 10 seconds', () => withDir((dir) => {
  const lock = path.join(dir, 'lock');
  fs.mkdirSync(lock);
  const old = new Date(Date.now() - 60000);
  fs.utimesSync(lock, old, old);
  const release = reserveHelper(dir, 1, { wait: () => assert.fail('should not wait for a stale lock') });
  release();
}));

test('a lock busy for longer than the wait limit is an error, not an admission', () => withDir((dir) => {
  fs.mkdirSync(path.join(dir, 'lock'));
  assert.throws(() => reserveHelper(dir, 1, { lockWaitMs: 0, wait: () => {} }), /lock stayed busy/);
  assert.ok(!fs.existsSync(own(dir)));
}));

// Two real processes, both started before either decides. The lock makes the outcome
// deterministic: one is admitted, the other sees that slot and is refused.
test('two helpers asking for one slot at the same moment: exactly one is admitted', async () => {
  const dir = slotsDir();
  const lib = path.join(__dirname, '..', 'cli-process.cjs');
  const go = path.join(dir, 'go');
  const child = `
    const fs = require('fs');
    const { reserveHelper } = require(${JSON.stringify(lib)});
    while (!fs.existsSync(${JSON.stringify(go)})) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
    try {
      const release = reserveHelper(${JSON.stringify(dir)}, 1);
      process.stdout.write('OK');
      setTimeout(release, 3000);
    } catch (err) { process.stdout.write(/occupied/.test(err.message) ? 'FULL' : 'ERR ' + err.message); }`;
  const started = [];
  const run = () => new Promise((resolve, reject) => {
    const p = spawn(process.execPath, ['-e', child]);
    started.push(p);
    let out = '';
    p.stdout.on('data', (d) => { out += d; });
    p.on('error', reject);
    p.on('close', () => resolve(out));
  });
  try {
    const both = Promise.all([run(), run()]);
    await new Promise((r) => setTimeout(r, 500)); // both processes up and polling
    fs.writeFileSync(go, '');
    assert.deepStrictEqual((await both).sort(), ['FULL', 'OK']);
  } finally {
    for (const p of started) { try { p.kill(); } catch (_) {} }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
