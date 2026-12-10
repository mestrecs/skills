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

// Field report (2026-12-10): no quota file was ever written, so pickEngine saw no quota, set solo, and every review ran
// alone (one queued 9 minutes) while maxParallel allowed 3. The quota now comes from the seats' recorded sessions.
function sessionLine(win, week, winReset, weekReset) {
  return JSON.stringify({ payload: { type: 'token_count', rate_limits: {
    primary: { used_percent: win, resets_at: winReset }, secondary: { used_percent: week, resets_at: weekReset } } } });
}
function seatWith(lines) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'seat-quota-'));
  const dir = path.join(home, 'sessions', '2026', '12', '10');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'rollout-a.jsonl'), lines.join('\n') + '\n');
  return home;
}

test('lastRateLimits: the last reading wins; a window whose reset passed counts 0', () => {
  const now = 1000;
  assert.deepStrictEqual(r.lastRateLimits([sessionLine(10, 5, 2000, 9000), sessionLine(36, 10, 2000, 9000)], now), { windowPct: 36, weekPct: 10 });
  assert.deepStrictEqual(r.lastRateLimits([sessionLine(80, 50, 900, 9000)], now), { windowPct: 0, weekPct: 50 });
  assert.strictEqual(r.lastRateLimits(['not json', JSON.stringify({ payload: { type: 'token_count' } })], now), null);
});

test('codexSeatsQuota: the seat with the most room wins; no readable seat = null (one at a time, as before)', () => {
  const far = 4e9;
  const busy = seatWith([sessionLine(36, 10, far, far)]);
  const full = seatWith([sessionLine(0, 99, far, far)]);
  const free = seatWith([sessionLine(5, 1, far, far)]);
  const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'seat-quota-'));
  try {
    const q = r.codexSeatsQuota([{ name: 'busy', home: busy }, { name: 'full', home: full }, { name: 'free', home: free }], 1000 * 1000);
    assert.deepStrictEqual([q.seat, q.windowPct, q.weekPct], ['free', 5, 1]);
    assert.strictEqual(r.codexSeatsQuota([{ name: 'empty', home: empty }]), null);
    assert.strictEqual(r.codexSeatsQuota([]), null);
  } finally { for (const d of [busy, full, free, empty]) fs.rmSync(d, { recursive: true, force: true }); }
});

test('readQuota: no quota file + a readable seat = a quota, so pickEngine is no longer solo', () => {
  const far = 4e9;
  const seat = seatWith([sessionLine(36, 10, far, far)]);
  const esHome = fs.mkdtempSync(path.join(os.tmpdir(), 'es-home-'));
  const ppHome = fs.mkdtempSync(path.join(os.tmpdir(), 'pp-home-'));
  const before = process.env.PARALLEL_PR_HOME;
  try {
    fs.writeFileSync(path.join(esHome, 'config.json'), JSON.stringify({ codex: { accounts: [{ name: 'conta2', home: seat }] } }));
    process.env.PARALLEL_PR_HOME = ppHome;
    const q = r.readQuota('codex', { ENGINE_SWITCH_HOME: esHome });
    assert.deepStrictEqual([q.windowPct, q.weekPct, q.seat], [36, 10, 'conta2']);
    const pick = r.pickEngine({ engines: ['codex'], codex: { maxWindowPct: 90, maxWeekPct: 80 } }, { codex: true }, { codex: q }, []);
    assert.strictEqual(pick && pick.solo, false, 'with a quota under the ceilings the review may run in parallel');
    assert.strictEqual(r.readQuota('gemini', { ENGINE_SWITCH_HOME: esHome }), null, 'other engines unchanged');
  } finally {
    if (before === undefined) delete process.env.PARALLEL_PR_HOME; else process.env.PARALLEL_PR_HOME = before;
    for (const d of [seat, esHome, ppHome]) fs.rmSync(d, { recursive: true, force: true });
  }
});

test('runAcrossSeats: a seat out of credits that left edits hands over once the edits are undone', () => {
  const tried = [];
  let dirty = false;
  let discards = 0;
  const ran = r.runAcrossSeats([{ name: 'a', home: '/a' }, { name: 'b', home: '/b' }],
    (s) => { tried.push(s.name); dirty = true; return s.name === 'a' ? noCredit : ok; },
    () => !dirty, () => { discards++; dirty = false; return true; });
  assert.deepStrictEqual(tried, ['a', 'b']);
  assert.strictEqual(discards, 1);
  assert.strictEqual(ran.seat.name, 'b');
});

test('runAcrossSeats: edits left by a non-quota failure, or that cannot be undone, still stop the rotation', () => {
  const crash = { status: 1, stdout: '', stderr: 'TypeError: boom' };
  for (const [res, undo] of [[crash, () => true], [noCredit, () => false], [noCredit, undefined]]) {
    const tried = [];
    r.runAcrossSeats([{ name: 'a', home: '/a' }, { name: 'b', home: '/b' }],
      (s) => { tried.push(s.name); return res; }, () => false, undo);
    assert.deepStrictEqual(tried, ['a']);
  }
});

test('seatExhausted: credits, usage and rate limits count; a clean exit or another error does not', () => {
  assert.strictEqual(r.seatExhausted(noCredit), true);
  assert.strictEqual(r.seatExhausted({ status: 1, stderr: "You've hit your usage limit." }), true);
  assert.strictEqual(r.seatExhausted({ status: 1, stdout: 'stream error: 429 Too Many Requests' }), true);
  assert.strictEqual(r.seatExhausted({ status: 1, stderr: 'TypeError: boom' }), false);
  assert.strictEqual(r.seatExhausted({ status: 0, stdout: 'mentions rate limit in the review text' }), false);
});

test('orderSeatsByRoom: most room first; unreadable seats keep their place after the read ones', () => {
  const readings = { busy: { windowPct: 36, weekPct: 10 }, full: { windowPct: 0, weekPct: 99 }, free: { windowPct: 0, weekPct: 1 } };
  const seats = ['busy', 'none', 'full', 'free', 'boom'].map((name) => ({ name, home: '/' + name }));
  const order = r.orderSeatsByRoom(seats, (s) => { if (s.name === 'boom') throw new Error('x'); return readings[s.name] || null; });
  assert.deepStrictEqual(order.map((s) => s.name), ['free', 'busy', 'full', 'none', 'boom']);
  assert.deepStrictEqual(r.orderSeatsByRoom([], () => null), []);
});
