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
              '  @Deprecated',
              '  // Kept for old callers.',
              '  public void stop() {}',
              '  public @Deprecated void pause() {}',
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
      // The ID that the extractor gave before this change: identity still hashes the raw first line.
      expect(run.id).toBe('cgs_618352c7078af7c044475469bdf8a020');
      expect(symbol(java.symbols, 'com.acme.Service.stop').signature).toBe('public void stop()');
      expect(symbol(java.symbols, 'com.acme.Service.pause').signature).toBe('public @Deprecated void pause()');
      expect(symbol(kotlin.symbols, 'com.acme.ProjectRootPersistentStateComponent').signature).toBe(
        'class ProjectRootPersistentStateComponent : Base()',
      );
      expect(symbol(kotlin.symbols, 'com.acme.CollectableSerializablePersistentStateComponent').signature).toBe(
        'abstract class CollectableSerializablePersistentStateComponent<T : Any>',
      );
    }),
  );

  it.effect('takes visibility from the modifiers, not from the first line of an annotated declaration', () =>
    Effect.gen(function* () {
      const extract = (path: string, language: string, lines: readonly string[]) =>
        BUILTIN_LANGUAGE_PACK_REGISTRY.extractRawFile({...file(path, EffectArray.join(lines, '\n')), language});
      const exported = (symbols: readonly CodeGraphSymbol[]) =>
        EffectArray.flatMap(symbols, symbol =>
          symbol.kind === 'method' ||
          symbol.kind === 'function' ||
          symbol.kind === 'field' ||
          symbol.kind === 'property'
            ? [[symbol.name, symbol.exported]]
            : [],
        );
      const java = yield* extract('src/com/acme/Service.java', 'java', [
        'package com.acme;',
        'public class Service {',
        '  @Override',
        '  private void hidden() {}',
        '  @Deprecated',
        '  public void shown() {}',
        '  private @Deprecated void hiddenInline() {}',
        '  String label = "private";',
        '}',
        '',
      ]);
      const kotlin = yield* extract('src/com/acme/Service.kt', 'kotlin', [
        'package com.acme',
        '@Target(AnnotationTarget.CLASS)',
        'annotation class Marker',
        '@Suppress("unused")',
        'enum class Color { RED }',
        '@Suppress("unused")',
        'interface Api',
        'class Service {',
        '  @Suppress("unused")',
        '  private fun hidden() {}',
        '  @Suppress("unused")',
        '  fun shown() {}',
        '}',
        '',
      ]);
      const swift = yield* extract('Sources/Service.swift', 'swift', [
        'class Service {',
        '  @objc',
        '  private func hidden() {}',
        '  @discardableResult',
        '  fileprivate func alsoHidden() -> Int { 1 }',
        '  @objc',
        '  public func shown() {}',
        '}',
        '',
      ]);

      expect(exported(java.symbols)).toEqual([
        ['hidden', false],
        ['shown', true],
        ['hiddenInline', false],
        ['label', true],
      ]);
      expect(
        EffectArray.flatMap(kotlin.symbols, symbol =>
          ['Marker', 'Color', 'Api', 'Service'].includes(symbol.name) ? [[symbol.name, symbol.kind]] : [],
        ),
      ).toEqual([
        ['Marker', 'annotation'],
        ['Color', 'enum'],
        ['Api', 'interface'],
        ['Service', 'class'],
      ]);
      expect(exported(kotlin.symbols)).toEqual([
        ['hidden', false],
        ['shown', true],
      ]);
      expect(exported(swift.symbols)).toEqual([
        ['hidden', false],
        ['alsoHidden', false],
        ['shown', true],
      ]);
    }),
  );
});
