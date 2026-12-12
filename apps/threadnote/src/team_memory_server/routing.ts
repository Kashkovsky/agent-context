import {Array as EffectArray, Effect, FileSystem, Order, Path, String as EffectString} from 'effect';
import {uriSegment} from '@threadnote/workspace/manifest';

/** An allowed share and the projects that it holds. */
export interface ShareProjects {
  readonly share: string;
  readonly projects: readonly string[];
}

export type DurableWriteRouteFailure = 'project-in-several-shares' | 'share-not-allowed' | 'share-required';

export type DurableWriteRoute =
  | {readonly _tag: 'routed'; readonly share: string}
  | {
      readonly _tag: 'rejected';
      readonly failureCode: DurableWriteRouteFailure;
      readonly message: string;
      /** The allowed shares with their projects, so the caller can pick a share and retry. */
      readonly allowedShares: readonly ShareProjects[];
    };

export interface DurableWriteRouteInput {
  readonly allowed: readonly ShareProjects[];
  readonly project: string | undefined;
  /** The `share` argument. */
  readonly requestedShare: string | undefined;
  /** The share that holds `replaceUri`; `null` when `replaceUri` is outside every allowed share. */
  readonly replaceShare?: string | null;
}

const describeShares = (allowed: readonly ShareProjects[]) =>
  EffectArray.join(
    EffectArray.map(
      allowed,
      entry =>
        `${entry.share} (${entry.projects.length === 0 ? 'no projects' : EffectArray.join(entry.projects, ', ')})`,
    ),
    '; ',
  );

const reject = (
  failureCode: DurableWriteRouteFailure,
  reason: string,
  allowed: readonly ShareProjects[],
): DurableWriteRoute => ({
  _tag: 'rejected',
  allowedShares: allowed,
  failureCode,
  message: `${reason} Allowed shares and their projects: ${describeShares(allowed)}. Pass share to choose one.`,
});

/**
 * Picks the one share that receives a durable write: the `share` argument first, then the share that holds
 * `replaceUri`, then the one share that already holds the project. A new project without `share`, a project in
 * several shares, or a share that is not allowed fails, and the failure lists the allowed shares and their projects.
 */
export function routeDurableWrite(input: DurableWriteRouteInput): DurableWriteRoute {
  const allowedIds = EffectArray.map(input.allowed, entry => entry.share);
  const requested = input.requestedShare === undefined ? undefined : EffectString.trim(input.requestedShare);
  if (input.replaceShare === null)
    return reject('share-not-allowed', 'replaceUri is outside every allowed share.', input.allowed);
  if (requested !== undefined && requested.length > 0) {
    if (!EffectArray.contains(allowedIds, requested))
      return reject('share-not-allowed', `Share ${requested} is not allowed.`, input.allowed);
    if (input.replaceShare !== undefined && input.replaceShare !== requested)
      return reject(
        'share-not-allowed',
        `replaceUri is in share ${input.replaceShare}, not in ${requested}.`,
        input.allowed,
      );
    return {_tag: 'routed', share: requested};
  }
  if (input.replaceShare !== undefined) return {_tag: 'routed', share: input.replaceShare};
  if (input.project === undefined)
    return reject('share-required', 'A durable memory without a project needs share.', input.allowed);
  const segment = uriSegment(input.project);
  const holders = EffectArray.filter(input.allowed, entry => EffectArray.contains(entry.projects, segment));
  const [holder] = holders;
  if (holders.length === 1 && holder !== undefined) return {_tag: 'routed', share: holder.share};
  if (holders.length === 0)
    return reject('share-required', `No allowed share holds project ${input.project} yet.`, input.allowed);
  return reject(
    'project-in-several-shares',
    `Project ${input.project} is in several shares: ${EffectArray.join(
      EffectArray.map(holders, entry => entry.share),
      ', ',
    )}.`,
    input.allowed,
  );
}

/** The project directories of one share worktree; a missing directory holds no projects. */
export const shareProjects = Effect.fn('teamMemory.shareProjects')(function* (worktree: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const entries = yield* fs
    .readDirectory(path.join(worktree, 'durable', 'projects'))
    .pipe(Effect.orElseSucceed(() => [] as string[]));
  return EffectArray.sort(
    EffectArray.filter(entries, entry => !EffectString.startsWith('.')(entry)),
    Order.String,
  );
});
