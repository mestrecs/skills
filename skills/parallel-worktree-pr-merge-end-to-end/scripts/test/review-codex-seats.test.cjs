'use strict';
// Field report (2026-12-10): the delivery review ran Codex only on the inherited seat. That seat was out of credits,
// so every review went straight to the next engine while three other configured seats were free.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const r = require('../review.cjs');
const common = require('../common.cjs');

const ok = { status: 0, stdout: 'Looked.\nVERDICT: APPROVE' };
const noCredit = { status: 1, stdout: '', stderr: 'ERROR: Your workspace is out of credits.' };

test('runAcrossSeats: a seat out of credits hands over to the next one', () => {
  const tried = [];
  const ran = r.runAcrossSeats([{ name: 'a', home: '/a' }, { name: 'b', home: '/b' }, { name: 'c', home: '/c' }],
    (s) => { tried.push(s.name); return s.name === 'a' ? noCredit : ok; }, () => true);
  assert.deepStrictEqual(tried, ['a', 'b']);
  assert.strictEqual(ran.seat.name, 'b');
  assert.strictEqual(ran.res, ok);
  assert.deepStrictEqual(ran.failed.map((f) => [f.name, f.exit]), [['a', 1]]);
  assert.match(ran.failed[0].error, /out of credits/);
});

test('runAcrossSeats: a seat that exits 0 without a verdict line is recorded with that reason', () => {
  const ran = r.runAcrossSeats([{ name: 'a', home: '/a' }, { name: 'b', home: '/b' }],
    (s) => (s.name === 'a' ? { status: 0, stdout: 'thinking...' } : ok), () => true);
  assert.strictEqual(ran.seat.name, 'b');
  assert.deepStrictEqual(ran.failed.map((f) => f.name), ['a']);
  assert.match(ran.failed[0].error, /no verdict line/);
});

test('runAcrossSeats: a seat that touched the worktree stops the rotation', () => {
  const tried = [];
  const ran = r.runAcrossSeats([{ name: 'a', home: '/a' }, { name: 'b', home: '/b' }],
    (s) => { tried.push(s.name); return noCredit; }, () => false);
  assert.deepStrictEqual(tried, ['a']);
  assert.strictEqual(ran.res.status, 1);
});

test('runAcrossSeats: every seat fails, the last failure comes back; no seats, one inherited run', () => {
  const ran = r.runAcrossSeats([{ name: 'a', home: '/a' }, { name: 'b', home: '/b' }], () => noCredit, () => true);
  assert.strictEqual(ran.seat.name, 'b');
  assert.strictEqual(ran.res.status, 1);
  const seen = [];
  const one = r.runAcrossSeats([], (s) => { seen.push(s); return ok; }, () => true);
  assert.deepStrictEqual(seen, [null]);
  assert.strictEqual(one.seat, null);
});

test('runAcrossSeats: exit 0 without a verdict is not a usable answer', () => {
  const tried = [];
  r.runAcrossSeats([{ name: 'a', home: '/a' }, { name: 'b', home: '/b' }],
    (s) => { tried.push(s.name); return s.name === 'a' ? { status: 0, stdout: 'thoughts, no verdict' } : ok; }, () => true);
  assert.deepStrictEqual(tried, ['a', 'b']);
});

test('codexSeats: reads codex.accounts from the cross-model config; broken or missing config means none', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'seats-'));
  try {
    assert.deepStrictEqual(r.codexSeats({ ENGINE_SWITCH_HOME: home }), []);
    fs.writeFileSync(path.join(home, 'config.json'), '{ not json');
    assert.deepStrictEqual(r.codexSeats({ ENGINE_SWITCH_HOME: home }), []);
    fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({ codex: { accounts: [
      { name: 'one', home: '/h/one' }, { name: 'blank', home: ' ' }, { home: '/no-name' }, { name: 'two', home: '/h/two' },
    ] } }));
    assert.deepStrictEqual(r.codexSeats({ ENGINE_SWITCH_HOME: home }).map((a) => a.name), ['one', 'two']);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('common.run: a key passed in env survives the same key in unset (the seat home is the one the seat runs on)', () => {
  const saved = process.env.CODEX_HOME;
  process.env.CODEX_HOME = '/inherited/home';
  try {
    const out = common.run(process.execPath, ['-e', 'process.stdout.write(process.env.CODEX_HOME || "")'],
      { env: { CODEX_HOME: '/seat/home' }, unset: ['CODEX_HOME', 'CODEX_API_KEY', 'OPENAI_API_KEY', 'CODEX_ACCESS_TOKEN'] });
    assert.strictEqual(out.stdout, '/seat/home');
    const sem = common.run(process.execPath, ['-e', 'process.stdout.write(process.env.CODEX_HOME || "none")'], { unset: ['CODEX_HOME'] });
    assert.strictEqual(sem.stdout, 'none');
  } finally {
    if (saved === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = saved;
  }
});

test('common.run: unset drops inherited keys (any case) and keeps the seat home', () => {
  const saved = process.env.OPENAI_API_KEY;
  process.env.OPENAI_API_KEY = 'inherited-placeholder';
  try {
    const out = common.run(process.execPath, ['-e', 'process.stdout.write(JSON.stringify({k: process.env.OPENAI_API_KEY || null, h: process.env.CODEX_HOME || null}))'],
      { env: { CODEX_HOME: '/seat/home' }, unset: ['CODEX_API_KEY', 'OPENAI_API_KEY'] });
    assert.deepStrictEqual(JSON.parse(out.stdout), { k: null, h: '/seat/home' });
  } finally {
    if (saved === undefined) delete process.env.OPENAI_API_KEY; else process.env.OPENAI_API_KEY = saved;
  }
});
