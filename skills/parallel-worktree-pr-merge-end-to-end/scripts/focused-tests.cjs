'use strict';
// Light tests for the pushes in the middle of a task.
//   Before a push, delivery runs only the tests linked to the files the branch changed.
//   The whole suite runs once more on the final head before the merge, so nothing merges untested.
// Every doubt means the whole suite: a changed file with no linked test, a file that changes how
// tests run (manifest, lockfile, hook, CI or test config), a deleted file, an unsafe file name.
// Never `--no-verify`: the git guard keeps denying it.
//
// Config (all optional, off until `command` is set):
//   "focusedTests": {
//     "command": "node --test {tests}",            run these tests; {tests} = linked test files
//     "testPatterns": ["{dir}/{name}.test.{ext}"], where a source file's tests may live
//     "fullSuiteFor": ["package.json", ".github/**"]   changes that always run the whole suite
//   }
// A command with {files} instead of {tests} (for example `vitest related --run {files}`) hands the
// changed source files to the tool's own dependency graph; the "no linked test" rule cannot apply then.
const path = require('path');
const review = require('./review.cjs');

const DEFAULT_PATTERNS = [
  '{dir}/{name}.test.{ext}', '{dir}/{name}.spec.{ext}', '{dir}/__tests__/{name}.test.{ext}', '{dir}/__tests__/{name}.{ext}',
  'test/{name}.test.{ext}', 'tests/{name}.test.{ext}', 'test/{path}.test.{ext}', 'tests/{path}.test.{ext}',
  '{dir}/test_{name}.{ext}', 'tests/test_{name}.{ext}', '{dir}/{name}_test.{ext}',
];

// What changes how the suite runs: these always mean the whole suite.
const DEFAULT_FULL_SUITE_FOR = [
  '**/package.json', '**/package-lock.json', '**/npm-shrinkwrap.json', '**/yarn.lock', '**/pnpm-lock.yaml', '**/bun.lock', '**/bun.lockb',
  '**/requirements*.txt', '**/pyproject.toml', '**/poetry.lock', '**/Pipfile*', '**/go.mod', '**/go.sum', '**/Cargo.toml', '**/Cargo.lock',
  '**/Gemfile*', '**/composer.*', '**/pom.xml', '**/build.gradle*',
  '.parallel-pr.json', '.githooks/**', '.github/**', '.gitlab-ci.yml', '.claude/**', '.codex/**', '.gemini/**', '.husky/**',
  '**/Dockerfile*', '**/*.config.*', '**/tsconfig*.json', '**/.babelrc*', '**/pytest.ini', '**/tox.ini', '**/conftest.py',
  '**/vitest.setup.*', '**/jest.setup.*', '**/setupTests.*',
];

const DOC_FILE = /\.(?:md|mdx|rst|txt)$/i;
const SAFE_NAME = /^[\w@+=:,./ -]+$/;

// PURE. Is this file itself a test?
function isTestFile(file) {
  return /(?:^|\/)(?:tests?|__tests__|specs?)\//.test(file) || /\.(?:test|spec)\.[^/]+$/.test(file)
    || /(?:^|\/)test_[^/]+$/.test(file) || /_test\.[^/]+$/.test(file);
}

// PURE. Places a source file's test may be, from the patterns.
function candidateTests(file, patterns) {
  const p = review.normPath(file);
  const ext = path.posix.extname(p).slice(1);
  const dir = path.posix.dirname(p) === '.' ? '' : path.posix.dirname(p);
  const name = path.posix.basename(p, '.' + ext);
  const stripped = dir.replace(/^(?:src|lib|app)\/?/, '');
  const relPath = (stripped ? stripped + '/' : '') + name;
  return [...new Set(patterns.map((pat) => pat.replace(/\{dir\}/g, dir).replace(/\{name\}/g, name).replace(/\{ext\}/g, ext)
    .replace(/\{path\}/g, relPath).replace(/^\/+/, '').replace(/\/{2,}/g, '/')))];
}

// PURE given `exists`. Decide how to test this change.
//   { focused: false, reason }  -> run the whole suite
//   { focused: true, tests, files, related }
function decide(cfg, files, exists) {
  const f = cfg.focusedTests;
  if (!f || !f.command) return { focused: false, reason: 'no focusedTests.command configured' };
  const list = files.map(review.normPath).filter(Boolean);
  if (!list.length) return { focused: false, reason: 'no changed files' };
  const fullRes = (f.fullSuiteFor || DEFAULT_FULL_SUITE_FOR).map(review.globToRegExp);
  const patterns = f.testPatterns || DEFAULT_PATTERNS;
  const related = f.command.includes('{files}') && !f.command.includes('{tests}');
  const tests = new Set();
  const sources = [];
  for (const file of list) {
    if (!SAFE_NAME.test(file) || file.startsWith('-')) return { focused: false, reason: 'unsafe file name ' + JSON.stringify(file) };
    if (fullRes.some((re) => re.test(file))) return { focused: false, reason: file + ' changes how the suite runs' };
    if (!exists(file)) return { focused: false, reason: file + ' was deleted or renamed' };
    if (DOC_FILE.test(file)) continue;
    if (isTestFile(file)) { tests.add(file); sources.push(file); continue; }
    sources.push(file);
    if (related) continue;
    const linked = candidateTests(file, patterns).filter((c) => exists(c));
    if (!linked.length) return { focused: false, reason: 'no test is linked to ' + file };
    linked.forEach((t) => tests.add(t));
  }
  if (!sources.length) return { focused: false, reason: 'only documents changed' };
  return { focused: true, tests: [...tests], files: sources, related };
}

function quote(file) {
  return '"' + file + '"';
}

// PURE. The command line to run for a focused decision.
function buildCommand(cfg, decision) {
  const f = cfg.focusedTests;
  return f.command.replace(/\{tests\}/g, decision.tests.map(quote).join(' ')).replace(/\{files\}/g, decision.files.map(quote).join(' '));
}

module.exports = { DEFAULT_PATTERNS, DEFAULT_FULL_SUITE_FOR, isTestFile, candidateTests, decide, buildCommand };
