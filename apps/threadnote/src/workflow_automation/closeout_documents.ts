import {Array as EffectArray} from 'effect';
import {Effect} from 'effect';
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

type BehaviorPage = {readonly requirements: readonly unknown[]; readonly acceptance: readonly unknown[]};
// Packing measures each page with a long stand-in for the next page URI.
const behaviorNextReserve = Effect2.pipe('x', EffectString.repeat(1024));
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

/**
 * Split the verified behavior document into pages that each fit one authoring document. A behavior document that
 * fits stays one unchanged page. Otherwise the first page keeps the summary and problem, and the requirement and
 * scenario evidence entries fill the pages in order. Each page links to the next page with a `Next:` line.
 */
export const pageNativeCloseoutBehavior = (
  behavior: NativeDocumentEnvelope,
): readonly ((next?: string) => NativeDocumentEnvelope)[] => {
  if (fitsAuthoringDocument(behavior)) return [() => behavior];
  const sections = EffectRecord.fromEntries(EffectArray.map(behavior.sections, section => [section.id, section.body]));
  const requirements = jsonArray(sections.requirements);
  const acceptance = jsonArray(sections.acceptance);
  // An unexpected shape stays one page, so encoding reports the size failure as before.
  if (!requirements || !acceptance) return [() => behavior];
  const listed = (values: readonly unknown[]) =>
    values.length ? JSON.stringify(values, null, 2) : 'Listed on another page.';
  const render = (index: number, page: BehaviorPage, next: string | undefined) => {
    const suffix = ' — Page ' + (index + 1);
    const title =
      index === 0
        ? behavior.title
        : Effect2.pipe(
            behavior.title,
            EffectString.slice(0, 256 - suffix.length),
            EffectString.replace(/[\uD800-\uDBFF]$/u, ''),
          ) + suffix;
    return createNativeDocument({
      kind: 'spec',
      title,
      sections: {
        ...(index === 0 ? sections : {summary: 'Continued verified behavior evidence.'}),
        requirements: listed(page.requirements),
        acceptance: listed(page.acceptance) + (next === undefined ? '' : '\n\nNext: ' + next),
      },
    });
  };
  const units = [
    ...EffectArray.map(requirements, value => ({requirements: [value], acceptance: []})),
    ...EffectArray.map(acceptance, value => ({requirements: [], acceptance: [value]})),
  ];
  const pages: BehaviorPage[] = [];
  let current: BehaviorPage = {requirements: [], acceptance: []};
  for (const unit of units) {
    const candidate = {
      requirements: [...current.requirements, ...unit.requirements],
      acceptance: [...current.acceptance, ...unit.acceptance],
    };
    const empty = !current.requirements.length && !current.acceptance.length;
    // An entry that alone overflows a later page stays there; encoding then rejects it before any write.
    if ((empty && pages.length > 0) || fitsAuthoringDocument(render(pages.length, candidate, behaviorNextReserve)))
      current = candidate;
    else {
      pages.push(current);
      current = unit;
    }
  }
  pages.push(current);
  return EffectArray.map(pages, (page, index) => (next?: string) => render(index, page, next));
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
    const behaviorDocument = admission.documents.behavior;
    const behaviorPages = behaviorDocument ? yield* attempt(() => pageNativeCloseoutBehavior(behaviorDocument)) : [];
    // Write the behavior pages from last to first, so each page can link to the next one.
    let behaviorNext: NativeCloseoutPlannedDocument | undefined;
    let behaviorBody: string | undefined;
    let behavior: NativeCloseoutPlannedDocument | undefined;
    for (let index = behaviorPages.length - 1; index >= 0; index--) {
      const next = behaviorNext;
      const body = yield* attempt(() => encodeAuthoringDocument(behaviorPages[index](next?.uri)));
      if (index > 0) behaviorNext = yield* add('behavior-' + index, body, next ? [next] : []);
      else {
        behaviorBody = body;
        behavior = yield* add('behavior', body, next ? [next] : []);
      }
    }
    const handoff = yield* add('handoff', yield* attempt(() => encodeAuthoringDocument(admission.documents.handoff)));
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
      ...(behavior ? [behavior] : []),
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
    if (behaviorBody !== undefined)
      yield* add('behavior', behaviorBody, [...(behaviorNext ? [behaviorNext] : []), architecture]);
    return Object.freeze(planned);
  });
