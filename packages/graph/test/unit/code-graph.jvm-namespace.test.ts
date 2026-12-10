import * as EffectString from 'effect/String';
import {Array as EffectArray, Effect, Layer, Option} from 'effect';
import {expect, it as effectIt} from '@effect/vitest';
import {sha256HexSync} from '@threadnote/platform/sha256';
import {BUILTIN_LANGUAGE_PACK_REGISTRY} from '@threadnote/graph/languages/registry';
import {TreeSitterRuntime} from '@threadnote/graph/tree_sitter/runtime';
import type {CodeGraphInventoryFile} from '@threadnote/graph/types';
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

// Comments next to a package line can be part of the tree-sitter package node text.
const CASES = [
  {
    className: 'State',
    expected: 'com.acme.components.State',
    file: file(
      'src/State.kt',
      'kotlin',
      '// Copyright\npackage com.acme.components\n\n/**\n * @see Other\n */\nabstract class State<T : Any>(initial: T) : Base<T> {\n}\n',
    ),
  },
  {
    className: 'Line',
    expected: 'com.acme.line.Line',
    file: file('src/Line.kt', 'kotlin', 'package com.acme.line // note\nclass Line\n'),
  },
  {
    className: 'Tick',
    expected: 'com.`acme`.tick.Tick',
    file: file('src/Tick.kt', 'kotlin', 'package com.`acme`.tick\n\n/* note */\nclass Tick\n'),
  },
  {
    className: 'Inner',
    expected: 'com.acme.java.Inner',
    file: file('src/Inner.java', 'java', 'package com.acme /* note */ .java; // note\n\npublic class Inner {}\n'),
  },
  {
    className: 'Single',
    expected: 'single.Single',
    file: file('src/Single.java', 'java', 'package single;\nclass Single {}\n'),
  },
];

effectIt.layer(TreeSitterRuntime.layer.pipe(Layer.provideMerge(citationPlatformLayer)))(it => {
  it.effect('uses only the dotted package name as the JVM namespace when comments touch the package line', () =>
    Effect.gen(function* () {
      const extracted = yield* Effect.forEach(CASES, item => BUILTIN_LANGUAGE_PACK_REGISTRY.extractFile(item.file));
      const classNames = EffectArray.map(extracted, (facts, index) => {
        const className = CASES[index].className;
        return Option.getOrUndefined(EffectArray.findFirst(facts.symbols, symbol => symbol.name === className))
          ?.qualifiedName;
      });
      expect(classNames).toEqual(EffectArray.map(CASES, item => item.expected));
    }),
  );
});
