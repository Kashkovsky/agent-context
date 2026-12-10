import * as EffectString from 'effect/String';
import {Array as EffectArray, Effect, Layer, Option} from 'effect';
import {expect, it as effectIt} from '@effect/vitest';
import {sha256HexSync} from '@threadnote/platform/sha256';
import {BUILTIN_LANGUAGE_PACK_REGISTRY} from '@threadnote/graph/languages/registry';
import {TreeSitterRuntime} from '@threadnote/graph/tree_sitter/runtime';
import type {CodeGraphInventoryFile, CodeGraphSymbol} from '@threadnote/graph/types';
import {citationPlatformLayer} from '../helpers/citation-platform.js';

const PROJECT = `package com.acme;

import com.acme.base.ComponentManager;

public interface Project extends ComponentManager, AreaInstance, Comparable<Project> {
  /** Editor popup group. */
  String GROUP_EDITOR_POPUP = "EditorPopupMenu";
  int FIRST = 1, SECOND = 2;
  String name();

  class Holder extends java.util.ArrayList<String> implements Runnable, java.io.Serializable {
    private int hidden, alsoHidden;
    public void run() {}
  }
}
`;

const file = (path: string, content: string): CodeGraphInventoryFile => ({
  blobId: EffectString.repeat(40)('b'),
  content,
  contentHash: sha256HexSync(content),
  language: 'java',
  mode: '100644',
  path,
  size: Buffer.byteLength(content),
  source: 'worktree',
});

effectIt.layer(TreeSitterRuntime.layer.pipe(Layer.provideMerge(citationPlatformLayer)))(it => {
  it.effect('indexes interface constants and every declarator as a sibling member', () =>
    Effect.gen(function* () {
      const facts = yield* BUILTIN_LANGUAGE_PACK_REGISTRY.extractRawFile(file('src/com/acme/Project.java', PROJECT));
      const byQualifiedName = new Map(EffectArray.map(facts.symbols, symbol => [symbol.qualifiedName, symbol]));
      const parentOf = new Map(
        EffectArray.flatMap(facts.edges, edge =>
          edge.relation === 'contains' ? [[edge.targetId, edge.sourceId]] : [],
        ),
      );
      const fields = EffectArray.filter(facts.symbols, symbol => symbol.kind === 'field');

      expect(EffectArray.map(fields, field => [field.qualifiedName, field.exported])).toEqual([
        ['com.acme.Project.GROUP_EDITOR_POPUP', true],
        ['com.acme.Project.FIRST', true],
        ['com.acme.Project.SECOND', true],
        ['com.acme.Project.Holder.hidden', false],
        ['com.acme.Project.Holder.alsoHidden', false],
      ]);
      expect(fields[0]).toMatchObject({
        documentation: expect.stringContaining('Editor popup group.'),
        signature: expect.stringContaining('String GROUP_EDITOR_POPUP'),
      });
      const project = byQualifiedName.get('com.acme.Project')!;
      const holder = byQualifiedName.get('com.acme.Project.Holder')!;
      expect(EffectArray.map(fields, field => parentOf.get(field.id))).toEqual([
        project.id,
        project.id,
        project.id,
        holder.id,
        holder.id,
      ]);
    }),
  );

  it.effect('records interface extends and generic or package-qualified supertypes', () =>
    Effect.gen(function* () {
      const facts = yield* BUILTIN_LANGUAGE_PACK_REGISTRY.extractRawFile(file('src/com/acme/Project.java', PROJECT));
      const heritage = EffectArray.filter(
        facts.references ?? [],
        reference => reference.relation === 'extends' || reference.relation === 'implements',
      );

      expect(
        EffectArray.map(heritage, reference => [
          reference.sourceName,
          reference.relation,
          reference.targetName,
          reference.lookupTiers[0]?.[0],
        ]),
      ).toEqual([
        ['Project', 'extends', 'ComponentManager', 'jvm:q:com.acme.base.ComponentManager'],
        ['Project', 'extends', 'AreaInstance', 'jvm:q:com.acme.AreaInstance'],
        ['Project', 'extends', 'Comparable', 'jvm:q:com.acme.Comparable'],
        ['Holder', 'extends', 'java.util.ArrayList', 'jvm:q:java.util.ArrayList'],
        ['Holder', 'implements', 'Runnable', 'jvm:q:com.acme.Runnable'],
        ['Holder', 'implements', 'java.io.Serializable', 'jvm:q:java.io.Serializable'],
      ]);
    }),
  );

  it.effect('starts annotated declaration signatures at the header and keeps raw-text identities', () =>
    Effect.gen(function* () {
      const java = yield* BUILTIN_LANGUAGE_PACK_REGISTRY.extractRawFile(
        file(
          'src/com/acme/Service.java',
          EffectArray.join(
            [
              'package com.acme;',
              '',
              '@Deprecated(since = "1)")',
              '@SuppressWarnings({"a", "b"})',
              'public class Service implements Runnable {',
              '  @Override',
              '  public void run() {}',
              '}',
              '',
            ],
            '\n',
          ),
        ),
      );
      const kotlin = yield* BUILTIN_LANGUAGE_PACK_REGISTRY.extractRawFile({
        ...file(
          'src/com/acme/Components.kt',
          EffectArray.join(
            [
              'package com.acme',
              '',
              '@Service(Service.Level.PROJECT)',
              'class ProjectRootPersistentStateComponent : Base() {}',
              '',
              '@ApiStatus.Experimental',
              'abstract class CollectableSerializablePersistentStateComponent<T : Any> {}',
              '',
            ],
            '\n',
          ),
        ),
        language: 'kotlin',
      });
      const symbol = (symbols: readonly CodeGraphSymbol[], qualifiedName: string) =>
        EffectArray.findFirst(symbols, candidate => candidate.qualifiedName === qualifiedName).pipe(Option.getOrThrow);

      expect(symbol(java.symbols, 'com.acme.Service').signature).toBe('public class Service implements Runnable');
      const run = symbol(java.symbols, 'com.acme.Service.run');
      expect(run.signature).toBe('public void run()');
      // The method identity still hashes the raw first line, so IDs from earlier indexes do not change.
      const discriminator = `0:${EffectString.slice(0, 12)(sha256HexSync('@Override'))}`;
      const rawIdentity = `symbol-v2\nsrc/com/acme/Service.java\njava\nmethod\ncom.acme.Service.run\n${discriminator}`;
      expect(run.id).toBe(`cgs_${EffectString.slice(0, 32)(sha256HexSync(rawIdentity))}`);
      expect(symbol(kotlin.symbols, 'com.acme.ProjectRootPersistentStateComponent').signature).toBe(
        'class ProjectRootPersistentStateComponent : Base()',
      );
      expect(symbol(kotlin.symbols, 'com.acme.CollectableSerializablePersistentStateComponent').signature).toBe(
        'abstract class CollectableSerializablePersistentStateComponent<T : Any>',
      );
    }),
  );
});
