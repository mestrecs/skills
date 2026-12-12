'use strict';
// The Mergiraf installer: picks the right release file, accepts only the pinned SHA-256, leaves nothing behind on a
// failure, and the delivery then finds the installed copy. No network: a fake fetch serves a small local archive.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const cp = require('child_process');
const crypto = require('crypto');

function freshHome() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'mg-install-'));
  process.env.PARALLEL_PR_HOME = path.join(home, 'pp');
  delete process.env.PARALLEL_PR_BIN_MERGIRAF;
  for (const k of Object.keys(require.cache)) if (/mergiraf-install|sync-resolve/.test(k)) delete require.cache[k];
  return { home, mi: require('../mergiraf-install.cjs') };
}

// A .tar.gz with one small file named like the binary. bsdtar (Windows) and GNU/BSD tar read it whatever the name.
function archiveWith(dir, binName) {
  const src = path.join(dir, 'src');
  fs.mkdirSync(src, { recursive: true });
  fs.writeFileSync(path.join(src, binName), 'fake mergiraf\n');
  const out = path.join(dir, 'pkg.tgz');
  const tar = process.platform === 'win32' ? path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe') : 'tar';
  cp.execFileSync(tar, ['-czf', out, '-C', src, binName]);
  return fs.readFileSync(out);
}

const fakeFetch = (data, seen) => async (url) => {
  if (seen) seen.push(url);
  return { ok: true, status: 200, arrayBuffer: async () => data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) };
};

test('assetFor: one pinned release file per supported machine, null otherwise', () => {
  const { mi } = freshHome();
  assert.strictEqual(mi.assetFor('win32', 'x64'), 'mergiraf_x86_64-pc-windows-gnu.zip');
  assert.strictEqual(mi.assetFor('linux', 'x64'), 'mergiraf_x86_64-unknown-linux-musl.tar.gz');
  assert.strictEqual(mi.assetFor('linux', 'arm64'), 'mergiraf_aarch64-unknown-linux-musl.tar.gz');
  assert.strictEqual(mi.assetFor('darwin', 'arm64'), 'mergiraf_aarch64-apple-darwin.tar.gz');
  assert.strictEqual(mi.assetFor('darwin', 'x64'), 'mergiraf_x86_64-apple-darwin.tar.gz');
  assert.strictEqual(mi.assetFor('win32', 'arm64'), null);
  assert.strictEqual(mi.assetFor('freebsd', 'x64'), null);
  assert.strictEqual(mi.assetFor('linux', 'ia32'), null);
  for (const p of ['win32', 'linux', 'darwin']) for (const a of ['x64', 'arm64']) {
    const asset = mi.assetFor(p, a);
    if (asset) assert.match(mi.PINS[asset], /^[0-9a-f]{64}$/, asset + ' has a pin');
  }
});

test('install: the pinned file is unpacked into PARALLEL_PR_HOME/bin and the delivery uses that copy', async () => {
  const { home, mi } = freshHome();
  try {
    const name = path.basename(mi.binPath());
    const data = archiveWith(home, name);
    const asset = mi.assetFor(process.platform, process.arch) || 'test.tgz';
    const seen = [];
    const r = await mi.install({ arch: process.arch, fetchImpl: fakeFetch(data, seen), pins: { [asset]: crypto.createHash('sha256').update(data).digest('hex') },
      baseUrl: 'https://example.invalid/', runs: (bin) => fs.existsSync(bin) && fs.readFileSync(bin, 'utf8') === 'fake mergiraf\n' });
    if (!mi.assetFor(process.platform, process.arch)) { assert.strictEqual(r.status, 2); return; }
    assert.strictEqual(r.ok, true, r.message);
    assert.deepStrictEqual(seen, ['https://example.invalid/' + asset]);
    assert.strictEqual(fs.readFileSync(mi.binPath(), 'utf8'), 'fake mergiraf\n');
    assert.strictEqual(fs.existsSync(mi.binPath() + '.new'), false, 'no staging file left');
    const sr = require('../sync-resolve.cjs');
    const cmd = sr.mergirafCommand();
    assert.strictEqual(cmd.cmd, mi.binPath(), 'the delivery runs the installed copy');
    assert.ok(cmd.driver.includes(mi.binPath().replace(/\\/g, '/')), 'and git gets it as the merge driver');
    const again = await mi.install({ fetchImpl: () => { throw new Error('must not download again'); }, runs: (bin) => fs.existsSync(bin) });
    assert.strictEqual(again.ok, true);
    assert.match(again.message, /already installed/);
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

test('install: a download that does not match the pin is thrown away and nothing is installed', async () => {
  const { home, mi } = freshHome();
  try {
    if (!mi.assetFor(process.platform, process.arch)) return;
    const data = archiveWith(home, path.basename(mi.binPath()));
    const r = await mi.install({ fetchImpl: fakeFetch(data), runs: (bin) => fs.existsSync(bin) });
    assert.strictEqual(r.ok, false);
    assert.strictEqual(r.status, 1);
    assert.match(r.message, /does not match the pinned SHA-256/);
    assert.strictEqual(fs.existsSync(mi.binPath()), false);
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

test('install: a binary that does not run is removed again; an HTTP error installs nothing', async () => {
  const { home, mi } = freshHome();
  try {
    if (!mi.assetFor(process.platform, process.arch)) return;
    const data = archiveWith(home, path.basename(mi.binPath()));
    const asset = mi.assetFor(process.platform, process.arch);
    const pins = { [asset]: crypto.createHash('sha256').update(data).digest('hex') };
    const broken = await mi.install({ fetchImpl: fakeFetch(data), pins, runs: () => false });
    assert.strictEqual(broken.ok, false);
    assert.match(broken.message, /does not run/);
    assert.strictEqual(fs.existsSync(mi.binPath()), false);
    const http = await mi.install({ fetchImpl: async () => ({ ok: false, status: 404 }), pins, runs: () => false });
    assert.strictEqual(http.ok, false);
    assert.match(http.message, /HTTP 404/);
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});
