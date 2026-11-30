import {Effect, FileSystem, Path, pipe, String as EffectString} from 'effect';
import {parseResourceId} from '@threadnote/store/resource-id';
import {uriSegment} from '@threadnote/workspace/manifest';
import type {RuntimeConfig} from '@threadnote/workspace/config';
import {validatePreviewMemoryPath} from '../../manager/memory/read.js';

interface CorpusMemoryLink {
  readonly title: string;
  readonly path?: string;
  readonly reason?: string;
}

export const resolveCorpusMemoryLink = Effect.fn('corpus.resolveMemoryLink')(function* (
  config: RuntimeConfig,
  uri: string,
  knownTitle?: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const user = uriSegment(config.user);
  const parsed = yield* Effect.try(() => parseResourceId(uri)).pipe(Effect.orElseSucceed(() => undefined));
  const name = parsed?.segments.at(-1);
  const title = knownTitle ?? (name ? EffectString.replace(/\.md$/u, '')(name) : 'Memory');
  const missing = {title, reason: 'No verified local Markdown file is available.'} satisfies CorpusMemoryLink;
  if (parsed?.namespace !== 'user' || parsed.segments[0] !== user || parsed.segments[1] !== 'memories') return missing;
  if (!name || !EffectString.endsWith('.md')(name)) return missing;
  const home = yield* fs.realPath(config.agentContextHome).pipe(Effect.orElseSucceed(() => undefined));
  if (!home) return missing;
  const root = path.join(home, 'data', config.account, 'user', user, 'memories');
  const candidate = path.join(root, ...parsed.segments.slice(2));
  const verified = yield* validatePreviewMemoryPath(root, candidate).pipe(
    Effect.andThen(fs.realPath(candidate)),
    Effect.map(real => real === candidate),
    Effect.orElseSucceed(() => false),
  );
  return verified ? {title, path: candidate} : missing;
});

export function renderCorpusMemoryLink(link: CorpusMemoryLink): string {
  const title = pipe(link.title, EffectString.replace(/[\r\n]/gu, ' '), EffectString.replace(/[[\]\\]/gu, '\\$&'));
  return link.path
    ? `[${title}](<${pipe(link.path, EffectString.replace(/</gu, '%3C'), EffectString.replace(/>/gu, '%3E'))}>)`
    : `${title} (${link.reason})`;
}

export function corpusReportDetail(text: string): string {
  return EffectString.replace(/(?:threadnote|viking):\/\/[^\s,]+/giu, 'a memory')(text);
}
