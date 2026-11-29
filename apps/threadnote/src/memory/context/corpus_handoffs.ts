import {Array as EffectArray, Cause, Effect, FileSystem, Option, Path} from 'effect';
import * as EffectString from 'effect/String';
import {isAgentArtifactPath, parseMemoryDocument, type MemoryRecord} from '@threadnote/memory/document';
import {isMemoryId, memoryIdFromIdentityAlias} from '@threadnote/memory/identity-alias';
import {localUserMemoriesRoot} from '@threadnote/memory/local-path';
import {memoryRelocationSourceCandidates, readMemoryWithRelocations} from '@threadnote/memory/relocation';
import {canonicalResourceUri, parseResourceId, resourceIdWithoutAnchor} from '@threadnote/store/resource-id';
import type {RuntimeConfig} from '@threadnote/workspace/config';
import {uriSegment} from '@threadnote/workspace/manifest';

const MAXIMUM_HANDOFF_PROOF_BODY_BYTES = 32 * 1024;
const MAXIMUM_INBOUND_NAMES = 16_384;
const MAXIMUM_INBOUND_BYTES = 96 * 1024 * 1024;
const MAXIMUM_RECORD_BYTES = 8 * 1024 * 1024;
const decoder = new TextDecoder('utf-8', {fatal: true, ignoreBOM: true});
const releaseStage = '(?:prep(?:aration)?(?:-pr)?|publication-progress|prepublication)';
const version = '(0|[1-9][0-9]{0,5})[.-](0|[1-9][0-9]{0,5})[.-](0|[1-9][0-9]{0,5})';
const releaseFirst = new RegExp(`^(?:patch-)?release-v?${version}-${releaseStage}$`, 'u');
const versionFirst = new RegExp(`^v?${version}-(?:stable-)?release-${releaseStage}$`, 'u');
const terminalState =
  /^(?:abandoned|cancell?ed|closed|complete[d]?|done|merged|released|resolved|shipped|superseded)[.!]?$/iu;
const noPending = /^(?:none|n\/?a|no(?: blockers?)?|not applicable)[.!]?$/iu;
const finalPublication =
  /\b(?:github published|published and verified|publication (?:and [^.;\r\n]{1,48} )?(?:is |are )?complete|immutable release [^.;\r\n]{0,96}published)\b/iu;
const separatePending =
  /\b(?:independent|separate|unrelated)\s+(?:blocker|follow-up|issue|work)\b|^\s*(?:[-*]\s+)?(?:not done|pending|blockers?)\s*[:.]|\b(?:paused|awaiting|waiting for|blocked by|still needs|remains? (?:blocked|open|pending))\b/iu;

function unresolvedReleaseWork(lines: readonly string[]) {
  return EffectArray.some(
    lines,
    line =>
      separatePending.test(line) && !/^\s*(?:[-*]\s+)?blockers?\s*[:.]\s*(?:none|no blockers?)[.!]?\s*$/iu.test(line),
  );
}

function proseLines(body: string) {
  let fence: string | undefined;
  const prose: string[] = [];
  for (const raw of EffectString.split(/\r?\n/u)(body)) {
    const marker = /^ {0,3}(`{3,}|~{3,})/u.exec(raw)?.[1];
    if (marker) {
      if (fence === undefined) fence = marker;
      else if (marker[0] === fence[0] && marker.length >= fence.length) fence = undefined;
    } else if (fence === undefined && !/^(?: {4}|\t| {0,3}>)/u.test(raw)) {
      prose.push(raw);
    }
  }
  return prose;
}

const inlineField = /^\s*(?:[-*]\s+)?(?:\*\*)?(status|next(?:[ _-]steps?)?|blockers?)\s*[:.](?:\*\*)?\s*(.*?)\s*$/iu;
const fieldHeading = /^(#{2,6})\s+(status|next(?:[ _-]steps?)?|blockers?)\s*$/iu;
const anyHeading = /^(#{1,6})\s+/u;

function explicitFields(lines: readonly string[]) {
  const fields = new Map<string, string[]>();
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    const inline = inlineField.exec(line);
    const heading = fieldHeading.exec(line);
    const name = inline?.[1] ?? heading?.[2];
    if (!name) continue;
    const key = EffectString.replace(/[ _-]/gu, '')(EffectString.toLowerCase(name));
    const parts = inline?.[2] ? [inline[2]] : [];
    const depth = heading?.[1].length;
    for (let next = index + 1; next < lines.length; next += 1) {
      const continuation = EffectString.trim(lines[next]);
      const nextDepth = anyHeading.exec(continuation)?.[1].length;
      if (nextDepth !== undefined && (depth === undefined || nextDepth <= depth)) break;
      if (depth === undefined && inlineField.test(continuation)) break;
      if (continuation) parts.push(continuation);
      else if (heading === null && parts.length > 0) break;
      index = next;
    }
    const values = fields.get(key) ?? [];
    values.push(EffectArray.join(parts, '\n'));
    fields.set(key, values);
  }
  return fields;
}

export function corpusHandoffCompletionHint(record: MemoryRecord, bodyBytes: number) {
  const {kind, status, topic, visibility} = record.metadata;
  if (
    kind !== 'handoff' ||
    status !== 'active' ||
    visibility !== 'personal' ||
    bodyBytes > MAXIMUM_HANDOFF_PROOF_BODY_BYTES
  )
    return undefined;
  const lines = proseLines(record.body);
  const fields = explicitFields(lines);
  const statuses = fields.get('status') ?? [];
  const nextSteps = [
    ...(fields.get('next') ?? []),
    ...(fields.get('nextstep') ?? []),
    ...(fields.get('nextsteps') ?? []),
  ];
  const blockers = [...(fields.get('blocker') ?? []), ...(fields.get('blockers') ?? [])];
  const hasBlocker = EffectArray.some(blockers, value => !noPending.test(value));
  const tag = topic && (releaseFirst.exec(topic) ?? versionFirst.exec(topic));
  if (tag) {
    // A preparation topic can later be reused for the final publication handoff.
    if (EffectArray.some(lines, line => finalPublication.test(line))) return undefined;
    const digits = EffectArray.join(tag.slice(1), '.');
    const escaped = EffectString.replace(/\./gu, '\\.')(digits);
    const exactVersion = new RegExp(`(?:^|[^.0-9A-Za-z-])v?${escaped}(?:$|[^.0-9A-Za-z-]|\\.(?=\\s|$))`, 'u');
    const publishExactTag = new RegExp('^publish (?:the (?:stable )?release )?`?v' + escaped + '`?[.!]?$', 'iu');
    if (
      !hasBlocker &&
      !unresolvedReleaseWork(lines) &&
      EffectArray.every(statuses, value => terminalState.test(value)) &&
      EffectArray.every(nextSteps, value => noPending.test(value) || publishExactTag.test(value)) &&
      EffectArray.some(lines, line => exactVersion.test(line))
    )
      return `v${digits}`;
    if (EffectArray.some(lines, line => exactVersion.test(line))) return 'terminal-review';
  }
  if (
    !hasBlocker &&
    statuses.length > 0 &&
    EffectArray.every(statuses, value => terminalState.test(value)) &&
    nextSteps.length > 0 &&
    EffectArray.every(nextSteps, value => noPending.test(value)) &&
    !EffectArray.some(lines, line =>
      /\b(?:awaiting|blocked by|waiting for)\b|\b(?:remains?|still)\s+(?:blocked|open|pending)\b|^\s*(?:[-*]\s+)?(?:pending|not done)\s*:/iu.test(
        line,
      ),
    )
  )
    return 'terminal';
  return undefined;
}

export function corpusHandoffLinkKey(link: string): string {
  try {
    const canonical = resourceIdWithoutAnchor(parseResourceId(link)).canonicalUri;
    return memoryIdFromIdentityAlias(canonical) ?? canonical;
  } catch {
    return link;
  }
}

export function corpusHandoffLinks(metadata: MemoryRecord['metadata']): readonly string[] {
  return [
    ...EffectArray.map(metadata.relations ?? [], relation => relation.uri),
    ...(metadata.references ?? []),
    ...(metadata.evidence ?? []),
    ...(metadata.supersedes ? [metadata.supersedes] : []),
  ];
}

/** Run before copy and removal under the canonical mutation lock. */
export const corpusHandoffInboundState = Effect.fn('corpusHandoff.inboundState')(
  function* (config: RuntimeConfig, target: {readonly uri: string; readonly memoryId?: string}) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const home = yield* fs.realPath(config.agentContextHome);
    const root = yield* localUserMemoriesRoot({...config, agentContextHome: home});
    if ((yield* fs.realPath(root)) !== root) return 'unavailable' as const;
    const scope = canonicalResourceUri('user', [uriSegment(config.user), 'memories']);
    const oldUris = yield* memoryRelocationSourceCandidates(config, target.uri);
    const resolvedOldUris = new Set<string>();
    const directories: string[][] = [[]];
    let remainingNames = MAXIMUM_INBOUND_NAMES;
    let remainingBytes = MAXIMUM_INBOUND_BYTES;
    while (directories.length > 0) {
      const parent = directories.pop()!;
      const names = yield* fs.readDirectory(path.join(root, ...parent));
      remainingNames -= names.length;
      if (remainingNames < 0) return 'unavailable' as const;
      const states = yield* Effect.forEach(
        names,
        name =>
          Effect.gen(function* () {
            const parts = [...parent, name];
            if (EffectString.startsWith('.')(name) || isAgentArtifactPath(parts)) return;
            const file = path.join(root, ...parts);
            const info = yield* fs.lstat(file);
            if (info.type === 'Directory') {
              if (parts.length >= 16) return 'unavailable' as const;
              directories.push(parts);
              return;
            }
            if (info.type === 'SymbolicLink') return 'unavailable' as const;
            if (info.type !== 'File' || !EffectString.endsWith('.md')(name)) return;
            const uri = canonicalResourceUri('user', [uriSegment(config.user), 'memories', ...parts]);
            if (uri === target.uri) return;
            const bytes = Number(info.size);
            remainingBytes -= bytes;
            if (remainingBytes < 0 || bytes > MAXIMUM_RECORD_BYTES) return 'unavailable' as const;
            if (bytes === 0) return;
            const data = yield* Effect.scoped(
              Effect.flatMap(fs.open(file, {flag: 'r'}), handle => handle.readAlloc(bytes + 1)),
            );
            if (Option.isNone(data) || data.value.byteLength !== bytes) return 'unavailable' as const;
            const raw = decoder.decode(data.value);
            const hasTargetIdentity = target.memoryId && EffectString.includes(target.memoryId)(raw);
            if (!hasTargetIdentity && !/^\s*(?:references|evidence|relation|supersedes):/mu.test(raw)) return;
            const record = parseMemoryDocument(uri, raw);
            if (!record) {
              // Some shared directories include ordinary Markdown. A possible target reference still needs review.
              if (EffectString.includes(target.uri)(raw) || hasTargetIdentity) return 'unavailable' as const;
              return;
            }
            if (record.metadata.status !== 'active') return;
            if (target.memoryId && isMemoryId(target.memoryId) && target.memoryId === record.metadata.memoryId)
              return 'unavailable' as const;
            for (const link of corpusHandoffLinks(record.metadata)) {
              const key = corpusHandoffLinkKey(link);
              if (key === target.uri || key === target.memoryId) return 'linked' as const;
              if (!oldUris.has(key) || resolvedOldUris.has(key)) continue;
              const resolved = yield* readMemoryWithRelocations(config, key, {allowedUriScopes: [scope]});
              if (resolved.canonicalUri === target.uri) return 'linked' as const;
              resolvedOldUris.add(key);
            }
          }),
        {concurrency: 8},
      );
      if (states.includes('unavailable')) return 'unavailable' as const;
      if (states.includes('linked')) return 'linked' as const;
    }
    return 'clear' as const;
  },
  Effect.catchCauseIf(
    cause => !Cause.hasInterruptsOnly(cause),
    () => Effect.succeed('unavailable' as const),
  ),
  Effect.timeoutOption('8 seconds'),
  Effect.map(Option.getOrElse(() => 'unavailable' as const)),
);
