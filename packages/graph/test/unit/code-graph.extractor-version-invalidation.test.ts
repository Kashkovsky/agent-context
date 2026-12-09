import {Array as EffectArray, Effect} from 'effect';
import {describe, expect, it} from '@effect/vitest';
import {
  BUILTIN_LANGUAGE_PACK_REGISTRY,
  codeGraphLanguagePackProvenance,
  createCodeGraphLanguagePackRegistry,
} from '@threadnote/graph/languages/registry';
import {assessCodeGraphLanguagePackDelta} from '@threadnote/graph/languages/provenance';
import {codeGraphSnapshotMatchesCurrentLanguagePacks} from '@threadnote/graph/query';
import {extractorSetIdentityFromPackProvenance} from '@threadnote/graph/indexer';

describe('code graph extractor version invalidation', () => {
  it.effect('treats a snapshot from an older tree-sitter extractor as stale for that pack only', () =>
    Effect.sync(() => {
      const packs = BUILTIN_LANGUAGE_PACK_REGISTRY.packs;
      const older = EffectArray.map(packs, pack =>
        pack.id === 'go' ? {...pack, extractor: {...pack.extractor, version: 'older-extractor'}} : pack,
      );
      const stored = EffectArray.map(older, codeGraphLanguagePackProvenance);
      const current = EffectArray.map(packs, codeGraphLanguagePackProvenance);
      const registry = createCodeGraphLanguagePackRegistry(packs);

      // Unchanged files of the changed pack are re-extracted once; other packs keep their cached facts.
      expect(assessCodeGraphLanguagePackDelta(stored, current)).toEqual({changedPackIds: ['go'], mode: 'compatible'});
      expect(
        codeGraphSnapshotMatchesCurrentLanguagePacks(
          {extractorSet: extractorSetIdentityFromPackProvenance(stored)},
          stored,
          registry,
        ),
      ).toBe(false);
      expect(
        codeGraphSnapshotMatchesCurrentLanguagePacks(
          {extractorSet: extractorSetIdentityFromPackProvenance(current)},
          current,
          registry,
        ),
      ).toBe(true);
    }),
  );
});
