'use strict';
// Installs Mergiraf (https://mergiraf.org, GPLv3), the syntax-aware merge driver the delivery uses to settle merge
// conflicts with the base before it asks an engine (sync.mergiraf). One binary, from the official Codeberg release,
// pinned to a version and to the SHA-256 of each file: a download that does not match is thrown away. It goes into
// <PARALLEL_PR_HOME>/bin (default ~/.parallel-pr/bin), which the delivery looks in first, so nothing on the PATH or in
// any git config changes.
//
//   node mergiraf-install.cjs          install unless a working Mergiraf is already there
//   node mergiraf-install.cjs --check  only say whether one is there (exit 0 yes, 1 no)
//
// Exit codes: 0 installed or already there; 1 failed (reason printed, nothing left behind); 2 no build for this machine.
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const common = require('./common.cjs');

const VERSION = '0.20.0';
const BASE_URL = 'https://codeberg.org/mergiraf/mergiraf/releases/download/v' + VERSION + '/';
// SHA-256 of each release file, computed from the v0.20.0 release. Linux uses the static (musl) builds.
const PINS = {
  'mergiraf_x86_64-pc-windows-gnu.zip': '4f5e77e973febda3cacd2b52f0c0b2756854e2bff1377af69159cf0aa4051397',
  'mergiraf_x86_64-unknown-linux-musl.tar.gz': 'fc77469be936b02ab9021b984a3aebc9250a21ae3d264f2ef2198eb8b31b2a7b',
  'mergiraf_aarch64-unknown-linux-musl.tar.gz': '0f153dfa85a799c0d05ee7a21834d049b3595e367ed411a56f007bdb5de8c19d',
  'mergiraf_x86_64-apple-darwin.tar.gz': '86e5ef67c0212433238ad24dba86bee9495b6ed4c0f9695e2533c4f56017c7e4',
  'mergiraf_aarch64-apple-darwin.tar.gz': '641b8a0c379d56b8b4b61070e60c3dac6e1a2fba5b59edd374a9e795b992ee5b',
};

// PURE. The release file for this machine, or null when there is no build for it.
function assetFor(platform, arch) {
  const cpu = { x64: 'x86_64', arm64: 'aarch64' }[arch];
  if (!cpu) return null;
  if (platform === 'win32') return cpu === 'x86_64' ? 'mergiraf_x86_64-pc-windows-gnu.zip' : null;
  if (platform === 'linux') return 'mergiraf_' + cpu + '-unknown-linux-musl.tar.gz';
  if (platform === 'darwin') return 'mergiraf_' + cpu + '-apple-darwin.tar.gz';
  return null;
}

// Where the delivery looks first.
function binPath(platform) {
  return path.join(common.parallelHome(), 'bin', (platform || process.platform) === 'win32' ? 'mergiraf.exe' : 'mergiraf');
}

function works(bin) {
  return fs.existsSync(bin) && common.run(bin, ['--version'], { timeout: 20000 }).status === 0;
}

// Unpacks the archive into dir. Windows: its own tar (bsdtar reads zip); PowerShell when that is missing.
function extract(archive, dir) {
  if (process.platform === 'win32') {
    const sysTar = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe');
    if (fs.existsSync(sysTar) && common.run(sysTar, ['-xf', archive, '-C', dir], { timeout: 120000 }).status === 0) return true;
    const ps = common.run('powershell', ['-NoProfile', '-NonInteractive', '-Command',
      'Expand-Archive -LiteralPath $env:MG_ARCHIVE -DestinationPath $env:MG_DIR -Force'],
    { timeout: 120000, env: { MG_ARCHIVE: archive, MG_DIR: dir } });
    return ps.status === 0;
  }
  return common.run('tar', ['-xzf', archive, '-C', dir], { timeout: 120000 }).status === 0;
}

function findBinary(dir, name) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, entry.name);
    if (entry.isDirectory()) { const f = findBinary(p, name); if (f) return f; } else if (entry.name === name) return p;
  }
  return null;
}

// Downloads, checks the pin, unpacks and puts the binary in place. `opts` lets the tests point it elsewhere:
// { platform, arch, fetchImpl, pins, baseUrl, runs }. Returns { ok, status, bin, message }.
async function install(opts) {
  const o = opts || {};
  const platform = o.platform || process.platform;
  const bin = binPath(platform);
  const runs = o.runs || works;
  if (runs(bin)) return { ok: true, status: 0, bin, message: 'Mergiraf is already installed: ' + bin };
  const asset = assetFor(platform, o.arch || process.arch);
  if (!asset) return { ok: false, status: 2, bin, message: 'no Mergiraf build for ' + platform + '/' + (o.arch || process.arch) + '; conflicts go to the review engine' };
  const pin = (o.pins || PINS)[asset];
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mergiraf-install-'));
  try {
    const res = await (o.fetchImpl || fetch)((o.baseUrl || BASE_URL) + asset, { redirect: 'follow' });
    if (!res.ok) return { ok: false, status: 1, bin, message: 'download failed: HTTP ' + res.status };
    const data = Buffer.from(await res.arrayBuffer());
    const sha = crypto.createHash('sha256').update(data).digest('hex');
    if (sha !== pin) return { ok: false, status: 1, bin, message: 'the download does not match the pinned SHA-256 of ' + asset + '; nothing installed' };
    const archive = path.join(tmp, asset);
    fs.writeFileSync(archive, data);
    const out = path.join(tmp, 'out');
    fs.mkdirSync(out);
    if (!extract(archive, out)) return { ok: false, status: 1, bin, message: 'could not unpack ' + asset };
    const found = findBinary(out, path.basename(bin));
    if (!found) return { ok: false, status: 1, bin, message: path.basename(bin) + ' not found in ' + asset };
    fs.mkdirSync(path.dirname(bin), { recursive: true });
    const staged = bin + '.new';
    fs.copyFileSync(found, staged);
    fs.chmodSync(staged, 0o755);
    fs.renameSync(staged, bin);
    if (!runs(bin)) { fs.rmSync(bin, { force: true }); return { ok: false, status: 1, bin, message: 'the installed binary does not run on this machine; removed' }; }
    return { ok: true, status: 0, bin, message: 'Mergiraf ' + VERSION + ' installed: ' + bin };
  } catch (e) {
    return { ok: false, status: 1, bin, message: 'install failed: ' + e.message };
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

async function main(argv) {
  if (argv.includes('--check')) {
    const there = works(binPath()) || common.run('mergiraf', ['--version'], { timeout: 20000, shell: process.platform === 'win32' }).status === 0;
    console.log(there ? 'Mergiraf is installed' : 'Mergiraf is not installed');
    return there ? 0 : 1;
  }
  const r = await install();
  (r.ok ? console.log : console.error)(r.message);
  return r.status;
}

module.exports = { VERSION, PINS, assetFor, binPath, install };

if (require.main === module) main(process.argv.slice(2)).then((code) => process.exit(code));
