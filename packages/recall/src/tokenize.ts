import {Array as EffectArray} from 'effect';
import * as EffectString from 'effect/String';
import * as Effect from 'effect';

const RECALL_TOKEN_PATTERN =
  /[\p{L}\p{N}](?:[\p{L}\p{M}\p{N}]|[._/'\u02bc\u2010-\u2015\u2019\u2212-](?=[\p{L}\p{N}]))*/gu;
const RECALL_CONNECTOR_PATTERN = /[._/'\u02bc\u2010-\u2015\u2019\u2212-]+/u;

/**
 * Extract human-language and identifier-shaped tokens without discarding
 * non-ASCII scripts. Tokens retain their original casing for callers such as
 * exact substring search, while NFC keeps canonically equivalent input stable.
 */
export function recallTokens(value: string): readonly string[] {
  return EffectArray.filter(
    EffectArray.map(
      [...Effect.pipe(normalizeRecallSearchText(value), EffectString.matchAll(RECALL_TOKEN_PATTERN))],
      match => match[0],
    ),
    recallTokenIsSupported,
  );
}

function recallTokenIsSupported(token: string): boolean {
  const characters = [...token];
  return (
    characters.length >= 3 ||
    (characters.length === 2 &&
      /\p{L}/u.test(token) &&
      EffectArray.some(
        characters,
        character =>
          (Effect.pipe(
            character,
            EffectString.codePointAt(0),
            Effect.Option.getOrElse(() => undefined),
          ) ?? 0) > 0x7f,
      ))
  );
}

/** Normalize canonically equivalent text and common human connector variants. */
export function normalizeRecallSearchText(value: string): string {
  return canonicalizeConnectors(Effect.pipe(value, EffectString.normalize('NFC')));
}

/**
 * Produce normalized lexical terms plus the components of compound identifiers.
 * Apostrophe and dash variants share one canonical form, so Ukrainian words and
 * hyphenated identifiers match even when clients use different typography.
 */
export function recallLexicalTerms(value: string): readonly string[] {
  return EffectArray.flatMap(recallTokens(value), recallLexicalTokenTerms);
}

/**
 * Estimated characters that one ranking term cache may hold: keys and stored terms, plus a fixed overhead for each
 * key and term. Past it, inputs are tokenized without caching.
 */
export const RECALL_LEXICAL_TERM_CACHE_CHARACTERS = 32 * 1024 * 1024;
const RECALL_LEXICAL_TERM_CACHE_ENTRY_OVERHEAD = 32;

/** Terms of ranking inputs that one ready-read worker scope already tokenized. `recallLexicalTerms` is pure. */
export interface RecallLexicalTermCache {
  readonly terms: Map<string, readonly string[]>;
  characters: number;
}

export function makeRecallLexicalTermCache(): RecallLexicalTermCache {
  return {terms: new Map(), characters: 0};
}

let activeLexicalTermCache: RecallLexicalTermCache | undefined;

/**
 * Activate a term cache for ranking and return the function that deactivates it. Only a ready-read worker activates
 * one, around one request at a time; every other process tokenizes as before.
 */
export function activateRecallLexicalTermCache(cache: RecallLexicalTermCache): () => void {
  const previous = activeLexicalTermCache;
  activeLexicalTermCache = cache;
  return () => {
    activeLexicalTermCache = previous;
  };
}

/** `recallLexicalTerms` through the active ranking term cache, when one is active. */
export function cachedRecallLexicalTerms(value: string): readonly string[] {
  const cache = activeLexicalTermCache;
  if (cache === undefined) return recallLexicalTerms(value);
  const cached = cache.terms.get(value);
  if (cached !== undefined) return cached;
  const terms = recallLexicalTerms(value);
  const characters = EffectArray.reduce(
    terms,
    value.length + RECALL_LEXICAL_TERM_CACHE_ENTRY_OVERHEAD,
    (total, term) => total + term.length + RECALL_LEXICAL_TERM_CACHE_ENTRY_OVERHEAD,
  );
  if (cache.characters + characters <= RECALL_LEXICAL_TERM_CACHE_CHARACTERS) {
    cache.terms.set(value, terms);
    cache.characters += characters;
  }
  return terms;
}

/** Stream the same normalized terms without retaining a body-sized token array. */
export function* iterateRecallLexicalTerms(value: string): IterableIterator<string> {
  for (const [token] of Effect.pipe(normalizeRecallSearchText(value), EffectString.matchAll(RECALL_TOKEN_PATTERN))) {
    if (recallTokenIsSupported(token)) yield* recallLexicalTokenTerms(token);
  }
}

function recallLexicalTokenTerms(token: string): readonly string[] {
  const canonical = canonicalizeConnectors(token);
  const normalized = Effect.pipe(canonical, EffectString.toLowerCase);
  const components = EffectArray.filter(
    EffectArray.map(
      Effect.pipe(
        canonical,
        EffectString.replace(/([\p{Ll}\p{N}])(\p{Lu})/gu, '$1 $2'),
        EffectString.split(RECALL_CONNECTOR_PATTERN),
      ),
      term => Effect.pipe(term, EffectString.toLowerCase),
    ),
    term => [...term].length >= 2 && term !== normalized,
  );
  return [normalized, ...components];
}

function canonicalizeConnectors(value: string): string {
  return Effect.pipe(
    value,
    EffectString.replace(/[\u02bc\u2019]/gu, "'"),
    EffectString.replace(/[\u2010-\u2015\u2212]/gu, '-'),
  );
}
