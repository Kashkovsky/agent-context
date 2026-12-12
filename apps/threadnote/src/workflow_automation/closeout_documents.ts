import {Array as EffectArray} from 'effect';
import {Effect, Option} from 'effect';
import type {NativeCloseoutAdmission} from '@threadnote/workflow-automations/closeout';
import type {WorkflowAutomationError} from '@threadnote/workflow-automations/contracts';
import type {NativeDocumentEnvelope} from '@threadnote/workflow-automations/documents';
import {createNativeDocument} from '@threadnote/workflow-automations/templates';
import {encodeAuthoringDocument} from './authoring_artifacts.js';
import {nativeWorkflowError} from './memory.js';
import {stableJson} from '../workflow_memory/protocol.js';
import * as EffectRecord from 'effect/Record';
import * as EffectString from 'effect/String';
import * as Effect2 from 'effect';

export interface NativeCloseoutPlannedDocument {
  readonly key: string;
  readonly body: string;
  readonly uri: string;
  readonly relations: readonly {readonly type: 'references'; readonly uri: string}[];
}

type NativeDocumentPages = readonly ((next?: string) => NativeDocumentEnvelope)[];
// Packing measures each page with a long stand-in for the next page URI.
const nextPageReserve = Effect2.pipe('x', EffectString.repeat(1024));
const json = (value: unknown) => JSON.stringify(value, null, 2);
const jsonArray = (text: string | undefined): readonly unknown[] | undefined => {
  if (text === undefined) return undefined;
  try {
    const value: unknown = JSON.parse(text);
    return EffectArray.isArray(value) ? value : undefined;
  } catch {
    return undefined;
  }
};
const fitsAuthoringDocument = (document: NativeDocumentEnvelope): boolean => {
  try {
    encodeAuthoringDocument(document);
    return true;
  } catch {
    return false;
  }
};
const sectionsOf = (document: NativeDocumentEnvelope) =>
  EffectRecord.fromEntries(EffectArray.map(document.sections, section => [section.id, section.body]));
const pageTitle = (title: string, index: number) => {
  if (index === 0) return title;
  const suffix = ' — Page ' + (index + 1);
  return (
    Effect2.pipe(title, EffectString.slice(0, 256 - suffix.length), EffectString.replace(/[\uD800-\uDBFF]$/u, '')) +
    suffix
  );
};
const nextLine = (next: string | undefined) => (next === undefined ? '' : '\n\nNext: ' + next);
const listed = (values: readonly unknown[]) => (values.length ? json(values) : 'Listed on another page.');

/**
 * Fill pages with entries in order. An entry joins the current page only while that page still fits one authoring
 * document with room for its next-page link. An entry that alone overflows a later page stays there; encoding then
 * rejects it before any write.
 */
const packPages = <A>(
  entries: readonly A[],
  render: (index: number, entries: readonly A[], next: string | undefined) => NativeDocumentEnvelope,
): NativeDocumentPages => {
  const pages: A[][] = [];
  let current: A[] = [];
  for (const entry of entries) {
    const candidate = [...current, entry];
    if (
      (!current.length && pages.length > 0) ||
      fitsAuthoringDocument(render(pages.length, candidate, nextPageReserve))
    )
      current = candidate;
    else {
      pages.push(current);
      current = [entry];
    }
  }
  pages.push(current);
  return EffectArray.map(pages, (page, index) => (next?: string) => render(index, page, next));
};

/**
 * Split the verified behavior document into pages that each fit one authoring document. A behavior document that
 * fits stays one unchanged page. Otherwise the first page keeps the summary and problem, and the requirement and
 * scenario evidence entries fill the pages in order. Each page links to the next page with a `Next:` line.
 */
export const pageNativeCloseoutBehavior = (behavior: NativeDocumentEnvelope): NativeDocumentPages => {
  if (fitsAuthoringDocument(behavior)) return [() => behavior];
  const sections = sectionsOf(behavior);
  const requirements = jsonArray(sections.requirements);
  const acceptance = jsonArray(sections.acceptance);
  // An unexpected shape stays one page, so encoding reports the size failure as before.
  if (!requirements || !acceptance) return [() => behavior];
  type Entry = {readonly section: 'requirements' | 'acceptance'; readonly value: unknown};
  const entries: Entry[] = [
    ...EffectArray.map(requirements, value => ({section: 'requirements' as const, value})),
    ...EffectArray.map(acceptance, value => ({section: 'acceptance' as const, value})),
  ];
  const values = (page: readonly Entry[], section: Entry['section']) =>
    EffectArray.map(
      EffectArray.filter(page, entry => entry.section === section),
      entry => entry.value,
    );
  return packPages(entries, (index, page, next) =>
    createNativeDocument({
      kind: 'spec',
      title: pageTitle(behavior.title, index),
      sections: {
        ...(index === 0 ? sections : {summary: 'Continued verified behavior evidence.'}),
        requirements: listed(values(page, 'requirements')),
        acceptance: listed(values(page, 'acceptance')) + nextLine(next),
      },
    }),
  );
};

/**
 * Split the closeout handoff the same way. A handoff that fits stays one unchanged page. Otherwise the first page keeps
 * every section, and the phase acceptance evidence entries in its verification section fill the pages in order.
 */
export const pageNativeCloseoutHandoff = (
  handoff: NativeDocumentEnvelope,
  phaseEvidence: readonly unknown[],
): NativeDocumentPages => {
  if (fitsAuthoringDocument(handoff)) return [() => handoff];
  const sections = sectionsOf(handoff);
  const heading = 'Phase acceptance evidence\n';
  const evidence = heading + json(phaseEvidence);
  const verification = sections.verification;
  const found =
    verification === undefined ? undefined : Option.getOrUndefined(EffectString.indexOf(evidence)(verification));
  // An unexpected shape stays one page, so encoding reports the size failure as before.
  if (verification === undefined || found === undefined) return [() => handoff];
  const at = found;
  const before = Effect2.pipe(verification, EffectString.slice(0, at));
  const after = Effect2.pipe(verification, EffectString.slice(at + evidence.length));
  return packPages(phaseEvidence, (index, page, next) =>
    createNativeDocument({
      kind: 'handoff',
      title: pageTitle(handoff.title, index),
      sections:
        index === 0
          ? {...sections, verification: before + heading + listed(page) + after + nextLine(next)}
          : {
              task: 'Continued closeout handoff evidence.',
              verification: heading + listed(page) + nextLine(next),
              'next-step': 'Read the first page of this closeout handoff.',
            },
    }),
  );
};

/** Predict every final body before the caller performs any knowledge mutation. */
export const planNativeCloseoutDocuments = <E, R>(
  admission: NativeCloseoutAdmission,
  owned: readonly {uri: string; memoryId: string; revision: string; destination: string}[],
  preflight: (key: string, body: string) => Effect.Effect<{uri: string}, E, R>,
): Effect.Effect<readonly NativeCloseoutPlannedDocument[], E | WorkflowAutomationError, R> =>
  Effect.gen(function* () {
    const planned: NativeCloseoutPlannedDocument[] = [];
    const title = Effect2.pipe(
      admission.documents.architecture.title,
      EffectString.replace(/ — Implemented architecture$/u, ''),
    );
    const attempt = <A>(f: () => A) => Effect.try({try: f, catch: nativeWorkflowError});
    const add = (key: string, body: string, targets: readonly {uri: string}[] = []) =>
      Effect.gen(function* () {
        const predicted = yield* preflight(key, body);
        const item: NativeCloseoutPlannedDocument = Object.freeze({
          key,
          body,
          uri: predicted.uri,
          relations: Object.freeze(
            EffectArray.map(targets, target => Object.freeze({type: 'references' as const, uri: target.uri})),
          ),
        });
        planned.push(item);
        return item;
      });
    const decisions: NativeCloseoutPlannedDocument[] = [];
    for (let index = 0; index < admission.documents.decisions.length; index++)
      decisions.push(
        yield* add(
          'decision-' + index,
          yield* attempt(() => encodeAuthoringDocument(admission.documents.decisions[index])),
        ),
      );
    let nextIndex: NativeCloseoutPlannedDocument | undefined;
    for (let end = decisions.length; end > 0;) {
      const start = Math.max(0, end - 12);
      const links = [...decisions.slice(start, end), ...(nextIndex ? [nextIndex] : [])];
      const body = yield* attempt(() =>
        encodeAuthoringDocument(
          createNativeDocument({
            kind: 'index',
            title: title + ' — Verified decisions',
            sections: {
              summary: 'Complete original decisions and actual implementation rationale.',
              entries: EffectArray.join(
                EffectArray.map(links, item => '- ' + item.uri),
                '\n',
              ),
            },
          }),
        ),
      );
      nextIndex = yield* add('decisions-' + start, body, links);
      end = start;
    }
    // Write paged documents from last to first, so each page can link to the next one.
    const addPages = (key: string, pages: NativeDocumentPages) =>
      Effect.gen(function* () {
        let next: NativeCloseoutPlannedDocument | undefined;
        for (let index = pages.length - 1; index > 0; index--) {
          const target = next;
          const body = yield* attempt(() => encodeAuthoringDocument(pages[index](target?.uri)));
          next = yield* add(key + '-' + index, body, target ? [target] : []);
        }
        const second = next;
        const body = yield* attempt(() => encodeAuthoringDocument(pages[0](second?.uri)));
        return {head: yield* add(key, body, second ? [second] : []), body, second};
      });
    const behaviorDocument = admission.documents.behavior;
    const behavior = behaviorDocument
      ? yield* addPages('behavior', yield* attempt(() => pageNativeCloseoutBehavior(behaviorDocument)))
      : undefined;
    const handoff = (yield* addPages(
      'handoff',
      yield* attempt(() => pageNativeCloseoutHandoff(admission.documents.handoff, admission.phaseEvidence)),
    )).head;
    const pages: string[][] = [];
    let page: string[] = [];
    let bytes = 0;
    for (const item of owned) {
      const entry = stableJson({
        source: item.uri,
        memoryId: item.memoryId,
        revision: item.revision,
        archive: item.destination,
      });
      const size = new TextEncoder().encode(entry).byteLength;
      if (page.length && bytes + size > 18_000) {
        pages.push(page);
        page = [];
        bytes = 0;
      }
      page.push(entry);
      bytes += size;
    }
    if (page.length) pages.push(page);
    let history: NativeCloseoutPlannedDocument | undefined;
    for (let index = pages.length - 1; index >= 0; index--) {
      const next = history;
      const body = yield* attempt(() =>
        encodeAuthoringDocument(
          createNativeDocument({
            kind: 'history',
            title: title + ' — Retirement history',
            sections: {
              summary:
                'Exact owned draft identities and admitted archive destinations. Completion is recorded in the native closeout receipt.',
              entries: EffectArray.join(pages[index], '\n') + (next ? '\n\nNext: ' + next.uri : ''),
            },
          }),
        ),
      );
      history = yield* add('history-' + index, body, next ? [next] : []);
    }
    const links = [
      ...(nextIndex ? [nextIndex] : []),
      ...(history ? [history] : []),
      ...(behavior ? [behavior.head] : []),
      handoff,
    ];
    const body = yield* attempt(() =>
      encodeAuthoringDocument(
        createNativeDocument({
          kind: 'architecture-current',
          title: admission.documents.architecture.title,
          sections: {
            ...EffectRecord.fromEntries(
              EffectArray.map(admission.documents.architecture.sections, section => [section.id, section.body]),
            ),
            references: EffectArray.join(
              EffectArray.map(links, item => '- [Knowledge](' + item.uri + ')'),
              '\n',
            ),
          },
        }),
      ),
    );
    const architecture = yield* add('architecture', body, links);
    if (behavior) yield* add('behavior', behavior.body, [...(behavior.second ? [behavior.second] : []), architecture]);
    return Object.freeze(planned);
  });
