import * as EffectString from 'effect/String';
import {Array as EffectArray, Effect, Layer} from 'effect';
import {expect, it as effectIt} from '@effect/vitest';
import {sha256HexSync} from '@threadnote/platform/sha256';
import {resolveExtractedRepositoryFacts} from '@threadnote/graph/extractor';
import {BUILTIN_LANGUAGE_PACK_REGISTRY} from '@threadnote/graph/languages/registry';
import {TreeSitterRuntime} from '@threadnote/graph/tree_sitter/runtime';
import type {CodeGraphEdge, CodeGraphFileFacts, CodeGraphInventoryFile} from '@threadnote/graph/types';
import {citationPlatformLayer} from '../helpers/citation-platform.js';

const file = (path: string, language: string, content: string): CodeGraphInventoryFile => ({
  blobId: EffectString.repeat(40)('b'),
  content,
  contentHash: sha256HexSync(content),
  language,
  mode: '100644',
  path,
  size: Buffer.byteLength(content),
  source: 'worktree',
});

// A small repository shaped like intellij-community: production callers, one
// production annotation and testData copies of library and production declarations.
const FILES = [
  file(
    'platform/core/src/com/acme/Service.kt',
    'kotlin',
    `package com.acme

import kotlinx.coroutines.withContext
import org.jetbrains.annotations.Contract

class Service {
  @Contract
  suspend fun load() {
    withContext(1) { }
  }
}
`,
  ),
  file(
    'platform/annotations/src/org/jetbrains/annotations/Contract.java',
    'java',
    `package org.jetbrains.annotations;

public @interface Contract {}
`,
  ),
  file(
    'plugins/kotlin/testData/coroutines/Builders.kt',
    'kotlin',
    `package kotlinx.coroutines

fun withContext(context: Int, block: () -> Unit) { }
`,
  ),
  file(
    'plugins/kotlin/testData/coroutines/Usage.kt',
    'kotlin',
    `package kotlinx.coroutines

fun usage() {
  withContext(1) { }
}
`,
  ),
  file(
    'java/java-tests/testData/org/jetbrains/annotations/Contract.java',
    'java',
    `package org.jetbrains.annotations;

public @interface Contract {}
`,
  ),
];

const resolvedTargetPath = (facts: readonly CodeGraphFileFacts[], sourcePath: string, targetName: string) => {
  const pathById = new Map(
    EffectArray.flatMap(facts, fileFacts => EffectArray.map(fileFacts.symbols, symbol => [symbol.id, symbol.path])),
  );
  const sourceEdges: CodeGraphEdge[] = [];
  for (const fileFacts of facts) if (fileFacts.path === sourcePath) sourceEdges.push(...fileFacts.edges);
  const edges = EffectArray.filter(
    sourceEdges,
    edge => edge.relation !== 'contains' && edge.relation !== 'imports' && edge.targetName === targetName,
  );
  expect(edges.length).toBeGreaterThan(0);
  return EffectArray.map(edges, edge => (edge.targetId === undefined ? undefined : pathById.get(edge.targetId)));
};

effectIt.layer(TreeSitterRuntime.layer.pipe(Layer.provideMerge(citationPlatformLayer)))(it => {
  it.effect('resolves production callers away from testData copies and keeps fixture-to-fixture links', () =>
    Effect.gen(function* () {
      const extracted = yield* Effect.forEach(FILES, item => BUILTIN_LANGUAGE_PACK_REGISTRY.extractFile(item));
      const facts = resolveExtractedRepositoryFacts(extracted, FILES);

      // The library declaration is external; the only in-repository copy is fixture data.
      expect(resolvedTargetPath(facts, 'platform/core/src/com/acme/Service.kt', 'withContext')).toEqual([undefined]);
      // The production annotation wins over its testData copy instead of an ambiguous tie.
      expect(resolvedTargetPath(facts, 'platform/core/src/com/acme/Service.kt', 'Contract')).toEqual([
        'platform/annotations/src/org/jetbrains/annotations/Contract.java',
      ]);
      // A fixture caller still resolves to the fixture declaration beside it.
      expect(resolvedTargetPath(facts, 'plugins/kotlin/testData/coroutines/Usage.kt', 'withContext')).toEqual([
        'plugins/kotlin/testData/coroutines/Builders.kt',
      ]);
    }),
  );
});
