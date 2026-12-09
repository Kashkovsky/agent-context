import {Array as EffectArray, Option, Order} from 'effect';
import * as Effect from 'effect';
import {expect, it} from 'vitest';
import {extractFileFacts, resolveExtractedRepositoryFacts} from '../../src/extractor.js';
import type {CodeGraphInventoryFile} from '../../src/types.js';

const sourceFile = (path: string, lines: readonly string[]): CodeGraphInventoryFile => {
  const content = EffectArray.join(lines, '\n');
  return {
    blobId: path,
    content,
    contentHash: path,
    language: 'typescript',
    mode: '100644',
    path,
    size: content.length,
    source: 'worktree',
  };
};

const resolvedHeritage = (files: readonly CodeGraphInventoryFile[]) => {
  const facts = resolveExtractedRepositoryFacts(
    EffectArray.map(files, file => extractFileFacts(file)),
    files,
  );
  const symbols = EffectArray.flatMap(facts, file => file.symbols);
  const nameOf = (id: string | undefined) => EffectArray.findFirst(symbols, symbol => symbol.id === id);
  return Effect.pipe(
    EffectArray.flatMap(facts, file => file.edges),
    EffectArray.filter(edge => edge.relation === 'implements' || edge.relation === 'extends'),
    EffectArray.map(
      edge =>
        `${edge.sourceName} ${edge.relation} ${Option.match(nameOf(edge.targetId), {onNone: () => 'unresolved', onSome: symbol => symbol.qualifiedName})}`,
    ),
    EffectArray.sort(Order.String),
  );
};

const library = sourceFile('src/lib.ts', [
  'export interface ICodeEditor {}',
  'export class Base {}',
  'export namespace outer { export namespace inner { export class Deep {} } }',
]);

it('resolves namespace-qualified heritage names to the imported symbol', () => {
  const consumer = sourceFile('src/use.ts', [
    "import * as lib from './lib';",
    'export class A implements lib.ICodeEditor {}',
    'export class B extends lib.Base {}',
    'export class C extends lib.outer.inner.Deep {}',
  ]);
  expect(resolvedHeritage([library, consumer])).toEqual([
    'A implements ICodeEditor',
    'B extends Base',
    'C extends Deep',
  ]);
});

it('resolves heritage through an import-equals namespace binding', () => {
  const consumer = sourceFile('src/use.ts', [
    "import lib = require('./lib');",
    'export class A implements lib.ICodeEditor {}',
  ]);
  expect(resolvedHeritage([library, consumer])).toEqual(['A implements ICodeEditor']);
});

it('leaves qualified heritage unresolved when the namespace is not an import', () => {
  const consumer = sourceFile('src/use.ts', ['export class A implements missing.ICodeEditor {}']);
  expect(resolvedHeritage([library, consumer])).toEqual(['A implements unresolved']);
});
