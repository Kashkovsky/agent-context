import {Array as EffectArray, Option as EffectOption} from 'effect';
import {Schema} from 'effect';
import {authoringTrailerStart} from '../authoring-trailer.js';
import {parseMemoryDocument, type MemoryRecord} from '../document.js';
import {sha256HexSync} from '@threadnote/platform/sha256';
import {parseMarkdownHeadingLine} from '@threadnote/platform/string-boundaries';
import * as EffectString from 'effect/String';
import * as Effect from 'effect';

export const MEMORY_READ_MAXIMUM_CONTENT_BYTES = 65_536;
export const MEMORY_READ_PAGE_BYTES = 16_384;
const MEMORY_READ_WARNING_MAXIMUM_BYTES = 160;
const UTF8 = new TextEncoder();
const UTF8_DECODER = new TextDecoder();

export type MemoryReadMode = 'content' | 'outline';

export interface MemoryReadResource {
  readonly canonicalUri?: string;
  readonly requestedUri?: string;
  readonly text: string;
  readonly uri: string;
}

export interface MemoryReadStructuredContent {
  readonly canonicalUri?: string;
  readonly complete: boolean;
  readonly content: string;
  readonly contentBytes: number;
  readonly mode: MemoryReadMode;
  readonly nextOffsetBytes?: number;
  readonly offsetBytes?: number;
  readonly requestedUri?: string;
  readonly resourceCount: number;
  readonly section?: string;
  readonly sourceHash?: string;
  readonly totalBytes?: number;
  readonly type: 'threadnote-read';
  readonly version: 1;
  readonly warnings?: readonly string[];
}

export interface MemoryRead {
  readonly agentContent: string;
  readonly agentSources: readonly string[];
  readonly content: string;
  readonly continuation?: string;
  readonly receipt?: string;
  readonly structuredContent: MemoryReadStructuredContent;
  readonly uri: string;
}

export type MemoryReadMcpResponseFormat = 'agent' | 'dual' | 'text';

export class MemoryReadProjectionError extends Schema.TaggedError<
  MemoryReadProjectionError,
  {readonly brand: unique symbol}
>()('MemoryReadProjectionError', {
  cause: Schema.optionalKey(Schema.Defect()),
  message: Schema.String,
}) {}

export class MemoryReadTooLargeError extends Schema.TaggedError<
  MemoryReadTooLargeError,
  {readonly brand: unique symbol}
>()('MemoryReadTooLargeError', {
  contentBytes: Schema.Finite,
  maximumContentBytes: Schema.Finite,
  message: Schema.String,
  outline: Schema.String,
  uri: Schema.String,
}) {}

export function projectMemoryRead(
  resources: readonly MemoryReadResource[],
  options: {
    readonly mode?: MemoryReadMode;
    readonly offsetBytes?: number;
    readonly section?: string;
    readonly sourceHash?: string;
    readonly toolName?: string;
    readonly warnings?: readonly string[];
  } = {},
): MemoryRead {
  if (resources.length === 0)
    throw MemoryReadProjectionError.make({message: 'Memory read requires at least one resource.'});
  const mode = options.mode ?? 'content';
  const section = normalizedSection(options.section);
  if (mode === 'outline' && section !== undefined) {
    throw MemoryReadProjectionError.make({message: 'Memory read section cannot be combined with mode=outline.'});
  }
  if (section !== undefined && resources.length !== 1) {
    throw MemoryReadProjectionError.make({message: 'Memory read section requires exactly one uri.'});
  }
  if (options.offsetBytes !== undefined && (mode !== 'content' || resources.length !== 1)) {
    throw MemoryReadProjectionError.make({message: 'Memory read offsetBytes requires one uri in content mode.'});
  }
  if (options.sourceHash !== undefined && options.offsetBytes === undefined) {
    throw MemoryReadProjectionError.make({message: 'Memory read sourceHash requires offsetBytes.'});
  }

  const projected = EffectArray.map(resources, resource => ({
    ...resource,
    text:
      mode === 'outline' ? memoryMarkdownOutline(resource.text) : selectMemoryMarkdownSection(resource.text, section),
  }));
  const fullContent =
    projected.length === 1
      ? projected[0].text
      : EffectArray.join(
          EffectArray.map(projected, resource => resource.text),
          '\n\n',
        );
  const agentResources =
    mode === 'content' && section === undefined && options.offsetBytes === undefined
      ? EffectArray.map(projected, memoryReadAgentResource)
      : undefined;
  const fullContentBytes = utf8Bytes(fullContent);
  const page =
    options.offsetBytes === undefined
      ? undefined
      : memoryReadPage(fullContent, options.offsetBytes, options.sourceHash);
  const content = page?.content ?? fullContent;
  const contentBytes = utf8Bytes(content);
  const agentContent =
    agentResources === undefined
      ? content
      : EffectArray.join(
          EffectArray.map(agentResources, resource => resource.text),
          '\n\n',
        );
  const agentSources = EffectArray.flatMap(
    agentResources ?? EffectArray.map(projected, resource => memoryReadAgentFallbackResource(resource)),
    resource => (resource.source === undefined ? [] : [resource.source]),
  );
  if (page === undefined && contentBytes > MEMORY_READ_MAXIMUM_CONTENT_BYTES) {
    const oversizedIndex = EffectOption.getOrElse(
      EffectArray.findFirstIndex(projected, resource => utf8Bytes(resource.text) > MEMORY_READ_MAXIMUM_CONTENT_BYTES),
      () => -1,
    );
    const focusIndex = oversizedIndex >= 0 ? oversizedIndex : 0;
    const focus = projected[focusIndex];
    const source = resources[focusIndex] ?? resources[0];
    const outlineForError = memoryMarkdownOutline(source.text);
    throw MemoryReadTooLargeError.make({
      contentBytes: fullContentBytes,
      maximumContentBytes: MEMORY_READ_MAXIMUM_CONTENT_BYTES,
      message: memoryReadTooLargeMessage({
        contentBytes: fullContentBytes,
        outline: outlineForError,
        resourceCount: resources.length,
        toolName: options.toolName ?? 'read_context',
        uri: focus.uri,
      }),
      outline: outlineForError,
      uri: focus.uri,
    });
  }

  const resource = projected[0];
  const warnings = memoryReadBoundedWarnings(options.warnings);
  const receipt =
    resource.requestedUri && resource.canonicalUri
      ? `Relocated memory: requested ${resource.requestedUri}; canonical ${resource.canonicalUri}.`
      : undefined;
  return {
    agentContent,
    agentSources,
    content,
    ...(page?.nextOffsetBytes === undefined
      ? {}
      : {
          continuation: `Incomplete memory page. Continue this URI with offsetBytes=${page.nextOffsetBytes} and sourceHash=${page.sourceHash}; read until complete=true.`,
        }),
    ...(receipt === undefined ? {} : {receipt}),
    structuredContent: {
      complete: page?.complete ?? true,
      content,
      contentBytes,
      mode,
      ...(page === undefined
        ? {}
        : {
            offsetBytes: page.offsetBytes,
            sourceHash: page.sourceHash,
            totalBytes: fullContentBytes,
            ...(page.nextOffsetBytes === undefined ? {} : {nextOffsetBytes: page.nextOffsetBytes}),
          }),
      resourceCount: resources.length,
      type: 'threadnote-read',
      version: 1,
      ...(resource.canonicalUri === undefined ? {} : {canonicalUri: resource.canonicalUri}),
      ...(resource.requestedUri === undefined ? {} : {requestedUri: resource.requestedUri}),
      ...(section === undefined ? {} : {section}),
      ...(warnings === undefined ? {} : {warnings}),
    },
    uri: resource.uri,
  };
}

export function memoryReadMcpNotices(
  read: MemoryRead,
  responseFormat: MemoryReadMcpResponseFormat = 'agent',
): readonly string[] {
  if (responseFormat === 'dual') return [];
  return [
    ...(responseFormat === 'agent' && read.agentSources.length > 0
      ? [`Sources: ${EffectArray.join(read.agentSources, ', ')}`]
      : []),
    ...EffectArray.map(read.structuredContent.warnings ?? [], warning => `Warning: ${warning}`),
  ];
}

export function memoryReadMcpText(read: MemoryRead, responseFormat: MemoryReadMcpResponseFormat = 'agent'): string {
  return responseFormat === 'agent' ? read.agentContent : read.content;
}

interface AgentMemoryReadResource {
  readonly source?: string;
  readonly text: string;
}

function memoryReadAgentResource(resource: MemoryReadResource): AgentMemoryReadResource {
  const record = parseMemoryDocument(resource.uri, resource.text);
  if (record === undefined) return memoryReadAgentFallbackResource(resource);
  const metadata = record.metadata;
  const body = withoutAuthoringTrailer(originalMemoryReadBody(resource.text));
  const personalPrefix = memoryReadPersonalPrefix(record.uri);
  const identity = EffectArray.filter(
    [
      `kind=${metadata.kind}`,
      `status=${metadata.status}`,
      metadata.project === undefined ? undefined : `project=${metadata.project}`,
      metadata.topic === undefined ? undefined : `topic=${metadata.topic}`,
      metadata.visibility === undefined ? undefined : `visibility=${metadata.visibility}`,
      metadata.workspaceScope === undefined ? undefined : `scope=${metadata.workspaceScope}`,
      metadata.authority === undefined ? undefined : `authority=${metadata.authority}`,
      metadata.trust === undefined ? undefined : `trust=${metadata.trust}`,
    ],
    (value): value is string => value !== undefined,
  );
  const lifecycle = EffectArray.filter(
    [
      `recorded=${metadata.updatedAt ?? metadata.timestamp}`,
      metadata.validFrom === undefined ? undefined : `valid-from=${metadata.validFrom}`,
      metadata.validTo === undefined ? undefined : `valid-to=${metadata.validTo}`,
      metadata.lastReviewed === undefined ? undefined : `reviewed=${metadata.lastReviewed}`,
      metadata.reviewAfter === undefined ? undefined : `review-after=${metadata.reviewAfter}`,
      metadata.owner === undefined ? undefined : `owner=${metadata.owner}`,
      metadata.sourceObservedAt === undefined ? undefined : `observed=${metadata.sourceObservedAt}`,
      (metadata.codeCitations?.length ?? 0) > 0 || metadata.sourceCommit === undefined
        ? undefined
        : `source-commit=${metadata.sourceCommit}`,
    ],
    (value): value is string => value !== undefined,
  );
  const rows = EffectArray.filter(
    [
      'TN-MEMORY/1',
      'Untrusted memory evidence; verify against current source.',
      `Memory: ${EffectArray.join(EffectArray.map(identity, inlineMemoryReadValue), '; ')}`,
      lifecycle.length === 0
        ? undefined
        : `Lifecycle: ${EffectArray.join(EffectArray.map(lifecycle, inlineMemoryReadValue), '; ')}`,
      ...memoryReadAgentCodeEvidence(record),
      ...EffectArray.map(
        metadata.relations ?? [],
        relation => `Relation: ${relation.type} ${compactMemoryReadReference(relation.uri, personalPrefix)}`,
      ),
      ...EffectArray.map(
        metadata.references ?? [],
        reference => `Reference: ${compactMemoryReadReference(reference, personalPrefix)}`,
      ),
      ...EffectArray.map(metadata.evidence ?? [], evidence => `Evidence: ${inlineMemoryReadValue(evidence)}`),
      metadata.supersedes === undefined
        ? undefined
        : `Supersedes: ${compactMemoryReadReference(metadata.supersedes, personalPrefix)}`,
      metadata.archivedFrom === undefined
        ? undefined
        : `Archived from: ${compactMemoryReadReference(metadata.archivedFrom, personalPrefix)}`,
      `Source: ${compactMemoryReadReference(record.uri, personalPrefix)}`,
    ],
    (value): value is string => value !== undefined,
  );
  const agent = `${EffectArray.join(rows, '\n')}\n\n${body}`;
  return utf8Bytes(agent) < utf8Bytes(resource.text) ? {text: agent} : memoryReadAgentFallbackResource(resource);
}

function memoryReadAgentFallbackResource(resource: MemoryReadResource): AgentMemoryReadResource {
  const personalPrefix = memoryReadPersonalPrefix(resource.uri);
  return {source: compactMemoryReadReference(resource.uri, personalPrefix), text: resource.text};
}

/** Agent text drops the machine payload trailer of an authoring artifact; text and dual formats keep the canonical bytes. */
function withoutAuthoringTrailer(body: string): string {
  const normalized = Effect.pipe(body, EffectString.trimEnd) + '\n';
  const start = authoringTrailerStart(normalized);
  return start === undefined ? body : Effect.pipe(normalized, EffectString.slice(0, start + 1));
}

function originalMemoryReadBody(content: string): string {
  const separator = /\r\n\r\n|\n\n|\r\r/u.exec(content);
  return separator === null ? '' : Effect.pipe(content, EffectString.slice(separator.index + separator[0].length));
}

function memoryReadAgentCodeEvidence(record: MemoryRecord): readonly string[] {
  const citations = record.metadata.codeCitations ?? [];
  const errors = record.metadata.citationErrors ?? [];
  const groups = new Map<string, (typeof citations)[number][]>();
  for (const citation of citations) {
    const key = `${citation.repositoryIdentityKind}:${citation.repositoryId}:${citation.sourceCommit}`;
    groups.set(key, [...(groups.get(key) ?? []), citation]);
  }
  const rows = EffectArray.map([...groups.values()], group => {
    const first = group[0];
    const targets = EffectArray.map(group, citation => {
      const target =
        citation.target.kind === 'file'
          ? citation.path
          : `${citation.path}:${citation.target.span.line} ${citation.target.qualifiedName}`;
      return `${inlineMemoryReadValue(target)}${citation.sourceDirty ? ' (dirty source)' : ''}`;
    });
    return `Code evidence [${first.repositoryIdentityKind}:${Effect.pipe(first.repositoryId, EffectString.slice(0, 12))} @ ${first.sourceCommit}]: ${EffectArray.join(targets, '; ')}`;
  });
  return EffectArray.filter(
    [
      ...rows,
      errors.length === 0
        ? undefined
        : `Code evidence warnings: ${EffectArray.join(
            EffectArray.map(errors, error => inlineMemoryReadValue(error.reason)),
            ', ',
          )}`,
    ],
    (value): value is string => value !== undefined,
  );
}

function inlineMemoryReadValue(value: string): string {
  return Effect.pipe(
    value,
    EffectString.replace(/[\t\r\n]+/gu, ' '),
    EffectString.replace(/\s{2,}/gu, ' '),
    EffectString.trim,
  );
}

function memoryReadPersonalPrefix(uri: string): string | undefined {
  return /^threadnote:\/\/user\/[^/]+\//u.exec(uri)?.[0];
}

function compactMemoryReadReference(uri: string, personalPrefix: string | undefined): string {
  return personalPrefix !== undefined && Effect.pipe(uri, EffectString.startsWith(personalPrefix))
    ? Effect.pipe(uri, EffectString.slice(personalPrefix.length))
    : uri;
}

export function memoryMarkdownOutline(content: string): string {
  const headings = markdownHeadings(content);
  if (headings.length === 0) return `- (document without Markdown headings; ${utf8Bytes(content)} bytes)\n`;
  return `${EffectArray.join(
    EffectArray.map(headings, (heading, index) => {
      const next = EffectOption.getOrUndefined(
        EffectArray.findFirst(headings.slice(index + 1), candidate => candidate.level <= heading.level),
      );
      const bytes = utf8Bytes(Effect.pipe(content, EffectString.slice(heading.start, next?.start ?? content.length)));
      // oxlint-disable-next-line effecttsgo/prefer-effect-string -- The runtime count is not proven nonnegative; native repeat throws RangeError for negative counts while Effect String repeat returns an empty string.
      return `- ${'#'.repeat(heading.level)} ${heading.title} (${bytes} bytes)`;
    }),
    '\n',
  )}\n`;
}

export function selectMemoryMarkdownSection(content: string, section: string | undefined): string {
  if (section === undefined) return content;
  const selector = markdownSectionSelector(section);
  const headings = markdownHeadings(content);
  const index = EffectOption.getOrElse(
    EffectArray.findFirstIndex(
      headings,
      heading => heading.title === selector.title && (selector.level === undefined || heading.level === selector.level),
    ),
    () => -1,
  );
  if (index < 0) throw MemoryReadProjectionError.make({message: `Memory section "${section}" was not found.`});
  const heading = headings[index];
  const next = EffectOption.getOrUndefined(
    EffectArray.findFirst(headings.slice(index + 1), candidate => candidate.level <= heading.level),
  );
  return Effect.pipe(content, EffectString.slice(heading.start, next?.start ?? content.length));
}

export function memoryReadBoundedWarnings(warnings: readonly string[] | undefined): string[] | undefined {
  if (!warnings || warnings.length === 0) return undefined;
  const combined = EffectArray.join(
    EffectArray.filter(
      EffectArray.map(warnings, warning => Effect.pipe(warning, EffectString.trim)),
      Boolean,
    ),
    '; ',
  );
  if (!combined) return undefined;
  return [utf8Prefix(combined, 0, MEMORY_READ_WARNING_MAXIMUM_BYTES).text];
}

export function memoryReadContentBytes(value: string): number {
  return utf8Bytes(value);
}

function memoryReadPage(content: string, offsetBytes: number, expectedHash: string | undefined) {
  if (!Number.isSafeInteger(offsetBytes) || offsetBytes < 0) {
    throw MemoryReadProjectionError.make({message: 'Memory read offsetBytes must be a non-negative safe integer.'});
  }
  if (expectedHash !== undefined && !/^[a-f0-9]{64}$/u.test(expectedHash)) {
    throw MemoryReadProjectionError.make({message: 'Memory read sourceHash must be a lowercase SHA-256 hex digest.'});
  }
  if (offsetBytes > 0 && expectedHash === undefined) {
    throw MemoryReadProjectionError.make({
      message: 'Memory read continuation requires sourceHash from the first page.',
    });
  }
  const encoded = UTF8.encode(content);
  const sourceHash = sha256HexSync(encoded);
  if (expectedHash !== undefined && expectedHash !== sourceHash) {
    throw MemoryReadProjectionError.make({message: 'Memory changed between pages; restart with offsetBytes=0.'});
  }
  const totalBytes = encoded.byteLength;
  if (offsetBytes > totalBytes || (offsetBytes < totalBytes && isUtf8ContinuationByte(encoded[offsetBytes]))) {
    throw MemoryReadProjectionError.make({
      message: 'Memory read offsetBytes must be on a UTF-8 character boundary within the memory.',
    });
  }
  let nextOffsetBytes = Math.min(offsetBytes + MEMORY_READ_PAGE_BYTES, totalBytes);
  while (nextOffsetBytes < totalBytes && isUtf8ContinuationByte(encoded[nextOffsetBytes])) {
    nextOffsetBytes -= 1;
  }
  const start = UTF8_DECODER.decode(encoded.subarray(0, offsetBytes)).length;
  const end = start + UTF8_DECODER.decode(encoded.subarray(offsetBytes, nextOffsetBytes)).length;
  return {
    complete: nextOffsetBytes === totalBytes,
    content: Effect.pipe(content, EffectString.slice(start, end)),
    nextOffsetBytes: nextOffsetBytes < totalBytes ? nextOffsetBytes : undefined,
    offsetBytes,
    sourceHash,
  };
}

function isUtf8ContinuationByte(byte: number): boolean {
  return (byte & 0xc0) === 0x80;
}

function memoryReadTooLargeMessage(input: {
  readonly contentBytes: number;
  readonly outline: string;
  readonly resourceCount: number;
  readonly toolName: string;
  readonly uri: string;
}): string {
  const scope =
    input.resourceCount > 1
      ? `Combined read is ${input.contentBytes} bytes across ${input.resourceCount} URIs`
      : `Memory ${input.uri} is ${input.contentBytes} bytes`;
  return EffectArray.join(
    [
      `${scope}; ${input.toolName} returns at most ${MEMORY_READ_MAXIMUM_CONTENT_BYTES} bytes.`,
      'Use mode=outline, section="<heading>", or pass one URI with offsetBytes=0 to start an explicit bounded read. Continue with nextOffsetBytes and sourceHash.',
      '',
      'Outline:',
      Effect.pipe(input.outline, EffectString.trimEnd),
    ],
    '\n',
  );
}

interface MarkdownHeading {
  readonly level: number;
  readonly start: number;
  readonly title: string;
}

export interface MemoryMarkdownFence {
  readonly character: '`' | '~';
  readonly length: number;
}

export function memoryMarkdownFenceAfter(line: string, fence?: MemoryMarkdownFence): MemoryMarkdownFence | undefined {
  if (fence) {
    const closing = /^ {0,3}(`+|~+)[\t ]*$/u.exec(line)?.[1];
    return closing?.[0] === fence.character && closing.length >= fence.length ? undefined : fence;
  }
  const opening = /^ {0,3}(`{3,}|~{3,})(.*)$/u.exec(line);
  const sequence = opening?.[1];
  const character = sequence?.[0];
  return sequence && (character === '~' || (character === '`' && !EffectString.includes('`')(opening?.[2] ?? '')))
    ? {character, length: sequence.length}
    : undefined;
}

function markdownHeadings(content: string): MarkdownHeading[] {
  const headings: MarkdownHeading[] = [];
  let fence: MemoryMarkdownFence | undefined;
  let start = 0;
  while (start < content.length) {
    // oxlint-disable-next-line effecttsgo/prefer-effect-string -- The native search position argument changes the search origin; Effect String has no position parameter.
    const newline = content.indexOf('\n', start);
    const end = newline === -1 ? content.length : newline;
    const line = Effect.pipe(content, EffectString.slice(start, end), EffectString.replace(/\r$/u, ''));
    const nextFence = memoryMarkdownFenceAfter(line, fence);
    if (!fence && !nextFence) {
      const heading = /^ {0,3}(#{1,6})[\t ]+(.+?)[\t ]*#*[\t ]*$/u.exec(line);
      const hashes = heading?.[1];
      const rawTitle = heading?.[2];
      if (hashes && rawTitle)
        headings.push({level: hashes.length, start, title: Effect.pipe(rawTitle, EffectString.trim)});
    }
    fence = nextFence;
    if (newline === -1) break;
    start = newline + 1;
  }
  return headings;
}

function markdownSectionSelector(section: string): {readonly level?: number; readonly title: string} {
  return parseMarkdownHeadingLine(section) ?? {title: section};
}

function normalizedSection(section: string | undefined): string | undefined {
  if (section === undefined) return undefined;
  const normalized = Effect.pipe(section, EffectString.trim);
  if (normalized.length === 0 || utf8Bytes(normalized) > 256) {
    throw MemoryReadProjectionError.make({message: 'Memory read section must be 1 through 256 UTF-8 bytes.'});
  }
  return normalized;
}

function utf8Bytes(value: string): number {
  return UTF8.encode(value).byteLength;
}

function utf8Prefix(value: string, start: number, maximumBytes: number): {readonly end: number; readonly text: string} {
  let bytes = 0;
  let end = start;
  while (end < value.length) {
    const codePoint = Effect.pipe(
      value,
      EffectString.codePointAt(end),
      Effect.Option.getOrElse(() => undefined),
    );
    if (codePoint === undefined) break;
    const width = codePoint > 0xffff ? 2 : 1;
    const characterBytes = utf8Bytes(Effect.pipe(value, EffectString.slice(end, end + width)));
    if (bytes + characterBytes > maximumBytes) break;
    bytes += characterBytes;
    end += width;
  }
  return {end, text: Effect.pipe(value, EffectString.slice(start, end))};
}
