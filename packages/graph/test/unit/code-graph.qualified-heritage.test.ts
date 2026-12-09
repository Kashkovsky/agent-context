import {Array as EffectArray, Option, Order} from 'effect';
import * as Effect from 'effect';
import {expect, it} from 'vitest';
import {assessCodeGraphResolutionSymbolPublication} from '../../src/resolution/surface.js';
import {
  enrichPersistedTypeScriptReexports,
  reusableReexportSeeds,
} from '../../src/indexer/resolution_candidate_closure.js';
import {
  createRepositoryFactResolver,
  createResolutionAttributor,
  extractFileFacts,
  extractNativeFileFacts,
  resolveExtractedRepositoryFacts,
} from '../../src/extractor.js';
import type {CodeGraphFileFacts, CodeGraphInventoryFile, CodeGraphRelation} from '../../src/types.js';
import {createNativeTypeScriptTestSession, native} from '../helpers/native-typescript-session.js';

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

/**
 * Resolved relationships as `source relation target-qualified-name`. Raw facts exercise the source-relationship
 * resolver; attributed facts carry typed lookup references, which is how the indexer resolves them.
 */
const resolved = (
  files: readonly CodeGraphInventoryFile[],
  relations: readonly CodeGraphRelation[] = ['extends', 'implements'],
  typed = false,
) => {
  const extracted = EffectArray.map(files, file => extractFileFacts(file));
  const facts = resolveExtractedRepositoryFacts(
    typed ? createResolutionAttributor(files)(extracted) : extracted,
    files,
  );
  const symbols = EffectArray.flatMap(facts, file => file.symbols);
  const nameOf = (id: string | undefined) => EffectArray.findFirst(symbols, symbol => symbol.id === id);
  return Effect.pipe(
    EffectArray.flatMap(facts, file => file.edges),
    EffectArray.filter(edge => relations.includes(edge.relation)),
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
  'export namespace other { export class Deep {} }',
  'export function run(value: number) { return value; }',
]);

for (const typed of [false, true]) {
  const mode = typed ? 'typed references' : 'raw facts';

  it(`resolves namespace-qualified heritage names to the imported symbol (${mode})`, () => {
    const consumer = sourceFile('src/use.ts', [
      "import * as lib from './lib';",
      'export class A implements lib.ICodeEditor {}',
      'export class B extends lib.Base {}',
      'export class C extends lib.outer.inner.Deep {}',
      'export class D extends lib.other.Deep {}',
    ]);
    expect(resolved([library, consumer], undefined, typed)).toEqual([
      'A implements ICodeEditor',
      'B extends Base',
      'C extends outer.inner.Deep',
      'D extends other.Deep',
    ]);
  });

  it(`resolves heritage through an import-equals namespace binding (${mode})`, () => {
    const consumer = sourceFile('src/use.ts', [
      "import lib = require('./lib');",
      'export class A implements lib.ICodeEditor {}',
    ]);
    expect(resolved([library, consumer], undefined, typed)).toEqual(['A implements ICodeEditor']);
  });

  it(`leaves qualified heritage unresolved when the namespace is not an import (${mode})`, () => {
    const consumer = sourceFile('src/use.ts', ['export class A implements missing.ICodeEditor {}']);
    expect(resolved([library, consumer], undefined, typed)).toEqual(['A implements unresolved']);
  });

  it(`resolves heritage to a namespace member declared in the same file (${mode})`, () => {
    const local = sourceFile('src/local.ts', [
      'namespace a { export namespace b { export class X {} } export class X {} }',
      'export class Y extends a.b.X {}',
      'export class Z extends a.X {}',
    ]);
    expect(resolved([local], undefined, typed)).toEqual(['Y extends a.b.X', 'Z extends a.X']);
  });

  it(`resolves calls and constructs through a namespace import (${mode})`, () => {
    const star = sourceFile('src/star.ts', [
      "import * as lib from './lib';",
      'export function useStar() { lib.run(1); return new lib.Base(); }',
    ]);
    const equals = sourceFile('src/equals.ts', [
      "import lib = require('./lib');",
      'export function useEquals() { lib.run(2); }',
    ]);
    expect(resolved([library, star, equals], ['calls', 'constructs'], typed)).toEqual([
      'useEquals calls run',
      'useStar calls run',
      'useStar constructs Base',
    ]);
  });

  it(`resolves unqualified references between members of one namespace (${mode})`, () => {
    const local = sourceFile('src/local.ts', [
      'export namespace a {',
      '  export class X {}',
      '  export class Y extends X {}',
      '  export function helper() {}',
      '  export function use() { return helper(); }',
      '  export namespace b { export class Z extends X {} export function inner() { helper(); } }',
      '  export class W extends b.Z {}',
      '}',
    ]);
    expect(resolved([local], ['calls', 'extends'], typed)).toEqual([
      'W extends a.b.Z',
      'Y extends a.X',
      'Z extends a.X',
      'inner calls a.helper',
      'use calls a.helper',
    ]);
  });

  it(`does not match a nested namespace by its relative name from another file (${mode})`, () => {
    const nested = sourceFile('src/nested.ts', [
      'export namespace outer { export class Deep {} }',
      'export namespace wrap { export namespace outer { export class Deep {} } }',
    ]);
    const consumer = sourceFile('src/use.ts', [
      "import * as l from './nested';",
      'export class D extends l.outer.Deep {}',
      'export class E extends l.wrap.outer.Deep {}',
    ]);
    expect(resolved([nested, consumer], undefined, typed)).toEqual([
      'D extends outer.Deep',
      'E extends wrap.outer.Deep',
    ]);
  });

  it(`follows a reexported namespace for qualified heritage (${mode})`, () => {
    const barrel = sourceFile('src/barrel.ts', ["export {outer} from './lib';"]);
    const consumer = sourceFile('src/use.ts', [
      "import * as b from './barrel';",
      'export class C extends b.outer.inner.Deep {}',
    ]);
    expect(resolved([library, barrel, consumer], undefined, typed)).toEqual(['C extends outer.inner.Deep']);
  });

  it(`follows reexports for a namespace-import call (${mode})`, () => {
    const barrel = sourceFile('src/index.ts', ["export {run} from './lib';"]);
    const consumer = sourceFile('src/use.ts', [
      "import * as api from './index';",
      'export function useApi() { api.run(3); }',
    ]);
    expect(resolved([library, barrel, consumer], ['calls'], typed)).toEqual(['useApi calls run']);
  });
}

it('keeps non-exported namespace members local to their file for incremental closure', () => {
  const file = sourceFile('src/local.ts', ['export namespace a { class Hidden { m() {} } export class X { n() {} } }']);
  const [facts] = createResolutionAttributor([file])([extractFileFacts(file)]);
  const published = Effect.pipe(
    EffectArray.filter(facts.symbols, symbol => ['a.Hidden', 'a.Hidden.m', 'a.X.n'].includes(symbol.qualifiedName)),
    EffectArray.map(symbol => [symbol.qualifiedName, assessCodeGraphResolutionSymbolPublication(symbol).gate]),
  );
  expect(published).toEqual([
    ['a.Hidden', 'own-path-local'],
    ['a.Hidden.m', 'own-path-local'],
    ['a.X.n', 'own-path-local'],
  ]);
});

it('rewrites a qualified namespace-member key through persisted reexports when the barrel is not re-extracted', () => {
  const barrel = sourceFile('src/barrel.ts', ["export {outer} from './lib';"]);
  const consumer = sourceFile('src/use.ts', [
    "import * as b from './barrel';",
    'export class C extends b.outer.inner.Deep {}',
  ]);
  const files = [library, barrel, consumer];
  const all = EffectArray.map(files, file => extractFileFacts(file));
  // Incremental attribution sees only the changed consumer, so it cannot follow the barrel itself.
  const changed = createResolutionAttributor(files)([extractFileFacts(consumer)]);
  expect(reusableReexportSeeds(changed)).toContainEqual({name: 'outer', path: 'src/barrel.ts'});
  const enriched = enrichPersistedTypeScriptReexports(changed, [
    {importedName: 'outer', localName: 'outer', sourcePath: 'src/barrel.ts', targetPath: 'src/lib.ts'},
  ]);
  const edges = EffectArray.flatMap(
    createRepositoryFactResolver(all, files).resolve(enriched ?? []),
    file => file.edges,
  );
  const heritage = EffectArray.findFirst(edges, edge => edge.relation === 'extends');
  const target = EffectArray.findFirst(
    EffectArray.flatMap(all, file => file.symbols),
    symbol => symbol.id === Option.getOrUndefined(heritage)?.targetId,
  );
  expect(Option.getOrUndefined(target)?.qualifiedName).toBe('outer.inner.Deep');
});

const namespaced = sourceFile('src/ns.ts', [
  'export namespace a.b { export class X { m() {} } export function f() {} }',
  'export namespace c { export namespace d { export const v = 1; } }',
  "declare module 'ambient' { export class Ambient {} }",
  'declare global { interface Window {} }',
  'export class Top {}',
]);
const qualifiedNames = (facts: CodeGraphFileFacts) =>
  Effect.pipe(
    EffectArray.filter(facts.symbols, symbol => symbol.kind !== 'module'),
    EffectArray.map(symbol => symbol.qualifiedName),
    EffectArray.sort(Order.String),
  );
const expectedNamespaced = ['Ambient', 'Top', 'Window', 'a.b.X', 'a.b.X.m', 'a.b.f', 'c.d.v'];

it('qualifies namespace members with every enclosing namespace', () => {
  expect(qualifiedNames(extractFileFacts(namespaced))).toEqual(expectedNamespaced);
});

native(it)('qualifies namespace members with the native parser', async () => {
  const session = await createNativeTypeScriptTestSession();
  try {
    expect(qualifiedNames(await extractNativeFileFacts(namespaced, session))).toEqual(expectedNamespaced);
  } finally {
    await session.close();
  }
});
