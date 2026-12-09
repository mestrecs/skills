'use strict';
// A defect log the delivery writes itself (off by default: `"defectLogAuto": true`).
//   A fix gets its entry when it is delivered, with status AWAITING-PROOF.
//   The entry becomes FIXED only with a proof, written by `defect-log.cjs promote` or `deliver --proof`.
// The file is plain Markdown at `defectLog` (default docs/DEFECTS.md):
//   ## DEF-3: <title>
//   **Status:** AWAITING-PROOF | FIXED
//   **Branch:** <branch>
//   **Files:** `a`, `b`
//   **Proof:** pending | <what was checked, where>
// Exit: 0 done, 2 usage error.
const fs = require('fs');
const path = require('path');
const common = require('./common.cjs');
const { loadConfig, repoRoot } = require('./config.cjs');

const FIX_TITLE = /^(?:fix|bugfix|hotfix)(?:\([^)]*\))?!?:/i;
const HEADER = '# Defects\n\nOne entry per fix. An entry is AWAITING-PROOF until someone checks the fix where it runs and writes the proof.\n';

// PURE. Is this PR title a defect fix?
function isFixTitle(title) {
  return FIX_TITLE.test(String(title).trim());
}

// PURE. Next id: DEF-<highest + 1>.
function nextId(text) {
  let max = 0;
  for (const m of String(text).matchAll(/^## DEF-(\d+)\b/gm)) max = Math.max(max, Number(m[1]));
  return 'DEF-' + (max + 1);
}

// PURE. The id of the entry already written for this branch, if any.
function findByBranch(text, branch) {
  const re = /^## (DEF-\d+)\b[^\n]*\n(?:[^\n#][^\n]*\n|\n)*?\*\*Branch:\*\* ([^\n]+)\n/gm;
  let m;
  while ((m = re.exec(String(text)))) if (m[2].trim() === branch) return m[1];
  return null;
}

function oneLine(s) {
  return String(s).replace(/\s+/g, ' ').trim();
}

// PURE. Append an entry. `proof` empty -> AWAITING-PROOF.
function addEntry(text, e) {
  const base = String(text || '').trim() ? String(text).replace(/\s*$/, '\n') : HEADER;
  const id = nextId(base);
  const files = e.files.slice(0, 12).map((f) => '`' + f + '`').join(', ') + (e.files.length > 12 ? ', and ' + (e.files.length - 12) + ' more' : '');
  const entry = ['', '## ' + id + ': ' + oneLine(e.title), '',
    '**Status:** ' + (e.proof ? 'FIXED' : 'AWAITING-PROOF'),
    '**Branch:** ' + e.branch,
    '**Files:** ' + files,
    '**Proof:** ' + (e.proof ? oneLine(e.proof) : 'pending'), ''].join('\n');
  return { id, text: base + entry };
}

// PURE. Promote an entry to FIXED with its proof. Throws when the entry or the proof is missing.
function promote(text, id, proof) {
  if (!oneLine(proof || '')) throw new Error('a proof is required: say what was checked and where');
  const start = String(text).search(new RegExp('^## ' + id + '\\b', 'm'));
  if (start < 0) throw new Error(id + ' is not in the defect log');
  const rest = String(text).slice(start);
  const end = rest.slice(3).search(/^## /m);
  let block = end < 0 ? rest : rest.slice(0, end + 3);
  const tail = end < 0 ? '' : rest.slice(end + 3);
  if (!/^\*\*Status:\*\*/m.test(block) || !/^\*\*Proof:\*\*/m.test(block)) throw new Error(id + ' has no Status or Proof line');
  block = block.replace(/^\*\*Status:\*\*.*$/m, '**Status:** FIXED').replace(/^\*\*Proof:\*\*.*$/m, () => '**Proof:** ' + oneLine(proof));
  return String(text).slice(0, start) + block + tail;
}

// I/O. Write the entry for the current branch and commit that one file. Returns { id, created } or null when it does not apply.
function recordFix(dir, cfg, title, files, proof) {
  if (!cfg.defectLogAuto || !isFixTitle(title)) return null;
  const rel = cfg.defectLog;
  const file = path.join(dir, rel);
  const branch = common.gitOut(dir, ['rev-parse', '--abbrev-ref', 'HEAD']);
  const text = fs.existsSync(file) ? fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n') : '';
  const existing = findByBranch(text, branch);
  if (existing) {
    if (!proof) return { id: existing, created: false };
    fs.writeFileSync(file, promote(text, existing, proof));
    commitFile(dir, rel, 'docs: defect log ' + existing + ' fixed, with proof');
    return { id: existing, created: false, promoted: true };
  }
  const added = addEntry(text, { title, branch, files, proof });
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, added.text);
  commitFile(dir, rel, 'docs: defect log ' + added.id + (proof ? ' fixed, with proof' : ' awaiting proof'));
  return { id: added.id, created: true };
}

function commitFile(dir, rel, message) {
  const add = common.git(dir, ['--literal-pathspecs', 'add', '--', rel]);
  if (add.status !== 0) throw new Error('could not stage the defect log: ' + add.stderr.trim());
  const c = common.git(dir, ['--literal-pathspecs', 'commit', '-m', message, '--', rel]);
  if (c.status !== 0) throw new Error('could not commit the defect log: ' + (c.stderr || c.stdout).trim());
}

function main(argv) {
  const [cmd, id, ...rest] = argv;
  if (cmd !== 'promote' || !id) { console.error('usage: defect-log.cjs promote <DEF-n> --proof "<what was checked, where>" [--dir <path>]'); return 2; }
  let parsed;
  try { parsed = common.parseFlags(rest, { proof: 'string', dir: 'string' }); } catch (e) { console.error(e.message); return 2; }
  const dir = path.resolve(parsed.flags.dir || process.cwd());
  let cfg;
  try { cfg = loadConfig(repoRoot(dir)); } catch (e) { console.error(e.message); return 2; }
  const file = path.join(repoRoot(dir), cfg.defectLog);
  try {
    fs.writeFileSync(file, promote(fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n'), id, parsed.flags.proof));
  } catch (e) { console.error(e.message); return 2; }
  console.log(id + ' is FIXED in ' + cfg.defectLog + ' (commit it by name)');
  return 0;
}

module.exports = { isFixTitle, nextId, findByBranch, addEntry, promote, recordFix };

if (require.main === module) process.exit(main(process.argv.slice(2)));
