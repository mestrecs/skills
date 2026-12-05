'use strict';

const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const destinations = {
  'forge-host.cjs': [
    'skills/cross-model-code-review-codex-gemini-claude/scripts/forge-host.cjs',
    'skills/parallel-worktree-pr-merge-end-to-end/scripts/forge-host.cjs',
    'skills/stale-worktree-branch-pr-cleanup/scripts/forge-host.cjs',
  ],
  'cleanup-decision.cjs': [
    'skills/parallel-worktree-pr-merge-end-to-end/scripts/cleanup-decision.cjs',
    'skills/stale-worktree-branch-pr-cleanup/scripts/cleanup-decision.cjs',
  ],
  'forge-fixtures.cjs': [
    'skills/parallel-worktree-pr-merge-end-to-end/scripts/test/forge-fixtures.cjs',
    'skills/stale-worktree-branch-pr-cleanup/scripts/test/forge-fixtures.cjs',
  ],
  'ceiling.cjs': [
    'skills/codex-gemini-subagents-for-claude-code/scripts/ceiling.cjs',
    'skills/cross-model-code-review-codex-gemini-claude/scripts/ceiling.cjs',
  ],
  'cli-process.cjs': [
    'skills/claude-code-subagent-model-routing/scripts/cli-process.cjs',
    'skills/codex-gemini-subagents-for-claude-code/scripts/cli-process.cjs',
    'skills/cross-model-code-review-codex-gemini-claude/scripts/cli-process.cjs',
  ],
  'engine-switch.cjs': [
    'skills/codex-gemini-subagents-for-claude-code/scripts/engine-switch.cjs',
    'skills/cross-model-code-review-codex-gemini-claude/scripts/engine-switch.cjs',
  ],
  'review-round.cjs': [
    'skills/cross-model-code-review-codex-gemini-claude/scripts/review-round.cjs',
    'skills/parallel-worktree-pr-merge-end-to-end/scripts/review-round.cjs',
  ],
};

function generatedContent(file) {
  const source = fs.readFileSync(path.join(root, 'shared', file), 'utf8');
  const lineEnding = /\r?\n/.exec(source)?.[0] ?? '\n';
  const header = `// GENERATED from shared/${file} by scripts/sync-shared.cjs - edit shared/${file}, then run: node scripts/sync-shared.cjs${lineEnding}`;

  if (!source.startsWith('#!')) return Buffer.from(header + source);

  const shebangEnd = source.indexOf('\n') + 1;
  if (shebangEnd === 0) return Buffer.from(source + lineEnding + header);
  return Buffer.from(source.slice(0, shebangEnd) + header + source.slice(shebangEnd));
}

function matches(destination, expected) {
  try {
    return fs.readFileSync(destination).equals(expected);
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'EISDIR') return false;
    throw error;
  }
}

const check = process.argv.includes('--check');
for (const [file, copies] of Object.entries(destinations)) {
  const expected = generatedContent(file);
  for (const copy of copies) {
    const destination = path.join(root, copy);
    if (matches(destination, expected)) continue;

    if (check) {
      console.error(copy);
      process.exitCode = 1;
    } else {
      fs.mkdirSync(path.dirname(destination), { recursive: true });
      fs.writeFileSync(destination, expected);
    }
  }
}
