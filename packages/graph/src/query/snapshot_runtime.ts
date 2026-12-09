import {Effect} from 'effect';
import {codeGraphSnapshotAdmissionCurrentForIdentity} from '../admission_freshness.js';
import {codeGraphSnapshotMatchesCurrentLanguagePacks} from '../graph_identity.js';
import type {CodeGraphLayout} from '../layout.js';
import type {CodeGraphLanguagePackRegistryShape} from '../languages/registry.js';
import type {CodeGraphStoreShape} from '../store.js';
import type {CodeGraphSnapshot, CodeGraphStaleReason, RepositoryIdentity} from '../types.js';

export {codeGraphSnapshotMatchesCurrentLanguagePacks} from '../graph_identity.js';

type RuntimeStaleReason = Extract<CodeGraphStaleReason, 'extractor-changed' | 'admission-unverified'>;

/**
 * Say why a ready snapshot is not current for this runtime: its extractor contract changed, or its admission evidence
 * (index environment receipt) is missing, unreadable or does not match. Undefined means the snapshot is runtime-current.
 */
export function codeGraphSnapshotRuntimeStaleReason(
  store: CodeGraphStoreShape,
  databasePath: string,
  snapshot: CodeGraphSnapshot,
  languagePacks: CodeGraphLanguagePackRegistryShape,
  admission?: {
    readonly layout: CodeGraphLayout;
    readonly identity: RepositoryIdentity;
    readonly producingWorktree?: boolean;
  },
) {
  return Effect.gen(function* () {
    const provenance = yield* store.snapshotPackProvenance(databasePath, snapshot.id);
    if (!codeGraphSnapshotMatchesCurrentLanguagePacks(snapshot, provenance, languagePacks))
      return 'extractor-changed' as const;
    if (admission === undefined) return undefined;
    const admitted = yield* codeGraphSnapshotAdmissionCurrentForIdentity(
      admission.layout,
      snapshot,
      admission.identity,
      languagePacks,
      admission.producingWorktree,
    );
    return admitted ? undefined : ('admission-unverified' as const);
  }).pipe(Effect.orElseSucceed((): RuntimeStaleReason => 'admission-unverified'));
}

export function codeGraphSnapshotRuntimeCurrent(
  store: CodeGraphStoreShape,
  databasePath: string,
  snapshot: CodeGraphSnapshot,
  languagePacks: CodeGraphLanguagePackRegistryShape,
  admission?: {
    readonly layout: CodeGraphLayout;
    readonly identity: RepositoryIdentity;
    readonly producingWorktree?: boolean;
  },
) {
  return codeGraphSnapshotRuntimeStaleReason(store, databasePath, snapshot, languagePacks, admission).pipe(
    Effect.map(reason => reason === undefined),
  );
}
