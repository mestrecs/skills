// GENERATED from shared/cleanup-decision.cjs by scripts/sync-shared.cjs - edit shared/cleanup-decision.cjs, then run: node scripts/sync-shared.cjs
'use strict';

// The delivery cleanup requires forge confirmation. A repo-wide sweep can use
// ancestry on its own, but squash evidence must always match the checked SHA.
function decideCleanup({ dirty, logEmpty, exactMergedHead, prMerged }, requirePr = true) {
  if (dirty) return { remove: false, reason: 'has uncommitted changes' };
  if (!logEmpty && !exactMergedHead) return { remove: false, reason: 'has commits not in the base' };
  if (requirePr && prMerged === null) return { remove: false, reason: 'cannot confirm the PR is merged' };
  if (requirePr && prMerged === false) return { remove: false, reason: 'no merged PR for this branch' };
  return { remove: true, reason: 'merged' };
}

module.exports = { decideCleanup };
