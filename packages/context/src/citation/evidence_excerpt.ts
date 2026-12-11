import {Array as EffectArray} from 'effect';
import {Effect, Option} from 'effect';
import type {MemoryCodeCitationV1} from '@threadnote/memory/code/citation';
import type {CodeGraphInventoryFile, RepositoryIdentity} from '@threadnote/graph/types';
import {
  createCodeGraphSourceSpanCanonicalizer,
  type CodeGraphEffectiveSnapshotCitationEvidence,
} from '@threadnote/graph/citation/primitives';
import {codeGraphFileContentHashMatchesBytes} from '@threadnote/graph/content_identity';
import {TreeSitterRuntime} from '@threadnote/graph/tree_sitter/runtime';
import {CodeGraphLanguagePackRegistry} from '@threadnote/graph/languages/registry';
import {CodeGraphParserPool} from '@threadnote/graph/parser_worker';
import {isTypeScriptSource} from '@threadnote/graph/typescript_runtime';
import type {CodeGraphCitationEvidenceSourceV1} from '@threadnote/graph/citation/capsule';
import {decodeUtf8} from '@threadnote/graph/inventory/content';
import {sha256HexSync} from '@threadnote/platform/sha256';
import * as EffectString from 'effect/String';
import * as Effect2 from 'effect';

export interface ContextHealthCitationSourceExcerptV1 {
  readonly content: string;
  readonly endLine: number;
  readonly excerptHash: string;
  readonly fileBytesHash: string;
  readonly provenance: 'current-verified' | 'historical-verified';
  readonly source: CodeGraphCitationEvidenceSourceV1;
  readonly startLine: number;
  readonly supportsCitation: boolean;
  readonly truncated: boolean;
}

export function citationSourceExcerpt(
  bytes: Uint8Array,
  source: CodeGraphCitationEvidenceSourceV1,
  provenance: ContextHealthCitationSourceExcerptV1['provenance'],
  supportsCitation: boolean,
  options: {
    readonly endLine?: number;
    readonly maximumBytes?: number;
    readonly maximumLines?: number;
    readonly startLine?: number;
  },
): ContextHealthCitationSourceExcerptV1 | undefined {
  const content = decodeUtf8(bytes);
  const startLine = options.startLine ?? 1;
  const endLine = options.endLine;
  const maximumBytes = Math.min(options.maximumBytes ?? 8_192, 32_768);
  const maximumLines = Math.min(options.maximumLines ?? 24, 64);
  if (
    content === undefined ||
    !EffectArray.every([startLine, maximumBytes, maximumLines], value => Number.isSafeInteger(value) && value > 0) ||
    (endLine !== undefined && (!Number.isSafeInteger(endLine) || endLine < startLine))
  )
    return undefined;
  const lines = Effect2.pipe(content, EffectString.split(/\r\n|\r|\n|\u2028|\u2029/u)).slice(startLine - 1, endLine);
  if (lines.length === 0) return undefined;
  const selected: string[] = [];
  let length = 0;
  for (const line of lines.slice(0, maximumLines)) {
    const size = new TextEncoder().encode(line).byteLength + (selected.length === 0 ? 0 : 1);
    if (length + size > maximumBytes) break;
    selected.push(line);
    length += size;
  }
  if (selected.length === 0) return undefined;
  const excerpt = EffectArray.join(selected, '\n');
  return {
    content: excerpt,
    endLine: startLine + selected.length - 1,
    excerptHash: sha256HexSync(excerpt),
    fileBytesHash: sha256HexSync(bytes),
    provenance,
    source,
    startLine,
    supportsCitation,
    truncated: selected.length < lines.length,
  };
}

/**
 * Membership is proved by leased snapshot facts, independently of citation-authored hashes. The signature hash is
 * not compared: matching file bytes and span already fix the cited text, and the signature is display text that an
 * extractor policy change can rewrite.
 */
export function historicalSnapshotCitationMatches(
  citation: MemoryCodeCitationV1,
  evidence: CodeGraphEffectiveSnapshotCitationEvidence,
): boolean {
  const files = EffectArray.filter(evidence.filesByPaths, observation => observation.path === citation.path);
  const file = files.length === 1 ? files[0].file : undefined;
  if (
    file === undefined ||
    file.path !== citation.path ||
    (file.contentHash !== citation.fileContentHash.value && file.rawContentHash !== citation.fileContentHash.value)
  )
    return false;
  const target = citation.target;
  if (target.kind === 'file') return true;
  const symbols = EffectArray.filter(evidence.symbolsByIds, symbol => symbol.id === target.nodeId);
  if (symbols.length !== 1) return false;
  const symbol = symbols[0];
  return (
    symbol.path === citation.path &&
    symbol.contentHash === file.contentHash &&
    symbol.kind === target.symbolKind &&
    symbol.language === target.language &&
    symbol.name === target.name &&
    symbol.qualifiedName === target.qualifiedName &&
    symbol.span.line === target.span.line &&
    symbol.span.column === target.span.column &&
    symbol.span.endLine === target.span.endLine &&
    symbol.span.endColumn === target.span.endColumn
  );
}

/**
 * Outcome of the independent byte re-check. `extraction-unavailable` means the symbol could not be re-extracted here
 * (no parser session, or a degraded extraction); it is never reported as a match.
 */
export type HistoricalCitationBytesCheckV1 = 'verified' | 'mismatch' | 'extraction-unavailable';

/** Production TypeScript citation extraction uses the same bounded worker exchange as indexing. */
const extractHistoricalCitationFacts = Effect.fn('contextHealth.extractHistoricalCitationFacts')(function* (
  file: CodeGraphInventoryFile,
  bytes: Uint8Array,
  threadnoteHome: string,
) {
  const packs = yield* CodeGraphLanguagePackRegistry;
  if (isTypeScriptSource(file.path)) {
    if (Option.isNone(packs.match(file.path))) return undefined;
    const backend = packs.typeScriptBackend ?? 'bundled';
    const pool = yield* Effect.serviceOption(CodeGraphParserPool);
    if (Option.isSome(pool)) {
      if (pool.value.typeScriptBackend !== backend) return undefined;
      const parsed = yield* pool.value.extract(file, threadnoteHome);
      return parsed.degraded ? undefined : packs.postprocessFile(file, parsed.facts);
    }
    if (backend === 'native') return undefined;
  }
  const runtime = yield* Effect.serviceOption(TreeSitterRuntime);
  if (Option.isNone(runtime)) return undefined;
  return yield* packs.extractFile({...file, bytes}).pipe(
    Effect.provideService(TreeSitterRuntime, runtime.value),
    Effect.orElseSucceed(() => undefined),
  );
});

export const checkHistoricalCitationBytes = Effect.fn('contextHealth.checkHistoricalCitationBytes')(function* (
  citation: MemoryCodeCitationV1,
  objectFormat: RepositoryIdentity['objectFormat'],
  bytes: Uint8Array,
  threadnoteHome: string,
) {
  if (!codeGraphFileContentHashMatchesBytes(citation.fileContentHash.value, objectFormat, bytes))
    return 'mismatch' as const;
  const target = citation.target;
  if (target.kind === 'file') return 'verified' as const;
  const source = decodeUtf8(bytes);
  if (source === undefined) return 'mismatch' as const;
  const fragment = createCodeGraphSourceSpanCanonicalizer(source).fragment(target.span);
  if (!fragment.ok || fragment.fragment.sha256 !== target.fragmentHash.value) return 'mismatch' as const;
  if (target.signatureHash === undefined) return 'verified' as const;
  // A citation with a signature also proves symbol identity by re-extraction. The signature text itself is not
  // compared: the file and fragment hashes already fix the cited bytes, and an extractor policy change can rewrite
  // the display signature (for example, decorators and annotations removed from it) without a source change.
  const facts = yield* extractHistoricalCitationFacts(
    {
      blobId: '',
      content: source,
      contentHash: citation.fileContentHash.value,
      language: target.language,
      mode: '100644',
      path: citation.path,
      size: bytes.byteLength,
      source: 'commit',
    },
    bytes,
    threadnoteHome,
  );
  if (facts === undefined) return 'extraction-unavailable' as const;
  const matches = EffectArray.filter(
    facts.symbols,
    symbol =>
      symbol.kind === target.symbolKind &&
      symbol.language === target.language &&
      symbol.name === target.name &&
      symbol.qualifiedName === target.qualifiedName &&
      symbol.span.line === target.span.line &&
      symbol.span.column === target.span.column &&
      symbol.span.endLine === target.span.endLine &&
      symbol.span.endColumn === target.span.endColumn,
  );
  return matches.length === 1 ? ('verified' as const) : ('mismatch' as const);
});
