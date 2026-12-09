'use strict';
// The pull request text, written by the delivery itself.
//   node pr-body.cjs --dir <worktree> [--no-engine]      prints the body on stdout
// The mechanical part comes from git: commit subjects, files, functions touched, tests touched,
// whether the change touches a review path, and which pull requests of other repositories it cites.
// The two lines that need judgment (WHY and LEFT-OUT) come from one short engine call that reads
// text only. If no engine answers, those lines say so and delivery goes on: it never waits.
// Exit: 0 body printed, 2 usage error.
const path = require('path');
const common = require('./common.cjs');
const review = require('./review.cjs');
const { loadConfig, repoRoot } = require('./config.cjs');

const MAX_FILES_LISTED = 15;
const MAX_SYMBOLS_LISTED = 12;
const MAX_DIFF_FOR_ENGINE = 30000;
const ENGINE_TIMEOUT_MS = 4 * 60 * 1000;
const TEST_FILE = /(?:^|\/)(?:tests?|__tests__|specs?)\/|\.(?:test|spec)\.[^/]+$|(?:^|\/)test_[^/]+$|_test\.[^/]+$/;
const SECRET_FILE = /(?:^|\/)\.env(?:\.|$)|\.(?:pem|key|p12|pfx)$/i;

// PURE. Text that may reach an engine must not carry a secret.
function redact(text) {
  return String(text)
    .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g, '[redacted]')
    .replace(/\b(?:sk-[\w-]{20,}|gh[pousr]_\w{20,}|github_pat_\w{20,}|xox[abp]-[\w-]{8,}|AKIA[A-Z0-9]{16}|eyJ[\w-]{8,}\.[\w-]{8,}\.[\w-]{8,}|Bearer[ \t]+[\w./+=-]+)/gi, '[redacted]');
}

// PURE. Pull requests of other repositories cited as `owner/name#12` or `<folder>#12`.
function citations(text, submodules) {
  const found = [];
  for (const sub of submodules || []) {
    const names = [sub.repo, sub.path].filter(Boolean).map((n) => n.replace(/[.+^${}()|[\]\\]/g, '\\$&'));
    const re = new RegExp('(?:^|[^\\w/.-])(?:' + names.join('|') + ')#(\\d+)\\b', 'gi');
    let m;
    while ((m = re.exec(String(text)))) {
      if (!found.some((f) => f.sub === sub && f.number === Number(m[1]))) found.push({ sub, number: Number(m[1]) });
    }
  }
  return found;
}

// PURE. `git diff --numstat` lines -> [{ path, added, removed }].
function parseNumstat(text) {
  return String(text).split(/\r?\n/).filter(Boolean).map((line) => {
    const [a, r, ...rest] = line.split('\t');
    return { path: review.normPath(rest.join('\t')), added: a === '-' ? 0 : Number(a), removed: r === '-' ? 0 : Number(r) };
  });
}

// PURE. The mechanical body. `why` and `leftOut` are strings from the engine, or null.
function renderBody(i) {
  const files = i.files.map((f) => f.path);
  const tests = files.filter((f) => TEST_FILE.test(f));
  const risky = i.reviewRequired ? files.filter((f) => review.needsReview(i.reviewCfg, [f])) : [];
  const shown = i.files.slice(0, MAX_FILES_LISTED).map((f) => '`' + f.path + '` (+' + f.added + '/-' + f.removed + ')');
  const lines = [
    '## ' + i.title, '',
    '**Why:** ' + (i.why || '(not written: no engine answered; read the commits below)'),
    '**Left out:** ' + (i.leftOut || '(not written)'), '',
    '**What changed**',
    ...i.commits.map((c) => '- ' + c),
    '',
    '**Files (' + files.length + '):** ' + shown.join(', ') + (files.length > MAX_FILES_LISTED ? ', and ' + (files.length - MAX_FILES_LISTED) + ' more' : ''),
  ];
  if (i.symbols.length) lines.push('**Functions touched:** ' + i.symbols.slice(0, MAX_SYMBOLS_LISTED).map((s) => '`' + s + '`').join(', '));
  lines.push('**Tests touched:** ' + (tests.length ? tests.map((t) => '`' + t + '`').join(', ') : 'none'));
  lines.push('**Review:** ' + (i.reviewRequired
    ? 'required, touches review paths: ' + (risky.slice(0, 5).map((f) => '`' + f + '`').join(', ') || 'all changes')
    : 'not required, no review path touched'));
  for (const c of i.cited || []) lines.push('**Depends on:** `' + c.sub.repo + '#' + c.number + '`');
  lines.push('', '_Written by the delivery from the diff._');
  return lines.join('\n') + '\n';
}

// PURE. The text-only question for the short engine.
function judgmentPrompt(i) {
  return [
    'You write two short lines for a pull request description. You have no tools: answer from the text below only.',
    'Never repeat or guess any secret, key, token or password.',
    'Answer with exactly two lines and nothing else:',
    'WHY: <one sentence, plain words: why this change exists>',
    'LEFT-OUT: <one sentence: what this change deliberately does not do, or "nothing noted">',
    '', '## Title', i.title, '', '## Commits', ...i.commits, '', '## Diff (may be cut)', redact(i.diff).slice(0, MAX_DIFF_FOR_ENGINE),
  ].join('\n');
}

// PURE. WHY and LEFT-OUT lines from an engine answer; either may be null.
function parseJudgment(text) {
  const pick = (label) => {
    const m = new RegExp('^[ \\t*#>`_-]*' + label + '[ \\t*`_]*:[ \\t*`_]*(\\S.*)$', 'im').exec(String(text));
    return m ? m[1].replace(/[*`_\s]+$/, '').slice(0, 400) : null;
  };
  return { why: pick('WHY'), leftOut: pick('LEFT-OUT') };
}

// PURE. How to start an engine for a text-only answer. The prompt goes through stdin.
function shortEngineArgs(name, engCfg) {
  const model = engCfg && engCfg.model && engCfg.model !== '<latest>' ? engCfg.model : null;
  if (name === 'claude') return ['-p'].concat(model ? ['--model', model] : []);
  if (name === 'codex') return ['exec', '--sandbox', 'read-only'].concat(model ? ['-m', model] : [], ['-']);
  if (name === 'gemini') return (model ? ['-m', model] : []).concat(['-p', 'Instructions-on-stdin']);
  throw new Error('unknown engine ' + name);
}

// Ask the engines in review order. A failing engine passes to the next one at once: no waiting.
function askEngines(cfg, prompt, run = common.engineRun) {
  for (const name of cfg.review.engines) {
    let r;
    try { r = run(name, shortEngineArgs(name, cfg.review[name]), { input: prompt, timeout: ENGINE_TIMEOUT_MS }); } catch (_) { continue; }
    if (r.status !== 0) continue;
    const j = parseJudgment(r.stdout);
    if (j.why || j.leftOut) return Object.assign({ engine: name }, j);
  }
  return null;
}

// I/O. Everything git knows about the branch against origin/<base>.
function gather(dir, cfg) {
  const base = 'origin/' + cfg.baseBranch;
  const numstat = common.gitOut(dir, ['-c', 'core.quotePath=false', 'diff', '--numstat', '--no-renames', base + '...HEAD']);
  const files = parseNumstat(numstat);
  const commits = common.gitOut(dir, ['log', '--format=%s', '--no-merges', base + '..HEAD']).split(/\r?\n/).filter(Boolean).reverse();
  const messages = common.gitOut(dir, ['log', '--format=%B', '--no-merges', base + '..HEAD']);
  const code = files.filter((f) => !SECRET_FILE.test(f.path)).map((f) => f.path);
  const diff = code.length ? common.git(dir, ['-c', 'core.quotePath=false', 'diff', '--no-ext-diff', '--no-textconv', base + '...HEAD', '--', ...code]).stdout : '';
  const title = common.gitOut(dir, ['log', '-1', '--format=%s']);
  return { files, commits, messages, diff, title, symbols: review.extractSymbols(diff) };
}

// Build the whole body. `useEngine: false` writes the mechanical part only.
function buildBody(dir, cfg, opts) {
  const o = Object.assign({ useEngine: true, title: null }, opts || {});
  const g = gather(dir, cfg);
  const title = o.title || g.title;
  const reviewRequired = review.needsReview(cfg.review, g.files.map((f) => f.path));
  const judged = o.useEngine && cfg.prBody.useEngine ? askEngines(cfg, judgmentPrompt({ title, commits: g.commits, diff: g.diff })) : null;
  const cited = citations(title + '\n' + g.messages, cfg.submodules);
  return {
    text: renderBody({ title, commits: g.commits, files: g.files, symbols: g.symbols, reviewRequired, reviewCfg: cfg.review,
      why: judged && judged.why, leftOut: judged && judged.leftOut, cited }),
    engine: judged ? judged.engine : null,
    cited,
  };
}

function main(argv) {
  let parsed;
  try { parsed = common.parseFlags(argv, { dir: 'string', title: 'string', 'no-engine': 'bool' }); } catch (e) { console.error(e.message); return 2; }
  const dir = path.resolve(parsed.flags.dir || process.cwd());
  let cfg;
  try { cfg = loadConfig(repoRoot(dir)); } catch (e) { console.error(e.message); return 2; }
  process.stdout.write(buildBody(dir, cfg, { useEngine: !parsed.flags['no-engine'], title: parsed.flags.title || null }).text);
  return 0;
}

module.exports = { TEST_FILE, redact, citations, parseNumstat, renderBody, judgmentPrompt, parseJudgment, shortEngineArgs, askEngines, buildBody };

if (require.main === module) process.exit(main(process.argv.slice(2)));
