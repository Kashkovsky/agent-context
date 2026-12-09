import {Array as EffectArray} from 'effect';
import {parseImportBindingTarget} from './extractor_syntax.js';
import type {CodeGraphFileFacts} from './types.js';

export interface TypeScriptReexportTarget {
  readonly name: string;
  readonly path: string;
}

type ResolveModule = (sourcePath: string, specifier: string) => string | undefined;

// A facts map is built once per resolution pass and not changed after, so its reexport closures can be reused.
const memo = new WeakMap<ReadonlyMap<string, CodeGraphFileFacts>, Map<string, readonly TypeScriptReexportTarget[]>>();

/** The declarations that an exported name of a module reexports, or the name itself when it is not a reexport. */
export function transitiveTypeScriptReexportTargets(
  path: string,
  name: string,
  factsByPath: ReadonlyMap<string, CodeGraphFileFacts>,
  resolveModule: ResolveModule,
): readonly TypeScriptReexportTarget[] {
  let byKey = memo.get(factsByPath);
  if (byKey === undefined) {
    byKey = new Map();
    memo.set(factsByPath, byKey);
  }
  const key = `${path}\0${name}`;
  const cached = byKey.get(key);
  if (cached !== undefined) return cached;
  const targets = collectReexportTargets(path, name, factsByPath, resolveModule, new Set());
  byKey.set(key, targets);
  return targets;
}

function collectReexportTargets(
  path: string,
  name: string,
  factsByPath: ReadonlyMap<string, CodeGraphFileFacts>,
  resolveModule: ResolveModule,
  visited: ReadonlySet<string>,
): readonly TypeScriptReexportTarget[] {
  const visitKey = `${path}\0${name}`;
  if (visited.has(visitKey)) return [];
  const nextVisited = new Set(visited);
  nextVisited.add(visitKey);
  const targets = EffectArray.flatMap(factsByPath.get(path)?.edges ?? [], edge => {
    if (edge.relation !== 'reexports') return [];
    const binding = parseImportBindingTarget(edge.targetName);
    if (!binding || binding.local !== name || binding.imported === '*' || binding.imported === 'default') return [];
    const targetPath = resolveModule(path, binding.specifier);
    if (targetPath === undefined) return [];
    return collectReexportTargets(targetPath, binding.imported, factsByPath, resolveModule, nextVisited);
  });
  if (targets.length === 0) return [{name, path}];
  return [...new Map(EffectArray.map(targets, target => [`${target.path}\0${target.name}`, target])).values()];
}
