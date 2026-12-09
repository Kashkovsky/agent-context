import {Array as EffectArray} from 'effect';
import {sha256HexSync} from '@threadnote/platform/sha256';
import {codeGraphInventorySha256Hex} from './inventory/identity.js';
import {
  BUILTIN_LANGUAGE_PACK_REGISTRY,
  codeGraphLanguagePackProvenance,
  type CodeGraphLanguagePackRegistryShape,
} from './languages/registry.js';
import {compareCodeUnits} from './ordering.js';
import {codeGraphScopeIdentitySuffix, type CodeGraphScopeIdentity} from './scope/identity.js';
import {CODE_GRAPH_LEXICAL_LOGICAL_VERSION} from './store/lexical_projection.js';
import type {CodeGraphLanguagePackProvenance} from './store/models.js';
import {CODE_GRAPH_EXTRACTOR_SET_VERSION} from './types.js';
import * as EffectString from 'effect/String';
import * as Effect from 'effect';

export interface CodeGraphContentIdentityFile {
  readonly contentHash: string;
  readonly language?: string;
  readonly mode?: string;
  readonly path: string;
}

export interface CodeGraphContentIdentityAccumulator {
  readonly digest: () => string;
  readonly update: (file: CodeGraphContentIdentityFile) => void;
}

/**
 * Extractor-set policies outside language-pack identities. Build request keys include the same text, so a policy change
 * can never reuse a snapshot that an earlier build of the same request published.
 */
export const CODE_GRAPH_EXTRACTOR_SET_POLICY =
  'ignore-policy:3\nresolution-context-policy:semantic-workspace-v1\nfixture-lookup-scope:v1';

export function extractorSetIdentity(
  files: readonly {readonly path: string}[],
  languagePacks: CodeGraphLanguagePackRegistryShape = BUILTIN_LANGUAGE_PACK_REGISTRY,
): string {
  const paths = EffectArray.map(files, file => file.path);
  return codeGraphExtractorSetIdentityFromIdentities(
    languagePacks.activeCacheIdentities(paths),
    languagePacks.activeDerivationIdentities(paths),
  );
}

export function codeGraphExtractorSetIdentityFromPackProvenance(
  provenance: readonly CodeGraphLanguagePackProvenance[],
): string {
  return codeGraphExtractorSetIdentityFromIdentities(
    [...new Set(EffectArray.map(provenance, pack => pack.cacheIdentity))],
    [...new Set(EffectArray.map(provenance, pack => pack.derivationIdentity))],
  );
}

/** Prove that a snapshot's recorded extractor contract still matches the current language packs and policy. */
export function codeGraphSnapshotMatchesCurrentLanguagePacks(
  snapshot: {readonly extractorSet: string},
  provenance: readonly CodeGraphLanguagePackProvenance[] | undefined,
  languagePacks: CodeGraphLanguagePackRegistryShape,
): boolean {
  if (provenance === undefined) return false;
  const previousIds = new Set(EffectArray.map(provenance, pack => pack.id));
  if (previousIds.size !== provenance.length) return false;
  const currentProvenance = EffectArray.map(
    EffectArray.filter(languagePacks.packs, pack => previousIds.has(pack.id)),
    codeGraphLanguagePackProvenance,
  );
  if (currentProvenance.length !== previousIds.size) return false;
  return (
    codeGraphExtractorSetIdentityFromPackProvenance(provenance) === snapshot.extractorSet &&
    codeGraphExtractorSetIdentityFromPackProvenance(currentProvenance) === snapshot.extractorSet
  );
}

function codeGraphExtractorSetIdentityFromIdentities(
  cacheIdentities: readonly string[],
  derivationIdentities: readonly string[],
): string {
  const activeParsers = EffectArray.join([...cacheIdentities].sort(compareCodeUnits), '\n');
  const activeDerivations = EffectArray.join([...derivationIdentities].sort(compareCodeUnits), '\n');
  return sha256HexSync(
    `${CODE_GRAPH_EXTRACTOR_SET_VERSION}\nactive-parser-packs:\n${activeParsers}\nactive-derivations:\n${activeDerivations}\n${CODE_GRAPH_EXTRACTOR_SET_POLICY}`,
  );
}

export function codeGraphContentIdentity(
  extractorSet: string,
  files: readonly CodeGraphContentIdentityFile[],
  scope?: CodeGraphScopeIdentity,
): string {
  return `cgc_${Effect.pipe(codeGraphInventorySha256Hex(graphContentPrefix(extractorSet, scope), files, graphContentLine), EffectString.slice(0, 40))}`;
}

/** Hashes an already strict UTF-16-code-unit-ordered inventory without retaining it in memory. */
export function createCodeGraphContentIdentityAccumulator(
  extractorSet: string,
  scope?: CodeGraphScopeIdentity,
): CodeGraphContentIdentityAccumulator {
  const hasher = new Bun.CryptoHasher('sha256');
  hasher.update(graphContentPrefix(extractorSet, scope));
  let completed: string | undefined;
  let previousPath: string | undefined;
  let rows = 0;
  return {
    digest: () => {
      if (completed === undefined) completed = `cgc_${Effect.pipe(hasher.digest('hex'), EffectString.slice(0, 40))}`;
      return completed;
    },
    update: file => {
      if (completed !== undefined) throw new Error('Code graph content identity is already complete.');
      if (
        Effect.pipe(file.path, EffectString.includes('\0')) ||
        (previousPath !== undefined && compareCodeUnits(previousPath, file.path) >= 0)
      ) {
        throw new Error('Code graph content identity input is not in strict canonical order.');
      }
      if (rows > 0) hasher.update('\n');
      hasher.update(graphContentLine(file));
      previousPath = file.path;
      rows += 1;
    },
  };
}

function graphContentPrefix(extractorSet: string, scope: CodeGraphScopeIdentity | undefined): string {
  return `graph-content-v1\nlexical-storage:${CODE_GRAPH_LEXICAL_LOGICAL_VERSION}\n${extractorSet}\n${codeGraphScopeIdentitySuffix(scope)}`;
}

function graphContentLine(file: CodeGraphContentIdentityFile): string {
  return `${file.path}\0${file.contentHash}\0${file.language ?? ''}\0${file.mode ?? ''}`;
}
