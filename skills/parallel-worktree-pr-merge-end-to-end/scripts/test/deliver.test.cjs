'use strict';
const test = require('node:test');
const assert = require('node:assert');
const http = require('http');
const d = require('../deliver.cjs');
const cl = require('../cleanup.cjs');

test('dependencyChanges: key order is not a change, unreadable files and peer metadata are', () => {
  const base = { 'order/package.json': '{"dependencies":{"a":"1","b":"2"}}', 'meta/package.json': '{}',
    'ov/package.json': '{"overrides":{"left-pad@^1":"1.1.0","left-pad@>=1 <2":"1.2.0"}}' };
  const head = { 'order/package.json': '{"dependencies":{"b":"2","a":"1"}}', 'meta/package.json': '{"peerDependenciesMeta":{"x":{"optional":true}}}',
    'ov/package.json': '{"overrides":{"left-pad@>=1 <2":"1.2.0","left-pad@^1":"1.1.0"}}' };
  const files = ['order/package.json', 'meta/package.json', 'ov/package.json', 'gone/package.json', 'café/package-lock.json'];
  assert.deepStrictEqual(d.dependencyChanges(files, (f) => base[f] ?? null, (f) => head[f] ?? null),
    ['meta/package.json', 'ov/package.json', 'gone/package.json', 'café/package-lock.json']);
});

test('dependencyChanges: lockfiles and dependency fields count, scripts-only package.json edits do not', () => {
  const base = { 'package.json': JSON.stringify({ scripts: { t: 'a' }, dependencies: { x: '1' } }),
    'web/package.json': JSON.stringify({ dependencies: { y: '1' } }) };
  const head = { 'package.json': JSON.stringify({ scripts: { t: 'b' }, dependencies: { x: '1' } }),
    'web/package.json': JSON.stringify({ dependencies: { y: '2' } }), 'new/package.json': '{}', 'bad/package.json': '{' };
  const read = (map) => (f) => (Object.hasOwn(map, f) ? map[f] : null);
  const files = ['package.json', 'web/package.json', 'new/package.json', 'bad/package.json', 'package-lock.json',
    'sub/yarn.lock', '.npmrc', 'src/app.js', 'docs/package.json.md'];
  assert.deepStrictEqual(d.dependencyChanges(files, read(base), read(head)),
    ['web/package.json', 'new/package.json', 'bad/package.json', 'package-lock.json', 'sub/yarn.lock', '.npmrc']);
});

test('needRetest: base moved or code changed since the tests; review files do not count', () => {
  const same = { testedHead: 'h1', testedBase: 'b1', head: 'h1', baseNow: 'b1', filesSinceTested: [] };
  assert.strictEqual(d.needRetest(same), false);
  assert.strictEqual(d.needRetest(Object.assign({}, same, { testedHead: null })), true, 'never tested');
  assert.strictEqual(d.needRetest(Object.assign({}, same, { baseNow: 'b2' })), true, 'base moved');
  assert.strictEqual(d.needRetest(Object.assign({}, same, { head: 'h2', filesSinceTested: ['src/x.js'] })), true, 'code changed');
  assert.strictEqual(d.needRetest(Object.assign({}, same, { head: 'h2', filesSinceTested: ['reviews/REVIEW-PR1.md'] })), false, 'only the review file');
});

test('decideGate: every rule can refuse', () => {
  const good = { pushed: true, upToDate: true, testsGreen: true, reviewRequired: true, review: { ok: true } };
  assert.strictEqual(d.decideGate(good).ok, true);
  assert.strictEqual(d.decideGate(Object.assign({}, good, { pushed: false })).ok, false);
  assert.strictEqual(d.decideGate(Object.assign({}, good, { upToDate: false })).ok, false);
  assert.strictEqual(d.decideGate(Object.assign({}, good, { testsGreen: false })).ok, false);
  assert.strictEqual(d.decideGate(Object.assign({}, good, { review: { ok: false, reason: 'blocked' } })).ok, false);
  assert.strictEqual(d.decideGate(Object.assign({}, good, { review: null })).ok, false, 'review required but absent');
  assert.strictEqual(d.decideGate(Object.assign({}, good, { reviewRequired: false, review: null })).ok, true, 'review not required');
});

test('isDocsOnly, dirtyFiles, shellQuote', () => {
  assert.strictEqual(d.isDocsOnly(['README.md', 'docs/a.png']), true);
  assert.strictEqual(d.isDocsOnly(['README.md', 'src/a.js']), false);
  assert.strictEqual(d.isDocsOnly([]), false);
  assert.deepStrictEqual(d.dirtyFiles('?? node_modules\n M src/a.js\n', ['node_modules']), ['src/a.js']);
  assert.strictEqual(d.shellQuote("a'b"), "'a'\\''b'");
});

test('inWindow: inside, outside, crossing midnight, time zone', () => {
  const t = (iso) => new Date(iso);
  assert.strictEqual(d.inWindow(t('2030-01-01T04:00:00Z'), '03:00-05:30', 'UTC'), true);
  assert.strictEqual(d.inWindow(t('2030-01-01T06:00:00Z'), '03:00-05:30', 'UTC'), false);
  assert.strictEqual(d.inWindow(t('2030-01-01T23:30:00Z'), '22:00-02:00', 'UTC'), true);
  assert.strictEqual(d.inWindow(t('2030-01-01T12:00:00Z'), '22:00-02:00', 'UTC'), false);
  assert.strictEqual(d.inWindow(t('2030-01-01T06:00:00Z'), '03:00-05:30', 'America/Sao_Paulo'), true, '06:00 UTC is 03:00 there');
  assert.strictEqual(d.inWindow(t('2030-01-01T06:00:00Z'), null, 'UTC'), true);
});

test('checkHealth against a local server', async () => {
  let hits = 0;
  const srv = http.createServer((req, res) => { hits++; res.statusCode = hits < 2 ? 503 : 200; res.end('ok'); });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const url = 'http://127.0.0.1:' + srv.address().port + '/health';
  try {
    const ok = await d.checkHealth(url, { attempts: 3, delayMs: 20 });
    assert.strictEqual(ok.ok, true);
    const bad = await d.checkHealth('http://127.0.0.1:1/none', { attempts: 2, delayMs: 10 });
    assert.strictEqual(bad.ok, false);
  } finally {
    srv.close();
  }
});

test('decideCleanup: a new empty branch is not "merged"', () => {
  assert.strictEqual(cl.decideCleanup({ dirty: false, logEmpty: true, prMerged: true }).remove, true);
  assert.strictEqual(cl.decideCleanup({ dirty: false, logEmpty: true, prMerged: false }).remove, false);
  assert.strictEqual(cl.decideCleanup({ dirty: false, logEmpty: true, prMerged: null }).remove, false);
  assert.strictEqual(cl.decideCleanup({ dirty: false, logEmpty: false, prMerged: true }).remove, false);
  assert.strictEqual(cl.decideCleanup({ dirty: true, logEmpty: true, prMerged: true }).remove, false);
});
