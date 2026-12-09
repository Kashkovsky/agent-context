import type * as ts from 'typescript/ast';
import {Array as EffectArray} from 'effect';
import * as Effect from 'effect';
import * as EffectString from 'effect/String';
import {typescriptQualifiedKey} from './extractor_syntax.js';
import type {CodeGraphFileFacts, CodeGraphSymbol} from './types.js';

interface MemberTarget {
  readonly name: string;
  readonly path: string;
}

/**
 * The name a TypeScript namespace declaration adds to the qualified names of its members. `namespace a.b {}` parses
 * as nested declarations, so each level adds one name. Ambient external modules (`declare module 'x'`) and
 * `declare global` add no name.
 */
export function namespaceDeclarationName(compiler: typeof ts, node: ts.Node): string | undefined {
  if (!compiler.isModuleDeclaration(node) || !compiler.isIdentifier(node.name)) return undefined;
  return node.name.text === 'global' ? undefined : node.name.text;
}

/** Qualifies a declaration under its enclosing symbol, or under the enclosing namespaces at module level. */
export function qualifyDeclarationName(
  stack: readonly Pick<CodeGraphSymbol, 'kind' | 'qualifiedName'>[],
  namespaces: readonly string[],
  name: string,
): string {
  const parent = stack.at(-1);
  return parent === undefined || parent.kind === 'module'
    ? EffectArray.join([...namespaces, name], '.')
    : `${parent.qualifiedName}.${name}`;
}

const QUALIFIED_SCOPE = ':qualified:';
const RELATIVE_SCOPE = ':namespace-relative:';

/** The same-file key for a name relative to an enclosing namespace; other files never look it up. */
function namespaceRelativeKey(qualifiedKey: string): string {
  return Effect.pipe(qualifiedKey, EffectString.replace(QUALIFIED_SCOPE, RELATIVE_SCOPE));
}

/**
 * Code inside a namespace refers to members relative to an enclosing namespace (`X` or `b.X` inside `a` for `a.b.X`),
 * so a namespace member also gets lookup keys relative to each enclosing namespace. These keys use their own scope so
 * that only same-file lookups see them; a namespace-import lookup from another file uses the full qualified name.
 */
export function withNamespaceRelativeKeys(
  symbol: CodeGraphSymbol | undefined,
  namespaces: readonly string[],
): CodeGraphSymbol | undefined {
  const lookupKeys = symbol?.lookupKeys;
  if (symbol === undefined || lookupKeys === undefined || namespaces.length === 0) return symbol;
  const qualifiedKey = typescriptQualifiedKey(symbol.path, symbol.qualifiedName);
  const suffixes = EffectArray.flatMap(lookupKeys, key => {
    const suffix = Effect.pipe(key, EffectString.slice(qualifiedKey.length));
    return Effect.pipe(key, EffectString.startsWith(qualifiedKey)) &&
      (suffix === '' || Effect.pipe(suffix, EffectString.startsWith(':')))
      ? [suffix]
      : [];
  });
  const relativeKeys = EffectArray.flatMap(namespaces, (_, index) => {
    const prefix = `${EffectArray.join(namespaces.slice(0, index + 1), '.')}.`;
    if (!Effect.pipe(symbol.qualifiedName, EffectString.startsWith(prefix))) return [];
    const relative = namespaceRelativeKey(
      typescriptQualifiedKey(symbol.path, Effect.pipe(symbol.qualifiedName, EffectString.slice(prefix.length))),
    );
    return EffectArray.map(suffixes, suffix => `${relative}${suffix}`);
  });
  return {...symbol, lookupKeys: [...new Set([...lookupKeys, ...relativeKeys])]};
}

const filesWithRelativeKeys = new WeakMap<CodeGraphFileFacts, boolean>();

function hasNamespaceRelativeKeys(file: CodeGraphFileFacts): boolean {
  let known = filesWithRelativeKeys.get(file);
  if (known === undefined) {
    known = EffectArray.some(file.symbols, symbol =>
      EffectArray.some(symbol.lookupKeys ?? [], key => Effect.pipe(key, EffectString.includes(RELATIVE_SCOPE))),
    );
    filesWithRelativeKeys.set(file, known);
  }
  return known;
}

/**
 * Adds the namespace-relative keys to each same-file qualified lookup tier, so both match within one tier. Only a file
 * that declares namespace members needs them; other files keep their tiers unchanged.
 */
export function withNamespaceRelativeTiers(
  tiers: readonly (readonly string[])[],
  file: CodeGraphFileFacts | undefined,
): readonly (readonly string[])[] {
  if (file === undefined || !hasNamespaceRelativeKeys(file)) return tiers;
  return EffectArray.map(tiers, tier => [
    ...tier,
    ...EffectArray.flatMap(tier, key =>
      Effect.pipe(key, EffectString.includes(QUALIFIED_SCOPE)) ? [namespaceRelativeKey(key)] : [],
    ),
  ]);
}

/** True when a symbol's qualified name, or one of its namespace-relative names, is the given local name. */
export function hasLocalQualifiedName(symbol: CodeGraphSymbol, localName: string): boolean {
  return (
    symbol.qualifiedName === localName ||
    (symbol.lookupKeys?.includes(namespaceRelativeKey(typescriptQualifiedKey(symbol.path, localName))) ?? false)
  );
}

/** A dotted heritage target that is not an import binding can name a namespace member in the same file. */
export function isLocalQualifiedHeritageTarget(relation: string, targetName: string): boolean {
  return (
    (relation === 'extends' || relation === 'implements') &&
    Effect.pipe(targetName, EffectString.includes('.')) &&
    !Effect.pipe(targetName, EffectString.startsWith('this.')) &&
    !Effect.pipe(targetName, EffectString.startsWith('property.'))
  );
}

/** A dotted member path is a qualified name in its module; a plain member is a declaration name. */
export function memberLookupScope(member: string): 'name' | 'qualified' {
  return Effect.pipe(member, EffectString.includes('.')) ? 'qualified' : 'name';
}

export function finalNameSegment(member: string): string {
  return Effect.pipe(member, EffectString.split('.')).at(-1) ?? member;
}

/**
 * Lookup tiers for a member imported through a namespace binding. A dotted member such as `outer.Deep` first
 * resolves by its qualified name after the reexports of its first namespace, then by its final name as before.
 */
export function namespaceMemberLookupTiers(
  member: string,
  reexportTargets: (name: string) => readonly MemberTarget[],
  lookupTiers: (targets: readonly MemberTarget[]) => readonly (readonly string[])[],
): readonly (readonly string[])[] {
  const [head, ...rest] = Effect.pipe(member, EffectString.split('.'));
  if (rest.length === 0) return lookupTiers(reexportTargets(member));
  const qualified = EffectArray.map(reexportTargets(head), target => ({
    name: EffectArray.join([target.name, ...rest], '.'),
    path: target.path,
  }));
  return [...lookupTiers(qualified), ...lookupTiers(reexportTargets(finalNameSegment(member)))];
}

/** The exported symbol whose qualified name is the dotted member, after the reexports of its first namespace. */
export function qualifiedNamespaceMember(
  member: string,
  reexportTargets: (name: string) => readonly MemberTarget[],
  byPathAndName: ReadonlyMap<string, readonly CodeGraphSymbol[]>,
  select: (candidates: readonly CodeGraphSymbol[]) => CodeGraphSymbol | undefined,
): CodeGraphSymbol | undefined {
  const [head, ...rest] = Effect.pipe(member, EffectString.split('.'));
  if (rest.length === 0) return undefined;
  return select(
    EffectArray.flatMap(reexportTargets(head), target => {
      const qualified = EffectArray.join([target.name, ...rest], '.');
      return EffectArray.filter(
        byPathAndName.get(`${target.path}\0${finalNameSegment(member)}`) ?? [],
        symbol => symbol.exported && symbol.qualifiedName === qualified,
      );
    }),
  );
}
