import {isLexicalV2Snapshot, lexicalSnapshotLayoutMode} from '../store/lexical_projection.js';
import * as EffectString from 'effect/String';
import {Array as EffectArray, Option as EffectOption} from 'effect';
import {Effect} from 'effect';
import {readCodeGraphBuildStatuses} from '../build_status.js';
import {codeGraphSnapshotMatchesCurrentLanguagePacks} from '../graph_identity.js';
import type {CodeGraphLanguagePackRegistryShape} from '../languages/registry.js';
import type {CodeGraphLayout} from '../layout.js';
import type {CodeGraphStoreShape} from '../store.js';
import type {CodeGraphSnapshot, RepositoryIdentity} from '../types.js';

/**
 * Reuse the exact snapshot published by a concurrent owner of the same request. An earlier runtime can publish under
 * the same request key, so the snapshot must also carry this runtime's extractor set.
 */
export const completedConcurrentSnapshot = Effect.fn('codeGraph.completedConcurrentSnapshot')(function* (
  store: CodeGraphStoreShape,
  layout: CodeGraphLayout,
  identity: RepositoryIdentity,
  overlay: {readonly dirty: boolean; readonly fingerprint?: string},
  requestKey: string,
  {
    requireDirectFull,
    languagePacks,
  }: {readonly requireDirectFull: boolean; readonly languagePacks: CodeGraphLanguagePackRegistryShape},
) {
  const statuses = yield* readCodeGraphBuildStatuses(layout);
  const completed = EffectOption.getOrUndefined(
    EffectArray.findFirst(statuses, status =>
      Boolean(status.state === 'completed' && status.request?.key === requestKey && status.result?.snapshotId),
    ),
  );
  if (!completed?.result?.snapshotId) return undefined;
  const ready = yield* store.currentLexicalReadySnapshotById(layout.databasePath, completed.result.snapshotId);
  if (
    !ready ||
    ready.commit !== identity.headCommit ||
    ready.dirty !== overlay.dirty ||
    (overlay.dirty &&
      requireDirectFull &&
      (ready.baseSnapshotId !== undefined ||
        (isLexicalV2Snapshot(ready.id)
          ? lexicalSnapshotLayoutMode(ready) !== 'direct'
          : !EffectString.endsWith('-direct')(ready.id))))
  ) {
    return undefined;
  }
  return (yield* extractorSetCurrent(store, layout.databasePath, ready, languagePacks)) ? ready : undefined;
});

/** Whether a stored snapshot carries this runtime's extractor set, as recorded by its language-pack provenance. */
export const extractorSetCurrent = (
  store: CodeGraphStoreShape,
  databasePath: string,
  snapshot: CodeGraphSnapshot,
  languagePacks: CodeGraphLanguagePackRegistryShape,
) =>
  store
    .snapshotPackProvenance(databasePath, snapshot.id)
    .pipe(Effect.map(provenance => codeGraphSnapshotMatchesCurrentLanguagePacks(snapshot, provenance, languagePacks)));
