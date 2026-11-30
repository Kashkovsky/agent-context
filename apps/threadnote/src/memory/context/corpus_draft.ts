import {Array as EffectArray, Option} from 'effect';
import * as EffectString from 'effect/String';
import {
  memoryMarkdownFenceAfter,
  memoryMarkdownOutline,
  selectMemoryMarkdownSection,
  type MemoryMarkdownFence,
} from '@threadnote/memory/read/projection';
import type {MemoryRecord} from '@threadnote/memory/document';
import {CORPUS_MAX_SECTION_BYTES, type CorpusDecision, type CorpusEvidence} from './corpus_contract.js';

const DEFAULT_BODY_BYTES = 48 * 1024;
const EXCEPTION_BODY_BYTES = 96 * 1024;
const MAX_BODY_BYTES = 256 * 1024;
const encoder = new TextEncoder();
const decoder = new TextDecoder();
const bytes = (value: string) => encoder.encode(value).byteLength;

interface DocumentHeading {
  readonly level: number;
  readonly title: string;
  readonly bytes: number;
}
function documentHeadings(body: string): readonly DocumentHeading[] {
  return EffectArray.flatMap(EffectString.split('\n')(memoryMarkdownOutline(body)), line => {
    const match = /^- (#{1,6}) (.+) \((\d+) bytes\)$/u.exec(line);
    return match ? [{level: match[1].length, title: match[2], bytes: Number(match[3])}] : [];
  });
}

export function validateCorpusDraft(
  body: string,
  canonicalBytes: number,
  sizeException?: string,
  bodyTargetBytes = DEFAULT_BODY_BYTES,
): void {
  const bodyBytes = bytes(body);
  if (bodyBytes > MAX_BODY_BYTES || (bodyBytes > EXCEPTION_BODY_BYTES && !EffectString.trim(sizeException ?? '')))
    throw new Error('The draft exceeds a corpus size limit. A large draft requires a justified size exception.');
  if (bodyBytes <= bodyTargetBytes && canonicalBytes <= 64 * 1024) return;
  const headings = documentHeadings(body);
  const titles = new Set(EffectArray.map(headings, heading => heading.title));
  if (titles.size !== headings.length) throw new Error('The draft contains ambiguous heading selectors.');
  const overview = Option.getOrUndefined(
    EffectArray.findFirst(headings, heading =>
      /^(?:executive |plain.language )?(?:summary|overview)$/iu.test(heading.title),
    ),
  );
  if (!overview || overview.bytes > 8 * 1024) throw new Error('A large draft needs a concise overview or summary.');
  for (const [index, heading] of headings.entries()) {
    const children = headings[index + 1]?.level > heading.level;
    if (!children && heading.bytes > CORPUS_MAX_SECTION_BYTES)
      throw new Error('A selectable detail section exceeds 16 KiB. Add subheadings.');
  }
}

export interface VerifiedCorpusEvidence extends CorpusEvidence {
  readonly sourceText: string;
  readonly startByte: number;
  readonly sourceKey: string;
}

function literalClaim(line: string): readonly string[] {
  return /\S/u.test(line) ? [`code\0${line}`] : [];
}

export function claimsIn(text: string, initialFence?: MemoryMarkdownFence): readonly string[] {
  let fence = initialFence;
  return EffectArray.flatMap(EffectString.split('\n')(text), rawLine => {
    const line = EffectString.replace(/\r$/u, '')(rawLine);
    const previous = fence;
    fence = memoryMarkdownFenceAfter(line, fence);
    if (previous || fence) return previous === fence ? literalClaim(line) : [];
    if (/^ {0,3}#{1,6}[\t ]+(?:[^\t ].*)$/u.test(line)) return [];
    const prose = EffectString.replace(/^(?:[-+*>]|\d+\.)\s+/u, '')(EffectString.trim(line));
    return prose.length === 0
      ? []
      : EffectArray.map(EffectString.split(/(?<=[.!?])\s+/u)(prose), claim =>
          EffectString.trim(EffectString.replace(/\s+/gu, ' ')(claim)),
        );
  });
}

function directClaims(evidence: readonly VerifiedCorpusEvidence[]): ReadonlySet<string> {
  const groups = new Map<string, VerifiedCorpusEvidence[]>();
  for (const fragment of evidence) {
    const group = groups.get(fragment.sourceKey) ?? [];
    group.push(fragment);
    groups.set(fragment.sourceKey, group);
  }
  const claims = new Set<string>();
  for (const group of groups.values()) {
    const ordered = group.sort((a, b) => a.startByte - b.startByte);
    const source = ordered[0];
    const sourceBytes = encoder.encode(source.sourceText);
    const fromSource = (text: string, start: number) => {
      if (source.kind === 'code') {
        const literal = EffectArray.flatMap(EffectString.split('\n')(text), line =>
          literalClaim(EffectString.replace(/\r$/u, '')(line)),
        );
        return [...claimsIn(text), ...literal];
      }
      const before = decoder.decode(sourceBytes.subarray(0, start));
      const previousLine = Option.getOrElse(EffectString.lastIndexOf('\n')(before), () => -1);
      const prefix = EffectString.slice(0, previousLine + 1)(before);
      let fence: MemoryMarkdownFence | undefined;
      for (const line of EffectString.split('\n')(prefix))
        fence = memoryMarkdownFenceAfter(EffectString.replace(/\r$/u, '')(line), fence);
      return claimsIn(text, fence);
    };
    const complete = new Set(fromSource(source.sourceText, 0));
    let text = '';
    let start = 0;
    let end = -1;
    const retain = () => {
      for (const claim of fromSource(text, start)) {
        if (complete.has(claim)) claims.add(claim);
      }
    };
    for (const fragment of ordered) {
      if (fragment.startByte !== end) {
        retain();
        text = '';
        start = fragment.startByte;
      }
      text += fragment.content;
      end = fragment.startByte + bytes(fragment.content);
    }
    retain();
  }
  return claims;
}

export function assembleCorpusDraft(
  previous: string,
  decision: CorpusDecision,
  evidence: readonly VerifiedCorpusEvidence[],
  sources: readonly MemoryRecord[],
): string {
  const byId = new Map(EffectArray.map(evidence, fragment => [fragment.id, fragment]));
  const originalHeadings = new Set(
    EffectArray.flatMap(sources, source => EffectArray.map(documentHeadings(source.body), heading => heading.title)),
  );
  const edits = decision.sectionEdits ?? [];
  if (edits.length === 0 || new Set(EffectArray.map(edits, edit => edit.selector)).size !== edits.length)
    throw new Error('Provide unique reviewed section edits.');
  for (const edit of edits) {
    const selected = EffectArray.flatMap(edit.support, id => Option.toArray(Option.fromNullishOr(byId.get(id))));
    if (!selected.length || selected.length !== edit.support.length)
      throw new Error('Every changed section requires verified support.');
    const supported = directClaims(selected);
    const claims = claimsIn(edit.markdown);
    if (!claims.length || EffectArray.some(claims, claim => !supported.has(claim)))
      throw new Error(
        'A new claim lacks direct support in the selected evidence. Keep the source wording or defer the edit.',
      );
    for (const heading of documentHeadings(edit.markdown)) {
      if (
        !originalHeadings.has(heading.title) &&
        !supported.has(heading.title) &&
        !/^(?:(?:executive |plain.language )?(?:summary|overview)|(?:details?|context|evidence|decisions?|rationale|references?|notes?)\d*)$/iu.test(
          EffectString.replace(/ (?=\d)/gu, '')(heading.title),
        )
      )
        throw new Error('A new heading needs a structural label or direct supporting text.');
    }
  }
  if (decision.action === 'consolidate')
    return EffectArray.join(
      EffectArray.map(edits, edit => EffectString.trim(edit.markdown)),
      '\n\n',
    );
  const sourceHeadings = documentHeadings(previous);
  let body = previous;
  const replaced: string[] = [];
  for (const edit of edits) {
    const matches = EffectArray.filter(sourceHeadings, heading => heading.title === edit.selector);
    if (matches.length !== 1) throw new Error('A rewrite needs an exact unambiguous existing heading.');
    const original = selectMemoryMarkdownSection(previous, edit.selector);
    if (
      EffectArray.some(
        replaced,
        section => EffectString.includes(original)(section) || EffectString.includes(section)(original),
      )
    )
      throw new Error('Section edits overlap. Select independent sections.');
    replaced.push(original);
    const index = EffectString.indexOf(original)(body);
    if (Option.isNone(index)) throw new Error('The reviewed section could not be found after applying other edits.');
    body = `${EffectString.slice(0, index.value)(body)}${EffectString.trim(edit.markdown)}\n\n${EffectString.slice(index.value + original.length)(body)}`;
  }
  return EffectString.trim(body);
}
