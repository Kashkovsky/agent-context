import {Effect, FileSystem, Path, Result, Schema} from 'effect';
import {CodeGraphQueryService} from '@threadnote/graph/query';
import {resolveRepositoryIdentity, worktreeIdForRoot} from '@threadnote/graph/repository';
import {CodeGraphRepositoryError} from '@threadnote/graph/types';
import * as EffectString from 'effect/String';
import * as Effect2 from 'effect';

export type DeferredCodeAnchorCallerCheckoutObservation =
  | {readonly state: 'missing'}
  | {readonly state: 'unobserved'}
  | {
      readonly repoRoot: string;
      readonly repositoryId: string;
      readonly state: 'present';
      readonly worktreeId: string;
    };

export type DeferredCodeAnchorCallerCheckoutAdmission =
  | {
      readonly currentWorktreeId: string;
      readonly state: 'eligible';
    }
  | {
      readonly reason: 'caller-checkout-missing' | 'caller-repository-identity-changed';
      readonly state: 'conflict';
    };

function isUnusableDeferredCodeAnchorCallerCheckout(error: unknown): boolean {
  return (
    Schema.is(CodeGraphRepositoryError)(error) &&
    Effect2.pipe(error.message, EffectString.startsWith('Not a Git repository'))
  );
}

export const observeDeferredCodeAnchorCallerCheckout = Effect.fn('memoryCodeAnchor.observeCallerCheckout')(function* (
  cwd: string,
) {
  const fs = yield* FileSystem.FileSystem;
  if (!(yield* fs.exists(cwd))) return {state: 'missing'} as const;
  const identity = yield* resolveRepositoryIdentity(cwd).pipe(Effect.result);
  if (Result.isSuccess(identity)) {
    return {
      repoRoot: identity.success.repoRoot,
      repositoryId: identity.success.repositoryId,
      state: 'present' as const,
      worktreeId: identity.success.worktreeId,
    };
  }
  if (isUnusableDeferredCodeAnchorCallerCheckout(identity.failure)) {
    return {state: 'missing'} as const;
  }
  return {state: 'unobserved'} as const;
});

/**
 * The stored caller is the same checkout when the repository matches and either the worktree identity matches or the
 * stored worktree identity hashes the stored checkout root and that root still resolves to the current checkout. The
 * second case covers a checkout that moved physically while a symlink kept the stored path or one of its ancestors.
 */
export const deferredCodeAnchorCallerIdentityMatches = Effect.fn('memoryCodeAnchor.callerIdentityMatches')(function* (
  intent: {readonly callerCwd: string; readonly repositoryId: string; readonly worktreeId: string},
  current: {readonly repoRoot: string; readonly repositoryId: string; readonly worktreeId: string},
) {
  if (current.repositoryId !== intent.repositoryId) return false;
  if (current.worktreeId === intent.worktreeId) return true;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  // Read failures propagate: they are not evidence that the checkout is a different one.
  const realCwd = yield* fs.realPath(intent.callerCwd);
  // callerCwd may be a subdirectory, so derive the stored checkout root from its offset to the current real root.
  const lexicalRoot = path.resolve(intent.callerCwd, path.relative(realCwd, current.repoRoot));
  // A symlinked subdirectory can point into another clone; the stored root must resolve to this very checkout.
  if ((yield* fs.realPath(lexicalRoot)) !== current.repoRoot) return false;
  if (worktreeIdForRoot(lexicalRoot) === intent.worktreeId) return true;
  // Capture hashed the real root: ancestors resolved, a final segment that has since become a symlink not.
  const realParent = yield* fs.realPath(path.dirname(lexicalRoot));
  return worktreeIdForRoot(path.join(realParent, path.basename(lexicalRoot))) === intent.worktreeId;
});

export const classifyDeferredCodeAnchorCallerCheckoutAdmission = Effect.fn(
  'memoryCodeAnchor.classifyCallerCheckoutAdmission',
)(function* (
  threadnoteHome: string,
  intent: {readonly callerCwd: string; readonly repositoryId: string; readonly worktreeId: string},
) {
  const fs = yield* FileSystem.FileSystem;
  const query = yield* CodeGraphQueryService;
  const checkout = yield* observeDeferredCodeAnchorCallerCheckout(intent.callerCwd);
  if (checkout.state === 'missing') {
    return {
      reason: 'caller-checkout-missing',
      state: 'conflict',
    } satisfies DeferredCodeAnchorCallerCheckoutAdmission;
  }
  const status = yield* query
    .status(threadnoteHome, intent.callerCwd, {
      observeWorktree: true,
      requestMaintenance: false,
    })
    .pipe(Effect.result);
  if (Result.isFailure(status)) {
    if (isUnusableDeferredCodeAnchorCallerCheckout(status.failure) || !(yield* fs.exists(intent.callerCwd))) {
      return {
        reason: 'caller-checkout-missing',
        state: 'conflict',
      } satisfies DeferredCodeAnchorCallerCheckoutAdmission;
    }
    return yield* Effect.fail(status.failure);
  }
  const identity = status.success.identity;
  if (!(yield* deferredCodeAnchorCallerIdentityMatches(intent, identity))) {
    return {
      reason: 'caller-repository-identity-changed',
      state: 'conflict',
    } satisfies DeferredCodeAnchorCallerCheckoutAdmission;
  }
  return {
    currentWorktreeId: identity.worktreeId,
    state: 'eligible',
  } satisfies DeferredCodeAnchorCallerCheckoutAdmission;
});
