import {Effect, Option, type FileSystem, type Path} from 'effect';
import {readExclusiveFileLockOwner} from '@threadnote/platform/file/lock';
import {codeGraphScopeViewKey} from '../scope/identity.js';
import type {CodeGraphLayout} from '../layout.js';
import type {ObservedCodeGraphBuildStatus} from '../build_status.js';
import {annotateBuildCoordination, groupBuildStatusesByView} from './coordination.js';
import {compareObservedBuildStatus} from './selection.js';

export function annotateCheckoutBuildCoordination(
  fs: FileSystem.FileSystem,
  path: Path.Path,
  layout: CodeGraphLayout,
  statuses: readonly ObservedCodeGraphBuildStatus[],
) {
  return Effect.forEach(
    groupBuildStatusesByView(statuses),
    ([worktreeId, scopeId, worktreeStatuses]) =>
      readExclusiveFileLockOwner(
        fs,
        path.join(layout.worktreeLockRoot, `${codeGraphScopeViewKey(worktreeId, scopeId)}.lock`),
      ).pipe(Effect.map(lockOwner => annotateBuildCoordination(worktreeStatuses, Option.getOrUndefined(lockOwner)))),
    {concurrency: 8},
  ).pipe(Effect.map(groups => groups.flat().sort(compareObservedBuildStatus)));
}

export function annotateBuildCoordinationByWorktree(
  fs: FileSystem.FileSystem,
  path: Path.Path,
  threadnoteHome: string,
  checkoutId: string,
  statuses: readonly ObservedCodeGraphBuildStatus[],
) {
  return Effect.forEach(
    groupBuildStatusesByView(statuses),
    ([worktreeId, scopeId, worktreeStatuses]) =>
      readExclusiveFileLockOwner(
        fs,
        path.join(
          threadnoteHome,
          'locks',
          'indexes',
          'code-graph',
          'worktrees',
          checkoutId,
          `${codeGraphScopeViewKey(worktreeId, scopeId)}.lock`,
        ),
      ).pipe(Effect.map(lockOwner => annotateBuildCoordination(worktreeStatuses, Option.getOrUndefined(lockOwner)))),
    {concurrency: 8},
  ).pipe(Effect.map(groups => groups.flat().sort(compareObservedBuildStatus)));
}
