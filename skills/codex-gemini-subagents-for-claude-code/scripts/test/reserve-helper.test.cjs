'use strict';
// reserveHelper must count the slots of other live helpers: with a limit of 1 and another
// live process already holding a slot, a new reservation is refused. Slots left by dead
// processes are cleaned and do not count.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { reserveHelper } = require('../cli-process.cjs');

function slotsDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'helper-slots-'));
}

test('refuses a reservation when another live helper holds the only slot', () => {
  const dir = slotsDir();
  try {
    fs.mkdirSync(path.join(dir, String(process.ppid))); // a live process other than us
    assert.throws(() => reserveHelper(dir, 1), /all helper slots are occupied \(limit 1\)/);
    assert.ok(!fs.existsSync(path.join(dir, String(process.pid))), 'own slot is released after a refusal');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('allows a reservation within the limit and releases it', () => {
  const dir = slotsDir();
  try {
    fs.mkdirSync(path.join(dir, String(process.ppid)));
    const release = reserveHelper(dir, 2);
    assert.ok(fs.existsSync(path.join(dir, String(process.pid))));
    release();
    assert.ok(!fs.existsSync(path.join(dir, String(process.pid))));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('slots of dead processes are removed and do not count', () => {
  const dir = slotsDir();
  try {
    const dead = '2147483646'; // far above any real pid
    fs.mkdirSync(path.join(dir, dead));
    const release = reserveHelper(dir, 1);
    assert.ok(!fs.existsSync(path.join(dir, dead)), 'dead slot was cleaned');
    release();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('names that are not pids are ignored', () => {
  const dir = slotsDir();
  try {
    fs.mkdirSync(path.join(dir, 'notes'));
    const release = reserveHelper(dir, 1);
    release();
    assert.ok(fs.existsSync(path.join(dir, 'notes')));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
