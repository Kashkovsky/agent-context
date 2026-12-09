import {Array as EffectArray, Option, pipe} from 'effect';
import * as EffectString from 'effect/String';
import type {CodeGraphReference, CodeGraphSymbol} from '../types.js';

/**
 * Fixture data directories hold input files for tests, often partial or
 * deliberately invalid copies of production or library declarations. In large
 * JVM repositories they can outnumber the production sources.
 */
const FIXTURE_PATH_DIRECTORIES = new Set(['__fixtures__', 'fixtures', 'test-data', 'test_data', 'testdata']);

/** The namespace segment that keeps fixture declarations out of non-fixture lookups. */
const FIXTURE_LOOKUP_NAMESPACE = '~fixture';
const FIXTURE_LOOKUP_MARKER = `:${FIXTURE_LOOKUP_NAMESPACE}:`;

/** Domains and key kinds that already name the declaring file, label or package, so a match is explicit. */
const PATH_SCOPED_LOOKUP_DOMAINS = new Set(['typescript', 'workspace']);

export function isCodeGraphFixturePath(path: string): boolean {
  const directories = pipe(
    path,
    EffectString.replaceAll('\\', '/'),
    EffectString.toLowerCase,
    EffectString.split('/'),
  ).slice(0, -1);
  return EffectArray.some(directories, segment => FIXTURE_PATH_DIRECTORIES.has(segment));
}

/**
 * Fixture files are not on the compile path of the code around them. Their
 * declarations get fixture-scoped lookup keys, so a reference from a
 * non-fixture file never resolves into a fixture copy. A reference from a
 * fixture file tries the fixture scope first at each tier and then the
 * normal keys. Path-scoped keys are explicit and stay unchanged.
 */
export function fixtureScopedSymbol(symbol: CodeGraphSymbol): CodeGraphSymbol {
  if (symbol.lookupKeys === undefined || !isCodeGraphFixturePath(symbol.path)) return symbol;
  return {...symbol, lookupKeys: EffectArray.map(symbol.lookupKeys, key => fixtureLookupKey(key) ?? key)};
}

export function fixtureScopedReference(reference: CodeGraphReference, sourcePath: string): CodeGraphReference {
  if (!isCodeGraphFixturePath(sourcePath)) return reference;
  return {
    ...reference,
    ...(reference.aliasLookupKeys === undefined
      ? {}
      : {aliasLookupKeys: EffectArray.map(reference.aliasLookupKeys, key => fixtureLookupKey(key) ?? key)}),
    lookupTiers: fixtureScopedLookupTiers(reference.lookupTiers, sourcePath),
  };
}

export function fixtureScopedLookupTiers(
  lookupTiers: readonly (readonly string[])[],
  sourcePath: string,
): readonly (readonly string[])[] {
  if (!isCodeGraphFixturePath(sourcePath)) return lookupTiers;
  // Attribution can see facts that were already scoped; add the fixture tiers once.
  if (EffectArray.some(lookupTiers, tier => EffectArray.some(tier, isFixtureLookupKey))) return lookupTiers;
  return EffectArray.flatMap(lookupTiers, tier => {
    const scoped = EffectArray.flatMap(tier, key => {
      const value = fixtureLookupKey(key);
      return value === undefined ? [] : [value];
    });
    return scoped.length > 0 ? [scoped, tier] : [tier];
  });
}

function isFixtureLookupKey(key: string): boolean {
  return pipe(key, EffectString.includes(FIXTURE_LOOKUP_MARKER));
}

function fixtureLookupKey(key: string): string | undefined {
  if (isFixtureLookupKey(key)) return key;
  const separator = pipe(
    key,
    EffectString.indexOf(':'),
    Option.getOrElse(() => -1),
  );
  if (separator <= 0) return undefined;
  const domain = pipe(key, EffectString.slice(0, separator));
  const rest = pipe(key, EffectString.slice(separator + 1));
  if (PATH_SCOPED_LOOKUP_DOMAINS.has(domain) || /^(?:label|module|path):/u.test(rest)) return undefined;
  return `${domain}${FIXTURE_LOOKUP_MARKER}${rest}`;
}
