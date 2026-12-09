import type * as ts from 'typescript/ast';
import {Array as EffectArray} from 'effect';
import * as Effect from 'effect';
import * as EffectString from 'effect/String';
import type {CodeGraphSymbol} from './types.js';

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

/** The exported symbol whose qualified name is the dotted member, when exactly one exists in the target module. */
export function qualifiedNamespaceMember(
  targetPath: string | undefined,
  member: string,
  byPathAndName: ReadonlyMap<string, readonly CodeGraphSymbol[]>,
  select: (candidates: readonly CodeGraphSymbol[]) => CodeGraphSymbol | undefined,
): CodeGraphSymbol | undefined {
  if (targetPath === undefined || !Effect.pipe(member, EffectString.includes('.'))) return undefined;
  return select(
    EffectArray.filter(
      byPathAndName.get(`${targetPath}\0${finalNameSegment(member)}`) ?? [],
      symbol => symbol.exported && symbol.qualifiedName === member,
    ),
  );
}
