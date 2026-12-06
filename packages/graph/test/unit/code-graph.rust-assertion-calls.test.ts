import * as EffectString from 'effect/String';
import {Array as EffectArray, Effect, Layer} from 'effect';
import {it as effectIt} from '@effect/vitest';
import {expect} from 'vitest';
import {sha256HexSync} from '@threadnote/platform/sha256';
import {BUILTIN_LANGUAGE_PACK_REGISTRY} from '@threadnote/graph/languages/registry';
import {TreeSitterRuntime} from '@threadnote/graph/tree_sitter/runtime';
import {citationPlatformLayer} from '../helpers/citation-platform.js';

const TEST = `use notes::store::save_note;

#[test]
fn note_text_is_normalized_before_store() {
    assert_eq!(save_note("unused.txt", " note ", false).unwrap(), "note");
    debug_assert!(check(1));
    println!("{}", format_note(2));
}
`;

effectIt.layer(TreeSitterRuntime.layer.pipe(Layer.provideMerge(citationPlatformLayer)))(it => {
  it.effect('reads the leading call of an assertion macro as a call of the test', () =>
    Effect.gen(function* () {
      const facts = yield* BUILTIN_LANGUAGE_PACK_REGISTRY.extractRawFile({
        blobId: EffectString.repeat(40)('b'),
        content: TEST,
        contentHash: sha256HexSync(TEST),
        path: 'tests/store_test.rs',
        mode: '100644',
        language: 'rust',
        size: Buffer.byteLength(TEST),
        source: 'worktree',
      });
      const calls = EffectArray.map(
        EffectArray.filter(facts.edges, edge => edge.relation === 'calls'),
        edge => edge.targetName,
      );
      expect(calls).toEqual(expect.arrayContaining(['assert_eq', 'save_note', 'debug_assert', 'check']));
      // Only assertion macros: a call inside another macro's arguments stays out of the call edges.
      expect(calls).not.toContain('format_note');
    }),
  );
});
