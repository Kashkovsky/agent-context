import {nativeWorkflowPolicyOf} from '@threadnote/workflow-automations/gates';
import {isJsonObject} from '@threadnote/platform/json';
import {Array as EffectArray, Option as EffectOption} from 'effect';
import {Effect, FileSystem, Path, Schema} from 'effect';
import {ResourceStore} from '@threadnote/store/resource-store';
import {loadRecallMemoryIdentities, withRecallIdentityPreparation} from '@threadnote/recall/index';
import {runCommandEffect} from '@threadnote/platform/command';
import {sha256HexSync} from '../workflow_memory/native_digest.js';
import {WorkflowAutomationError, type WorkflowArtifact} from '@threadnote/workflow-automations/contracts';
import {
  NativeAuthoringDocumentSchema,
  canonicalAuthoringJson,
  decodeNativeAuthoringDocument,
  nativeAuthoringDigest,
  nativeAuthoringIssueSummary,
  nativeSpecIntentDigest,
  validateNativeAuthoring,
  type NativeAuthoringDocument,
  nativePlanIntentPolicyFor,
  nativePlanIntentPolicyForSave,
  type NativePlanIntentPolicyVersion,
} from '@threadnote/workflow-automations/authoring';
import {
  decodeNativeDocument,
  outlineNativeDocument,
  readNativeDocumentSection,
  renderNativeDocument,
  type NativeDocumentEnvelope,
} from '@threadnote/workflow-automations/documents';
import {createNativeDocument, nativeDocumentTemplateDefinitions} from '@threadnote/workflow-automations/templates';
import {compact, documentViews, projectNativeAuthoringDocumentViews} from './authoring_views.js';
export {projectNativeAuthoringDocumentViews} from './authoring_views.js';
import type {RuntimeConfig} from '@threadnote/workspace/config';
import {
  admitNativeAuthoringSave,
  decodeNativeWorkflowRequest,
  nativeWorkflowIntentDigest,
  nativeAuthoringPrefixDigest,
  nativeAuthoringSaveByteBudget,
  type NativeWorkflowState,
} from '@threadnote/workflow-automations/native';
import {inspectWorkflowJournal, withWorkflowLock, workflowJournalLogicalBytes} from '../workflow_memory/journal.js';
import {stableJson} from '../workflow_memory/protocol.js';
import {withWorkflowReadCache} from '../workflow_memory/read_cache.js';
import {withWorkflowRecallRefreshBatch} from '../workflow_memory/recall_refresh.js';
import {readWorkflowSharedRoots} from '../workflow_memory/scopes.js';
import {assertWorkflowEvidenceSnapshot, verifyWorkflowEvidence} from '../workflow_memory/evidence.js';
import {
  CurrentForegroundAuthoringCitationCollector,
  CurrentForegroundAuthoringCitations,
  type ForegroundAuthoringCitationCollector,
} from '../workflow_memory/artifacts.js';
import {workflowArtifactUri} from '../workflow_memory/naming.js';
import {nativeWorkflowError, workflowWriteRequest} from './memory.js';
import {assertNativeJobLiveSource, CurrentNativeJobReadyPromotion, CurrentNativeJobSourceView} from './native_jobs.js';
import {nativeAuthoringRequestSchema} from './authoring_request_schema.js';
export {nativeAuthoringRequestSchema} from './authoring_request_schema.js';
import {
  CurrentNativeAuthoringSave,
  CurrentNativeOperationLimit,
  readNativeWorkflowState,
  writeNativeWorkflowState,
  withNativeWorkflowLock,
  withNativeAuthoringLock,
} from './store.js';
import {
  AuthoringReferenceSchema,
  AuthoringRootSchema,
  artifactReference,
  rootSummary,
  decodeAuthoringArtifact,
  encodeAuthoringArtifact,
  encodeAuthoringDocument,
  compactDraftSave,
  compactPlanField,
  initialAuthoringSave,
  makeAuthoringArtifacts,
  nativePlanPhaseDefinitionHash,
  splitAuthoringText,
  authoringHistoryRelations,
  authoringRelations,
  sourceOnlyCompactChange,
  verifiedAuthoringRoot,
  type AuthoringReference,
  type AuthoringRoot,
  type NativeAuthoringCall,
} from './authoring_artifacts.js';
import * as EffectRecord from 'effect/Record';
import * as EffectString from 'effect/String';
import * as Effect2 from 'effect';

/** Refusals for a repeated save whose intent differs from the admitted one; the start names the original title. */
export const authoringSaveIntentMismatch = 'Resume the exact authoring save admitted by this run.';
export const compactSavePrefixMismatch =
  'The admitted compact save prefix differs from its exact original write sequence.';
const fail = (code: string, message: string) => WorkflowAutomationError.make({code, message});
const digest = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/u));
const id = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u));
const authoringDataPage = Schema.Struct({
  format: Schema.Literal('threadnote-native-authoring-data'),
  version: Schema.Literal(1),
  contentHash: digest,
  content: Schema.String.check(Schema.isMaxLength(32_000)),
});
const authoringIndexPage = Schema.Struct({
  format: Schema.Literal('threadnote-native-authoring-index'),
  version: Schema.Literal(1),
  depth: Schema.Finite.check(Schema.isInt(), Schema.isBetween({minimum: 1, maximum: 3})),
  children: Schema.Array(AuthoringReferenceSchema).check(Schema.isBetweenLength(1, 8)),
});
type Request = typeof nativeAuthoringRequestSchema.Type;
const utf8 = new TextEncoder();
const NATIVE_AUTHORING_DOCUMENT_KEYS = [
  'format',
  'schemaVersion',
  'id',
  'project',
  'title',
  'objective',
  'requirements',
  'context',
  'source',
  'sourceFreeReason',
  'kind',
  'actors',
  'inScope',
  'outOfScope',
  'constraints',
  'observations',
  'scenarios',
  'assumptions',
  'questions',
  'artifacts',
  'review',
  'current',
  'target',
  'phases',
  'decisions',
  'openQuestions',
  'spec',
  'compactOrigin',
] as const;

function isNativeAuthoringDocumentKey(value: string): boolean {
  return EffectArray.some(NATIVE_AUTHORING_DOCUMENT_KEYS, key => key === value);
}

const hasControl = (value: string) =>
  EffectArray.some(
    [...value],
    character =>
      Effect2.pipe(
        character,
        EffectString.charCodeAt(0),
        Effect2.Option.getOrElse(() => NaN),
      ) < 32 ||
      Effect2.pipe(
        character,
        EffectString.charCodeAt(0),
        Effect2.Option.getOrElse(() => NaN),
      ) === 127,
  );
const sourcePathLabel = (origin: string | undefined, relative: string) =>
  `${origin ?? 'source path'} (${EffectArray.join([...relative].slice(0, 128), '') + (relative.length > 128 ? '…' : '')})`;

type SourceFiles = {readonly files: readonly {readonly path: string; readonly sha256: string}[]};
/** The first cited file whose content differs, by its origin label. HEAD is provenance only, so it is not drift. */
export const nativeSourceDrift = (pinned: SourceFiles, observed: SourceFiles, origins?: readonly string[]) => {
  const differs = (a: SourceFiles, b: SourceFiles) =>
    EffectArray.findFirstIndex(
      a.files,
      file => !EffectArray.some(b.files, item => stableJson(item) === stableJson(file)),
    );
  const index = differs(pinned, observed);
  if (index._tag === 'Some') return sourcePathLabel(origins?.[index.value], pinned.files[index.value]?.path ?? '');
  const extra = differs(observed, pinned);
  return extra._tag === 'Some' ? sourcePathLabel(undefined, observed.files[extra.value]?.path ?? '') : undefined;
};

const inspectSource = Effect.fn('workflowAutomation.authoring.inspectSource')(function* (
  repo: string,
  paths: readonly string[],
  live = false,
  origins?: readonly string[],
) {
  const admitted = live ? undefined : yield* CurrentNativeJobSourceView;
  if (admitted) {
    // The admitted view records the checkout storage that the bound path names.
    const root = yield* (yield* FileSystem.FileSystem).realPath(repo);
    if (admitted.repo !== root || paths.length > 128 || new Set(paths).size !== paths.length)
      return yield* fail('invalid-scope', 'Admitted source view differs from the original bound source scope.');
    const files = [] as {path: string; sha256: string}[];
    for (const relative of paths) {
      const file = EffectOption.getOrUndefined(EffectArray.findFirst(admitted.files, item => item.path === relative));
      if (!file) return yield* fail('invalid-scope', 'Admitted source view lacks a required file.');
      files.push({path: relative, sha256: file.object.sha256});
    }
    return {head: admitted.head, files};
  }
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  if (paths.length > 128 || new Set(paths).size !== paths.length)
    return yield* fail('invalid-scope', 'Inspect at most 128 unique existing relative source files.');
  const root = yield* fs.realPath(repo);
  const files: {path: string; sha256: string}[] = [];
  for (const [index, relative] of paths.entries()) {
    if (
      relative.length > 4096 ||
      Effect2.pipe(relative, EffectString.includes('\\')) ||
      Effect2.pipe(relative, EffectString.includes(':')) ||
      hasControl(relative) ||
      path.isAbsolute(relative) ||
      EffectArray.some(
        Effect2.pipe(relative, EffectString.split('/')),
        segment => !segment || segment === '.' || segment === '..',
      )
    )
      return yield* fail('invalid-scope', 'Source paths must be canonical repository-relative files.');
    const label = sourcePathLabel(origins?.[index], relative);
    const unavailable = () =>
      fail(
        'source-path-unavailable',
        `${label}: file is missing or inaccessible. If the change creates this file, declare it in newPaths instead of affectedPaths.`,
      );
    const actual = yield* fs.realPath(path.join(root, relative)).pipe(Effect.mapError(() => unavailable()));
    if (!Effect2.pipe(actual, EffectString.startsWith(root + path.sep)))
      return yield* fail('invalid-scope', 'Source files cannot escape the bound checkout.');
    const stat = yield* fs.stat(actual).pipe(Effect.mapError(() => unavailable()));
    if (stat.type !== 'File') return yield* fail('source-path-not-file', `${label}: expected a regular file.`);
    if (Number(stat.size) > 1_000_000)
      return yield* fail('source-path-too-large', `${label}: files must be at most 1000000 bytes.`);
    const bytes = yield* fs.readFile(actual).pipe(Effect.mapError(() => unavailable()));
    if (bytes.byteLength > 1_000_000)
      return yield* fail('source-path-too-large', `${label}: files must be at most 1000000 bytes.`);
    files.push({path: relative, sha256: sha256HexSync(bytes)});
  }
  const head = Effect2.pipe(
    (yield* runCommandEffect('git', ['-C', root, 'rev-parse', 'HEAD'], {timeoutMs: 10_000})).stdout,
    EffectString.trim,
  );
  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(head))
    return yield* fail('invalid-scope', 'Source inspection requires an existing Git commit.');
  return {head, files};
});

/** Check that each file a change will create is absent, canonical, and has a parent inside the checkout. */
export const inspectNativeNewPaths = Effect.fn('workflowAutomation.authoring.inspectNewPaths')(function* (
  repo: string,
  newPaths: readonly string[],
  allowExisting = false,
) {
  if (newPaths.length === 0) return;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs.realPath(repo);
  for (const relative of newPaths) {
    if (
      relative.length > 4096 ||
      Effect2.pipe(relative, EffectString.includes('\\')) ||
      Effect2.pipe(relative, EffectString.includes(':')) ||
      hasControl(relative) ||
      path.isAbsolute(relative) ||
      EffectArray.some(
        Effect2.pipe(relative, EffectString.split('/')),
        segment => !segment || segment === '.' || segment === '..',
      )
    )
      return yield* fail('invalid-scope', `newPaths ${relative}: must be a canonical repository-relative path.`);
    const target = path.join(root, relative);
    // A symlink, even a dangling one, means the path is taken.
    const linked = yield* fs.readLink(target).pipe(
      Effect.as(true),
      Effect.orElseSucceed(() => false),
    );
    // A resumed task may find the change already created the declared file; a link is never a created file.
    if (allowExisting && linked)
      return yield* fail('invalid-scope', `newPaths ${relative}: must not be a symbolic link.`);
    if (allowExisting && (yield* fs.stat(target).pipe(Effect.orElseSucceed(() => undefined)))?.type === 'Directory')
      return yield* fail('invalid-scope', `newPaths ${relative}: must be a file, not a directory.`);
    const present = linked || (yield* fs.exists(target).pipe(Effect.orElseSucceed(() => true)));
    if (present && !allowExisting)
      return yield* fail(
        'new-path-exists',
        `newPaths ${relative}: file already exists. List existing files in affectedPaths instead.`,
      );
    let ancestor = path.dirname(target);
    while (!(yield* fs.exists(ancestor).pipe(Effect.orElseSucceed(() => true)))) {
      if (
        yield* fs.readLink(ancestor).pipe(
          Effect.as(true),
          Effect.orElseSucceed(() => false),
        )
      )
        return yield* fail('invalid-scope', `newPaths ${relative}: parent must be a directory inside the checkout.`);
      const next = path.dirname(ancestor);
      if (next === ancestor) break;
      ancestor = next;
    }
    const actual = yield* fs
      .realPath(ancestor)
      .pipe(
        Effect.mapError(() => fail('new-path-parent-unavailable', `newPaths ${relative}: parent is inaccessible.`)),
      );
    const inside = actual === root || Effect2.pipe(actual, EffectString.startsWith(root + path.sep));
    const stat = yield* fs.stat(actual).pipe(Effect.orElseSucceed(() => undefined));
    if (!inside || stat?.type !== 'Directory')
      return yield* fail('invalid-scope', `newPaths ${relative}: parent must be a directory inside the checkout.`);
  }
});

/** Preserve the first business-field origin for each source path in document order. */
export const nativeAuthoringSourceOrigins = (document: NativeAuthoringDocument): readonly string[] => {
  const entries = [
    ...EffectArray.map(
      document.context.codeRefs,
      (sourcePath, index) => [sourcePath, `context.codeRefs[${index}]`] as const,
    ),
    ...(document.kind === 'plan'
      ? EffectArray.flatMap(document.phases, (phase, phaseIndex) =>
          EffectArray.map(
            phase.affectedPaths,
            (sourcePath, pathIndex) => [sourcePath, `phases[${phaseIndex}].affectedPaths[${pathIndex}]`] as const,
          ),
        )
      : []),
  ];
  const origins = new Map<string, string>();
  for (const [sourcePath, origin] of entries) if (!origins.has(sourcePath)) origins.set(sourcePath, origin);
  return EffectArray.map(document.source?.files ?? [], file => origins.get(file.path) ?? 'source path');
};

/** Run the same bounded Git/filesystem source inspection before a run is initialized. */
export const inspectNativeSourcePaths = (repo: string, paths: readonly string[], origins?: readonly string[]) =>
  inspectSource(repo, paths, true, origins);

const verifySource = Effect.fn('workflowAutomation.authoring.verifySource')(function* (
  repo: string,
  document: NativeAuthoringDocument,
  live = false,
) {
  if (!document.source) return;
  const origins = nativeAuthoringSourceOrigins(document);
  const source = yield* inspectSource(
    repo,
    EffectArray.map(document.source.files, file => file.path),
    live,
    origins,
  );
  const drifted = nativeSourceDrift(document.source, source, origins);
  if (drifted !== undefined)
    return yield* fail(
      'source-drift',
      `${drifted} changed since inspection. Reconcile the draft and obtain a fresh review where required.`,
    );
});

function isWorkflowArtifact(value: unknown): value is WorkflowArtifact {
  return (
    isJsonObject(value) &&
    typeof value.uri === 'string' &&
    typeof value.memoryId === 'string' &&
    typeof value.revision === 'string' &&
    typeof value.body === 'string' &&
    (value.storageKind === 'durable' || value.storageKind === 'handoff') &&
    (value.state === 'active' || value.state === 'archived')
  );
}

const asArtifact = (value: unknown): WorkflowArtifact => {
  if (!isJsonObject(value) || !isWorkflowArtifact(value.artifact)) {
    throw fail('invalid-readback', 'Native authoring expected a verified memory artifact.');
  }
  return value.artifact;
};
const acceptancePacket = (
  document: NativeAuthoringDocument,
  validation: ReturnType<typeof validateNativeAuthoring>,
  detail?: string,
) => ({
  documentHash: validation.documentHash,
  intentHash: validation.intentHash,
  summary: {
    title: document.title,
    objective: document.objective,
    requirements: EffectArray.map(document.requirements, item => ({
      id: item.id,
      behavior: compact(item.behavior, 100),
    })),
  },
  views: EffectArray.map(documentViews(document), item => ({
    id: item.id,
    outline: outlineNativeDocument(item.document),
  })),
  approvalInstruction:
    document.kind === 'plan' && document.compactOrigin
      ? 'Present the complete current behavior, desired change, bounded scope, acceptance, verification and eligibility rationale. Ask for an actual user response to this exact intent hash. The stored response is caller-asserted; actor identity is not independently verified.'
      : 'Present all material behavior/scenario/domain/contract details before asking for approval; fetch explicit detail where needed.',
  ...(detail === 'document' ? {document} : {}),
});

const ownedAuthoringUris = (state: NativeWorkflowState) =>
  EffectArray.flatMap(state.operations, operation =>
    operation.status === 'verified' && operation.artifact?.state === 'active' ? [operation.artifact.uri] : [],
  );

const validateAuthoringRequest = Effect.fn('workflowAutomation.authoring.validateRequest')(function* (
  state: NativeWorkflowState,
  request: Request,
  document: NativeAuthoringDocument,
) {
  const planIntentPolicyVersion =
    request.command === 'save'
      ? nativePlanIntentPolicyForSave(
          state,
          yield* Effect.try({
            try: () => verifiedAuthoringRoot(state.operations, document.kind),
            catch: nativeWorkflowError,
          }),
          request.confirmation?.intentHash,
        )
      : nativePlanIntentPolicyFor(state);
  const validation = yield* Effect.try({
    try: () => validateNativeAuthoring(document, {...request, planIntentPolicyVersion}),
    catch: nativeWorkflowError,
  });
  return {planIntentPolicyVersion, validation};
});

export const runNativeAuthoring = <R>(
  config: RuntimeConfig,
  input: unknown,
  call: NativeAuthoringCall<R>,
  options: {readonly allowCompactOriginCreation?: boolean} = {},
) =>
  Effect.gen(function* () {
    let request = yield* Schema.decodeUnknownEffect(nativeAuthoringRequestSchema, {onExcessProperty: 'error'})(
      input,
    ).pipe(
      Effect.mapError(() =>
        fail('invalid-request', 'The native authoring request is malformed or contains unsupported fields.'),
      ),
    );
    if (request.command === 'recover' && request.document !== undefined) request = {...request, command: 'save'};
    const base = (action: string) => ({
      protocolVersion: 1,
      executorVersion: 1,
      action,
      runId: request.runId,
      generation: request.generation,
    });
    if (request.command === 'schema')
      return {
        schema: Schema.toJsonSchemaDocument(NativeAuthoringDocumentSchema),
        templates: nativeDocumentTemplateDefinitions,
      };
    yield* call(base('inspect'));
    const stored = yield* readNativeWorkflowState(config, request.runId);
    if (!stored) return yield* fail('run-not-found', 'Start a fresh native run before authoring.');
    let state = stored.state;
    if (request.command === 'save' && state.authoringSave) {
      const document = yield* Effect.try({
        try: () => decodeNativeAuthoringDocument(request.document),
        catch: nativeWorkflowError,
      });
      if (document.id !== state.featureId || document.project !== state.project)
        return yield* fail('binding-drift', 'Authoring document identity must match its existing native binding.');
      const {validation} = yield* validateAuthoringRequest(state, request, document);
      const saving = request.ready && !validation.ready ? {...request, ready: false} : request;
      if (yield* recoverAuthoringChild(config, saving, document, validation, call)) {
        const recovered = yield* readNativeWorkflowState(config, request.runId);
        if (!recovered) return yield* fail('run-not-found', 'The original native run disappeared during recovery.');
        state = recovered.state;
      }
    }
    if (request.command === 'scope-inspect') {
      if (!request.paths) return yield* fail('invalid-request', 'Provide the exact existing source paths to inspect.');
      if (!request.literalOnly) yield* call(base('graph-ready'));
      // currentBinding validation above admits this exact checkout.
      const journal = yield* withWorkflowLock(config, state.bindingId, inspectWorkflowJournal(config, state.bindingId));
      yield* inspectNativeNewPaths(
        journal.state.binding.repo,
        request.newPaths ?? [],
        request.allowExistingNewPaths === true,
      );
      return {
        source: yield* inspectSource(journal.state.binding.repo, request.paths),
        discovery: request.literalOnly ? 'exact-literals' : 'ready-graph',
      };
    }
    if (request.command === 'pin') {
      if (!request.uri) return yield* fail('invalid-request', 'Provide the recalled memory URI to pin.');
      const result = yield* call({...base('read'), uri: request.uri, evidenceRefs: request.evidenceRefs ?? []});
      const artifact = yield* Effect.try({try: () => asArtifact(result), catch: nativeWorkflowError});
      return {reference: artifactReference(artifact), body: artifact.body};
    }
    const evidenceRefs = request.evidenceRefs ?? [];
    const reader = makeAuthoringArtifacts({
      call,
      runId: request.runId,
      generation: request.generation,
      storageKind: state.profile === 'desktop' ? 'durable' : 'handoff',
      codeRefs: [],
      evidenceRefs,
      ownedUris: ownedAuthoringUris(state),
    });
    const load = (uri: string, verifiedArtifact?: WorkflowArtifact) =>
      Effect.gen(function* () {
        const artifact =
          verifiedArtifact ??
          (yield* call({...base('read'), uri, evidenceRefs}).pipe(
            Effect.flatMap(value => Effect.try({try: () => asArtifact(value), catch: nativeWorkflowError})),
          ));
        const root = yield* Effect.try({
          try: () => decodeAuthoringArtifact(artifact.body, AuthoringRootSchema),
          catch: nativeWorkflowError,
        });
        if (root.featureId !== state.featureId)
          return yield* fail('binding-drift', 'This root belongs to another feature.');
        if (
          root.binding.bindingId !== state.bindingId ||
          root.binding.runId !== state.runId ||
          root.binding.generation !== state.generation ||
          root.binding.profile !== state.profile ||
          root.binding.team !== state.team
        )
          return yield* fail('binding-drift', 'This root belongs to another native workflow binding.');
        return {root, artifact};
      });
    const loadDocument = (root: AuthoringRoot) =>
      Effect.gen(function* () {
        const body = yield* reader.readData(root.data);
        if (sha256HexSync(body) !== root.dataHash)
          return yield* fail('invalid-readback', 'Structured authoring data differs from its root digest.');
        const document = yield* Effect.try({
          try: () => decodeNativeAuthoringDocument(JSON.parse(body)),
          catch: nativeWorkflowError,
        });
        if (
          nativeAuthoringDigest(document) !== root.documentHash ||
          nativeSpecIntentDigest(document, root.planIntentPolicyVersion ?? 1) !== root.intentHash ||
          document.id !== root.featureId ||
          document.kind !== root.kind ||
          document.project !== state.project
        )
          return yield* fail('invalid-readback', 'The loaded native document differs from its verified root.');
        return document;
      });
    const admitLinkedSpec = (plan: NativeAuthoringDocument) =>
      Effect.gen(function* () {
        if (plan.kind !== 'plan' || !plan.spec) return undefined;
        const pin = plan.spec;
        const ownUris = new Set(ownedAuthoringUris(state));
        const readExact = (reference: AuthoringReference) =>
          Effect.gen(function* () {
            const artifact = yield* call({
              ...base('read'),
              uri: reference.uri,
              evidenceRefs: ownUris.has(reference.uri) ? [] : [reference],
            }).pipe(Effect.flatMap(value => Effect.try({try: () => asArtifact(value), catch: nativeWorkflowError})));
            if (stableJson(artifactReference(artifact)) !== stableJson(reference) || artifact.state !== 'active')
              return yield* fail('revision-conflict', 'The linked native specification artifact changed.');
            return artifact;
          });
        const artifact = yield* readExact(pin.root);
        const root = yield* Effect.try({
          try: () => decodeAuthoringArtifact(artifact.body, AuthoringRootSchema),
          catch: nativeWorkflowError,
        });
        if (
          root.kind !== 'spec' ||
          root.readiness !== 'ready' ||
          root.featureId !== plan.id ||
          root.binding.runId !== pin.binding.runId ||
          root.binding.bindingId !== pin.binding.bindingId ||
          root.binding.generation !== pin.binding.generation ||
          root.binding.profile !== pin.binding.profile ||
          root.binding.team !== pin.binding.team ||
          root.documentHash !== pin.documentHash ||
          root.intentHash !== pin.intentHash
        )
          return yield* fail('invalid-readback', 'The linked native specification is not the pinned ready root.');

        const active = new Set<string>();
        const chunks: string[] = [];
        let visited = 0;
        let size = 0;
        const visit = (
          reference: AuthoringReference,
          expectedDepth?: number,
        ): Effect.Effect<void, WorkflowAutomationError, R> =>
          Effect.gen(function* () {
            if (active.has(reference.uri) || visited >= 64)
              return yield* fail(
                'invalid-readback',
                'The linked specification data tree is cyclic or over its bounded inventory.',
              );
            active.add(reference.uri);
            visited++;
            const child = yield* readExact(reference);
            const payload = yield* Effect.try({
              try: () => {
                const decoded = decodeAuthoringArtifact(child.body, Schema.Unknown);
                if (!isJsonObject(decoded))
                  throw fail('invalid-readback', 'The linked authoring page must be an object.');
                return decoded;
              },
              catch: nativeWorkflowError,
            });
            if (payload.format === 'threadnote-native-authoring-index') {
              const page = yield* Effect.try({
                try: () => decodeAuthoringArtifact(child.body, authoringIndexPage),
                catch: nativeWorkflowError,
              });
              if (expectedDepth !== undefined && page.depth !== expectedDepth)
                return yield* fail('invalid-readback', 'The linked specification index depth changed.');
              for (const descendant of page.children) yield* visit(descendant, page.depth - 1);
            } else {
              const page = yield* Effect.try({
                try: () => decodeAuthoringArtifact(child.body, authoringDataPage),
                catch: nativeWorkflowError,
              });
              if (expectedDepth !== undefined && expectedDepth !== 0)
                return yield* fail('invalid-readback', 'The linked specification data page is at the wrong depth.');
              const text = yield* Effect.try({
                try: () => {
                  const binary = atob(page.content);
                  if (btoa(binary) !== page.content) throw new Error('Noncanonical base64');
                  return new TextDecoder('utf-8', {fatal: true}).decode(
                    Uint8Array.from(binary, character =>
                      Effect2.pipe(
                        character,
                        EffectString.charCodeAt(0),
                        Effect2.Option.getOrElse(() => NaN),
                      ),
                    ),
                  );
                },
                catch: () => fail('invalid-readback', 'The linked specification data page encoding is invalid.'),
              });
              if (sha256HexSync(text) !== page.contentHash)
                return yield* fail('invalid-readback', 'The linked specification data page hash changed.');
              size += utf8.encode(text).byteLength;
              if (size > 1_000_000)
                return yield* fail('invalid-readback', 'Linked specification data exceeds its read bound.');
              chunks.push(text);
            }
          }).pipe(Effect.ensuring(Effect.sync(() => active.delete(reference.uri))));
        yield* visit(root.data);
        const text = EffectArray.join(chunks, '');
        if (sha256HexSync(text) !== root.dataHash)
          return yield* fail('invalid-readback', 'The linked specification data differs from its root digest.');
        const linked = yield* Effect.try({
          try: () => decodeNativeAuthoringDocument(JSON.parse(text)),
          catch: nativeWorkflowError,
        });
        const linkedValidation = validateNativeAuthoring(linked, {
          ready: true,
          planIntentPolicyVersion: root.planIntentPolicyVersion ?? 1,
          confirmation: root.confirmation,
          review: root.review,
        });
        if (
          linked.kind !== 'spec' ||
          linked.id !== root.featureId ||
          linked.project !== state.project ||
          nativeAuthoringDigest(linked) !== root.documentHash ||
          nativeSpecIntentDigest(linked) !== root.intentHash ||
          !linkedValidation.ready ||
          stableJson(linked.requirements) !== stableJson(plan.requirements) ||
          stableJson(linked.requirements) !== stableJson(pin.requirements) ||
          stableJson(linked.scenarios) !== stableJson(pin.scenarios)
        )
          return yield* fail(
            'invalid-readback',
            'The plan’s linked requirements and scenarios differ from its approved native specification.',
          );
        return {root, artifact, document: linked};
      });
    if (request.command === 'current-plan' || request.command === 'current-authoring') {
      const kind = request.command === 'current-plan' ? 'plan' : request.documentKind;
      if (!kind) return yield* fail('invalid-request', 'Select spec or plan for the current authoring document.');
      // Native receipts, not operation IDs or inferred filenames, own the current root.
      const operation = EffectOption.getOrUndefined(
        EffectArray.findFirst(
          [...state.operations].reverse(),
          entry =>
            entry.status === 'verified' &&
            entry.intent.role === 'authoring-root' &&
            entry.intent.artifactKey === 'author-root-' + kind,
        ),
      );
      if (!operation) return {currentPlan: null};
      if (
        !operation.artifact ||
        operation.intent.bindingId !== state.bindingId ||
        operation.intent.sourceRunId !== state.runId
      )
        return yield* fail('binding-drift', 'The current authoring root lacks its original native receipt.');
      const artifact = yield* reader.read(artifactReference(operation.artifact));
      if (artifact.body !== operation.artifact.body || artifact.body !== operation.intent.body)
        return yield* fail('invalid-readback', 'The current authoring root differs from its verified write intent.');
      const loaded = yield* load(artifact.uri, artifact);
      if (loaded.root.kind !== kind)
        return yield* fail('invalid-readback', 'The current plan receipt does not contain a plan root.');
      const document = yield* loadDocument(loaded.root);
      if (document.kind !== kind)
        return yield* fail('invalid-readback', 'The current authoring kind differs from its receipt.');
      const validation = yield* Effect.try({
        try: () =>
          validateNativeAuthoring(document, {
            ready: true,
            confirmation: loaded.root.confirmation,
            review: loaded.root.review,
            planIntentPolicyVersion: loaded.root.planIntentPolicyVersion ?? 1,
          }),
        catch: nativeWorkflowError,
      });
      if (request.command === 'current-authoring')
        return {
          currentAuthoring: {
            ...rootSummary(loaded.root, artifact),
            ...(request.detail === 'document' ? {document} : {}),
            packet: acceptancePacket(document, validation, request.detail),
            blockers: validation.issues,
          },
        };
      // Standard plans use the existing authoring readiness policy; compact
      // plans additionally require the explicit confirmation of their intent.
      const confirmed =
        document.kind === 'plan' &&
        (!document.compactOrigin ||
          (loaded.root.confirmation?.decision === 'approved' &&
            loaded.root.confirmation.intentHash === loaded.root.intentHash &&
            EffectString.trim(loaded.root.confirmation.response).length > 0));
      const reviewed =
        !document.review.required ||
        (loaded.root.review?.documentHash === loaded.root.documentHash &&
          loaded.root.review.outcome === 'accepted' &&
          loaded.root.review.blockingIssueCount === 0);
      const admitted =
        state.cycle?.state.plan.source.documentHash === loaded.root.documentHash && loaded.root.readiness === 'ready';
      const status = !confirmed
        ? 'awaiting-user-confirmation'
        : !reviewed
          ? 'awaiting-review'
          : loaded.root.readiness !== 'ready' || !validation.ready
            ? 'awaiting-readiness'
            : admitted
              ? 'admitted'
              : 'awaiting-admission';
      return {
        currentPlan: {
          ...rootSummary(loaded.root, artifact),
          status,
          next: {
            action: document.kind === 'plan' && document.compactOrigin ? 'compact-confirm' : 'workflow_task_author',
          },
          packetDetail: {
            action: 'workflow_task_view',
            detail: 'packet',
            runId: state.runId,
            intentHash: loaded.root.intentHash,
            documentHash: loaded.root.documentHash,
          },
          blockers: validation.issues,
          packet: acceptancePacket(document, validation, request.detail),
          actorIdentity: 'caller-asserted; not independently verified by this local command boundary',
        },
      };
    }
    if (['load', 'read', 'recover', 'export-plan', 'export-dev-cycle', 'closeout-input'].includes(request.command)) {
      if (!request.uri) return yield* fail('invalid-request', 'Provide the saved native authoring root URI.');
      const loaded = yield* load(request.uri);
      if (request.command === 'load' && request.detail !== 'document') return rootSummary(loaded.root, loaded.artifact);
      if (request.command === 'read') {
        if (request.artifactId === 'decisions' && request.decisionId) {
          const full = yield* loadDocument(loaded.root);
          if (full.kind !== 'plan')
            return yield* fail('artifact-not-found', 'Only a plan has orchestrator design decisions.');
          const decision = EffectOption.getOrUndefined(
            EffectArray.findFirst(full.decisions, item => item.id === request.decisionId),
          );
          if (!decision) return yield* fail('artifact-not-found', 'The requested stable decision ID does not exist.');
          const envelope = yield* Effect.try({
            try: () =>
              createNativeDocument({
                kind: 'decisions',
                title: 'Design decision ' + decision.id,
                sections: {
                  decision: decision.question + '\n\n' + decision.selected,
                  alternatives: decision.alternatives.length
                    ? EffectArray.join(
                        EffectArray.map(
                          decision.alternatives,
                          item => item.id + ': ' + item.design + '\n\nTradeoffs: ' + item.tradeoffs,
                        ),
                        '\n\n',
                      )
                    : 'No better alternative identified.',
                  rationale: decision.rationale,
                },
              }),
            catch: nativeWorkflowError,
          });
          if (request.detail !== 'section')
            return {
              decisionId: decision.id,
              documentHash: loaded.root.documentHash,
              outline: outlineNativeDocument(envelope),
            };
          const sectionId = request.sectionId;
          if (sectionId === undefined)
            return yield* fail('invalid-request', 'Select a stable decision section ID from the outline.');
          return yield* Effect.try({
            try: () => readNativeDocumentSection(envelope, sectionId, request),
            catch: nativeWorkflowError,
          });
        }
        const selected = EffectOption.getOrUndefined(
          EffectArray.findFirst(loaded.root.documents, item => item.id === (request.artifactId ?? loaded.root.kind)),
        );
        if (!selected) return yield* fail('artifact-not-found', 'Select one of the root’s existing document IDs.');
        const artifact = yield* reader.read(selected.reference);
        const document = yield* Effect.try({
          try: () => decodeAuthoringArtifact(artifact.body, Schema.Unknown),
          catch: nativeWorkflowError,
        });
        const envelope = yield* Effect.try({try: () => decodeNativeDocument(document), catch: nativeWorkflowError});
        if (request.detail !== 'section')
          return {reference: selected.reference, outline: outlineNativeDocument(envelope)};
        const sectionId = request.sectionId;
        if (sectionId === undefined)
          return yield* fail('invalid-request', 'Provide a stable section ID from the outline.');
        return yield* Effect.try({
          try: () => readNativeDocumentSection(envelope, sectionId, request),
          catch: nativeWorkflowError,
        });
      }
      const document = yield* loadDocument(loaded.root);
      if (request.command === 'load') return {...rootSummary(loaded.root, loaded.artifact), document};
      if (request.command === 'recover') {
        // Replaying save uses the original exact intent; loading never recovers implicitly.
        return {
          ...rootSummary(loaded.root, loaded.artifact),
          recovery: 'complete-root-verified',
          documentHash: nativeAuthoringDigest(document),
        };
      }
      if (loaded.root.readiness !== 'ready')
        return yield* fail('not-ready', 'Exports and closeout require a verified ready native root.');
      yield* admitLinkedSpec(document);
      if (request.command === 'export-dev-cycle') {
        const journal = yield* withWorkflowLock(
          config,
          state.bindingId,
          inspectWorkflowJournal(config, state.bindingId),
        );
        yield* verifySource(journal.state.binding.repo, document);
      }
      return yield* exportAuthoring(request, document, loaded.root, loaded.artifact, state);
    }
    if (request.command === 'from-spec') {
      const packet = yield* Schema.decodeUnknownEffect(
        Schema.Struct({
          format: Schema.Literal('threadnote-native-spec-export'),
          version: Schema.Literal(1),
          featureId: id,
          project: id,
          spec: Schema.Unknown,
          document: NativeAuthoringDocumentSchema,
          closeout: Schema.Unknown,
        }),
        {onExcessProperty: 'error'},
      )(request.packet).pipe(
        Effect.mapError(() => fail('invalid-request', 'Provide the complete verified native spec export packet.')),
      );
      if (
        packet.document.kind !== 'spec' ||
        typeof request.document !== 'object' ||
        request.document === null ||
        EffectArray.isArray(request.document)
      )
        return yield* fail('invalid-request', 'Provide a native plan draft and a verified spec export packet.');
      const draft = request.document;
      const plan = yield* Effect.try({
        try: () =>
          decodeNativeAuthoringDocument({...draft, requirements: packet.document.requirements, spec: packet.spec}),
        catch: nativeWorkflowError,
      });
      if (
        plan.kind !== 'plan' ||
        !plan.spec ||
        plan.id !== packet.featureId ||
        plan.project !== packet.project ||
        plan.id !== state.featureId ||
        plan.project !== state.project
      )
        return yield* fail(
          'binding-drift',
          'Spec, plan and current native binding must retain the same feature/project.',
        );
      const admitted = yield* admitLinkedSpec(plan);
      if (
        !admitted ||
        nativeAuthoringDigest(packet.document) !== nativeAuthoringDigest(admitted.document) ||
        stableJson(packet.spec) !== stableJson(plan.spec)
      )
        return yield* fail('invalid-readback', 'The planning packet changed approved requirements/scenarios.');
      const result = validateNativeAuthoring(plan);
      return {
        document: plan,
        validation: result,
        spec: plan.spec,
        closeout: {
          specRoot: plan.spec.root,
          required: 'Verify approved behavior/domain and implemented architecture before retiring owned drafts.',
        },
      };
    }
    if (request.command === 'diff') {
      const before = yield* Effect.try({
        try: () => decodeNativeAuthoringDocument(request.before),
        catch: nativeWorkflowError,
      });
      const after = yield* Effect.try({
        try: () => decodeNativeAuthoringDocument(request.after),
        catch: nativeWorkflowError,
      });
      const beforeFields: Record<string, unknown> = {...before};
      const afterFields: Record<string, unknown> = {...after};
      return {
        beforeHash: nativeAuthoringDigest(before),
        afterHash: nativeAuthoringDigest(after),
        intentChanged: nativeSpecIntentDigest(before) !== nativeSpecIntentDigest(after),
        changedFields: EffectArray.filter(
          // oxlint-disable-next-line effecttsgo/prefer-effect-record -- These discriminated schema values are heterogeneous records, so the typed Effect Record API does not model their keys.
          Object.keys(after),
          key => isNativeAuthoringDocumentKey(key) && stableJson(beforeFields[key]) !== stableJson(afterFields[key]),
        ),
      };
    }
    const document = yield* Effect.try({
      try: () => decodeNativeAuthoringDocument(request.document),
      catch: nativeWorkflowError,
    });
    if (document.id !== state.featureId || document.project !== state.project)
      return yield* fail('binding-drift', 'Authoring document identity must match its existing native binding.');
    if (request.command === 'save' && document.kind === 'plan' && document.spec)
      yield* loadRecallMemoryIdentities(config, {allowedUriScopes: [], memoryIds: []}).pipe(
        withRecallIdentityPreparation,
      );
    yield* admitLinkedSpec(document);
    const {planIntentPolicyVersion, validation} = yield* validateAuthoringRequest(state, request, document);
    if (request.command === 'acceptance-packet') return acceptancePacket(document, validation, request.detail);
    if (request.command === 'confirm') {
      if (
        (document.kind === 'plan' && request.presentedIntentHash !== validation.intentHash) ||
        !Effect2.pipe(request.userResponse, effectOptionalString =>
          effectOptionalString == null ? undefined : Effect2.pipe(effectOptionalString, EffectString.trim),
        ) ||
        !request.userDecision
      )
        return yield* fail(
          'confirmation-required',
          'Record an actual user response to the displayed spec or exact compact-intent packet.',
        );
      if (request.userDecision !== 'approve')
        return {confirmation: null, decision: request.userDecision, intentHash: validation.intentHash};
      return {
        confirmation: {
          intentHash: validation.intentHash,
          decision: 'approved' as const,
          response: request.userResponse,
        },
      };
    }
    if (request.command === 'challenge-packet') {
      if (document.kind !== 'plan')
        return yield* fail('invalid-request', 'Design challenge applies to a plan, separate from final review.');
      const skip = request.designRisk === 'routine';
      return {
        documentHash: validation.documentHash,
        action: skip ? 'skip' : 'challenge',
        reason: skip
          ? 'Orchestrator classified this as a routine settled implementation.'
          : 'Assess at most two materially better designs under the same requirements and scope.',
        ...(skip
          ? {}
          : {
              packet: {
                objective: compact(document.objective, 1000),
                requirements: EffectArray.map(document.requirements.slice(0, 6), item => ({
                  id: item.id,
                  behavior: compact(item.behavior, 150),
                })),
                initialDesign: compact(document.target.summary, 1800),
                contracts: EffectArray.map(document.target.contracts.slice(0, 6), item => compact(item, 200)),
                codeRefs: document.context.codeRefs,
                decisionRule:
                  'Return up to two high-level alternatives and tradeoffs, without a separate plan. The orchestrator records its decision and rationale.',
              },
            }),
      };
    }
    if (request.command === 'review-packet')
      return {
        documentHash: validation.documentHash,
        summary: {title: document.title, objective: document.objective, kind: document.kind},
        views: EffectArray.map(documentViews(document), item => ({
          id: item.id,
          outline: outlineNativeDocument(item.document),
        })),
        ...(request.detail === 'document' ? {document} : {}),
        validation,
        scope: 'native-authoring-review',
      };
    if (request.command === 'render')
      return {
        documentHash: validation.documentHash,
        documents: EffectArray.map(projectNativeAuthoringDocumentViews(document), item => ({
          id: item.id,
          outline: outlineNativeDocument(item.document),
          ...(request.detail === 'document' ? {markdown: renderNativeDocument(item.document)} : {}),
        })),
      };
    if (request.command === 'save' && document.kind === 'plan' && document.compactOrigin) {
      if (!options.allowCompactOriginCreation) {
        const priorRootOperation = EffectOption.getOrUndefined(
          EffectArray.findFirst(
            [...state.operations].reverse(),
            operation =>
              operation.status === 'verified' &&
              operation.intent.artifactKey === 'author-root-plan' &&
              operation.artifact !== undefined,
          ),
        );
        if (!priorRootOperation?.artifact)
          return yield* fail(
            'compact-origin-forbidden',
            'Only the native compact task action can create compact-origin provenance; generic authoring saves remain standard plans.',
          );
        const prior = yield* load(priorRootOperation.artifact.uri);
        const priorDocument = yield* loadDocument(prior.root);
        if (priorDocument.kind !== 'plan' || !priorDocument.compactOrigin)
          return yield* fail(
            'compact-origin-forbidden',
            'Only the native compact task action can create compact-origin provenance; generic authoring saves remain standard plans.',
          );
      }
    }
    const journal = yield* withWorkflowLock(config, state.bindingId, inspectWorkflowJournal(config, state.bindingId));
    yield* verifySource(journal.state.binding.repo, document);
    const preview = {
      ...base('preflight'),
      operationId: 'author-check-' + validation.documentHash,
      artifactKey: 'author-check-' + validation.documentHash,
      role: 'authoring-validation',
      nameHint: 'validation',
      expectedRevision: null,
      body: '# ' + document.title + '\n\n' + document.objective + '\n',
      storageKind: state.profile === 'desktop' ? 'durable' : 'handoff',
      codeRefs: document.context.codeRefs,
      evidenceRefs: document.context.evidenceRefs,
    };
    const admittedJobSource = yield* CurrentNativeJobSourceView;
    const foregroundCitationCollector: ForegroundAuthoringCitationCollector | undefined =
      request.command === 'save' && admittedJobSource === undefined ? {} : undefined;
    yield* foregroundCitationCollector
      ? call(preview).pipe(
          Effect.provideService(CurrentForegroundAuthoringCitationCollector, foregroundCitationCollector),
        )
      : call(preview);
    if (request.command === 'validate') return validation;
    if (request.command !== 'save')
      return yield* fail('invalid-request', 'This native authoring operation is unsupported.');
    const savingRequest = request.ready && !validation.ready ? {...request, ready: false} : request;
    const saved = yield* saveAuthoring(
      config,
      savingRequest,
      document,
      validation,
      planIntentPolicyVersion,
      call,
      journal.state.binding.repo,
      admitLinkedSpec,
    ).pipe(Effect.provideService(CurrentForegroundAuthoringCitations, foregroundCitationCollector?.witness));
    return {
      ...saved,
      requestedReadiness: request.ready ? 'ready' : 'draft',
      readinessBlockers: request.ready && !validation.ready ? validation.issues : [],
    };
  }).pipe(
    program => withWorkflowReadCache(program, {compactJournal: true}),
    program => withWorkflowRecallRefreshBatch(config, program),
    Effect.mapBoth({
      onSuccess: payload => ({
        protocolVersion: 1 as const,
        executorVersion: 1 as const,
        status: 'ok' as const,
        authoring: payload,
      }),
      onFailure: nativeWorkflowError,
    }),
  );

const boundedView = (document: NativeDocumentEnvelope): NativeDocumentEnvelope => ({
  ...document,
  sections: EffectArray.map(document.sections, section => {
    const bytes = utf8.encode(section.body);
    const limit = section.id === 'diagram' ? 10_000 : 2_000;
    if (bytes.byteLength <= limit) return section;
    let end = limit - 100;
    while ((bytes[end] & 0xc0) === 0x80) end--;
    return {
      ...section,
      body:
        new TextDecoder('utf-8', {fatal: true}).decode(bytes.slice(0, end)) +
        '\n\nComplete content is retained in the linked structured data.',
    };
  }),
});

const authoringContextBody = (references: readonly AuthoringReference[]) =>
  encodeAuthoringArtifact(
    'Planning context',
    'Read and pinned prior evidence, retained without widening its admission scope.',
    {format: 'threadnote-native-authoring-context', version: 1, references},
  );

const clearAuthoringSave = (config: RuntimeConfig, runId: string, intentDigest: string, onlyEmpty = false) =>
  withNativeWorkflowLock(
    config,
    runId,
    false,
    Effect.gen(function* () {
      const current = yield* readNativeWorkflowState(config, runId);
      const reservation = current?.state.authoringSave;
      if (
        !current ||
        !reservation ||
        reservation.intentDigest !== intentDigest ||
        (onlyEmpty && current.state.operations.length !== reservation.operationStart)
      )
        return;
      const journal = yield* withWorkflowLock(
        config,
        current.state.bindingId,
        inspectWorkflowJournal(config, current.state.bindingId),
      );
      const receiptIds = new Set(EffectArray.map(current.state.operations, operation => operation.intent.operationId));
      if (EffectArray.some(EffectRecord.keys(journal.state.operations), id => !receiptIds.has(id)))
        return yield* fail(
          'invalid-state',
          'The authoring save cannot finalize while native intent receipts are missing.',
        );
      const {authoringSave: _reservation, ...next} = current.state;
      yield* writeNativeWorkflowState(config, next, current.revision);
    }),
  );

const authoringSaveIntent = (
  state: NativeWorkflowState,
  request: Request,
  document: NativeAuthoringDocument,
  validation: ReturnType<typeof validateNativeAuthoring>,
) => {
  const previous = state.authoringSave
    ? state.authoringSave.rootUri
    : (EffectOption.getOrUndefined(
        EffectArray.findFirst(
          [...state.operations].reverse(),
          operation =>
            operation.status === 'verified' && operation.intent.artifactKey === 'author-root-' + document.kind,
        ),
      )?.artifact?.uri ?? null);
  const rootUri = request.uri ?? previous;
  const readiness: 'ready' | 'draft' = request.ready ? 'ready' : 'draft';
  const metadata = {
    ...(request.confirmation ? {confirmation: request.confirmation} : {}),
    ...(request.review ? {review: request.review} : {}),
  };
  const saveDigest = sha256HexSync(
    stableJson({
      documentHash: validation.documentHash,
      readiness,
      metadata,
      expectedRevision: request.expectedRevision ?? null,
      uri: rootUri,
    }),
  );
  return {rootUri, readiness, metadata, saveDigest};
};

// Only the original admitted save may finish an already-journaled non-root
// child. Ordinary validation/reads and pending roots retain their own guards.
const recoverAuthoringChild = <R>(
  config: RuntimeConfig,
  request: Request,
  document: NativeAuthoringDocument,
  validation: ReturnType<typeof validateNativeAuthoring>,
  call: NativeAuthoringCall<R>,
) =>
  withNativeAuthoringLock(
    config,
    request.runId,
    Effect.gen(function* () {
      const stored = yield* readNativeWorkflowState(config, request.runId);
      const state = stored?.state;
      const reservation = state?.authoringSave;
      if (!state || !reservation) return false;
      const {saveDigest} = authoringSaveIntent(state, request, document, validation);
      // A source-only compact change leaves the pending child to the save that discards this reservation.
      if (reservation.intentDigest !== saveDigest)
        return sourceOnlyCompactChange(state, document, request)
          ? false
          : yield* fail('pending-operation', authoringSaveIntentMismatch);
      const pending = EffectArray.filter(state.operations, operation => operation.status === 'prepared');
      if (pending.length !== 1) return false;
      const child = pending[0];
      if (
        !['authoring-child', 'authoring-context', 'authoring-history'].includes(child.intent.role) ||
        !state.operations.slice(reservation.operationStart, reservation.operationLimit).includes(child)
      )
        return false;
      const journal = yield* withWorkflowLock(config, state.bindingId, inspectWorkflowJournal(config, state.bindingId));
      if (!journal.needsRecovery) return false;
      const original = journal.state.operations[child.intent.operationId];
      if (!original) return false;
      if (original.intentDigest !== sha256HexSync(stableJson(workflowWriteRequest(child.intent))))
        return yield* fail('invalid-state', 'The admitted child differs from its original native intent.');
      yield* verifySource(journal.state.binding.repo, document);
      yield* call({
        protocolVersion: 1,
        executorVersion: 1,
        action: 'recover',
        runId: request.runId,
        generation: request.generation,
        operationId: child.intent.operationId,
      }).pipe(Effect.provideService(CurrentNativeAuthoringSave, saveDigest));
      return true;
    }),
  );

const saveAuthoring = <R>(
  config: RuntimeConfig,
  request: Request,
  document: NativeAuthoringDocument,
  validation: ReturnType<typeof validateNativeAuthoring>,
  planIntentPolicyVersion: NativePlanIntentPolicyVersion,
  call: NativeAuthoringCall<R>,
  repo: string,
  admitLinkedSpec: (document: NativeAuthoringDocument) => Effect.Effect<unknown, WorkflowAutomationError, R>,
) =>
  withNativeAuthoringLock(
    config,
    request.runId,
    Effect.gen(function* () {
      const loaded = yield* readNativeWorkflowState(config, request.runId);
      if (!loaded) return yield* fail('run-not-found', 'The original native run is missing.');
      if (loaded.state.closeoutSave)
        return yield* fail('pending-operation', 'Finish the admitted closeout before authoring.');
      const compactDraft = compactDraftSave(document, request);
      const reserved = loaded.state.authoringSave;
      // A source change discards an initial compact save whose plan is otherwise identical. Its pending child finishes
      // under that save; this save's admission then replaces the reservation, and every source check still runs.
      const discarded =
        reserved !== undefined &&
        reserved.intentDigest !== authoringSaveIntent(loaded.state, request, document, validation).saveDigest &&
        sourceOnlyCompactChange(loaded.state, document, request);
      const pendingChild = EffectArray.findFirst(loaded.state.operations, item => item.status === 'prepared');
      if (discarded && pendingChild._tag === 'Some')
        yield* call({
          protocolVersion: 1,
          executorVersion: 1,
          action: 'recover',
          runId: request.runId,
          generation: request.generation,
          operationId: pendingChild.value.intent.operationId,
        }).pipe(Effect.provideService(CurrentNativeAuthoringSave, reserved.intentDigest));
      const stored = discarded ? yield* readNativeWorkflowState(config, request.runId) : loaded;
      if (!stored || (discarded && stored.state.authoringSave?.intentDigest !== reserved.intentDigest))
        return yield* fail('pending-operation', 'The discarded compact save changed during its child recovery.');
      const {authoringSave: _discarded, ...unreserved} = stored.state;
      const state: NativeWorkflowState = discarded ? unreserved : stored.state;
      const {rootUri, readiness, metadata, saveDigest} = authoringSaveIntent(state, request, document, validation);
      if (state.authoringSave && state.authoringSave.intentDigest !== saveDigest)
        return yield* fail('pending-operation', authoringSaveIntentMismatch);
      const initialCompactResume = compactDraft && initialAuthoringSave(state);
      const retainedPrefix = initialCompactResume ? state.operations.slice(state.authoringSave?.operationStart) : [];
      if (
        EffectArray.some(
          retainedPrefix,
          (operation, index) => operation.status === 'prepared' && index !== retainedPrefix.length - 1,
        )
      )
        return yield* fail('pending-operation', 'The initial compact save has a nonsequential prepared prefix.');
      let prefixPosition = 0;
      const authoringCall: NativeAuthoringCall<R> = input =>
        Effect.gen(function* () {
          if (
            initialCompactResume &&
            typeof input === 'object' &&
            input !== null &&
            'action' in input &&
            input.action === 'write'
          ) {
            const child = yield* Effect.try({
              try: () => decodeNativeWorkflowRequest(input),
              catch: nativeWorkflowError,
            });
            if (child.action !== 'write')
              return yield* fail('pending-operation', 'Resume only the original authoring write sequence.');
            const {
              protocolVersion: _protocol,
              executorVersion: _executor,
              action: _action,
              runId,
              generation,
              ...fields
            } = child;
            const existing = retainedPrefix[prefixPosition];
            if (
              runId !== state.runId ||
              generation !== state.generation ||
              (existing &&
                nativeWorkflowIntentDigest(
                  {...fields, bindingId: state.bindingId, sourceRunId: state.runId},
                  sha256HexSync,
                ) !== existing.intentDigest)
            )
              return yield* fail('pending-operation', compactSavePrefixMismatch);
            prefixPosition++;
            if (existing?.status === 'verified') {
              const retained = existing.artifact;
              if (!retained)
                return yield* fail('invalid-readback', 'The verified compact prefix lacks its artifact receipt.');
              // Pure readback while matching the retained prefix: a later mismatch must not
              // trigger any recovery/manifest write for an earlier already verified child.
              const observed = yield* call({
                protocolVersion: 1,
                executorVersion: 1,
                action: 'read',
                runId,
                generation,
                uri: retained.uri,
                ...(child.evidenceRefs ? {evidenceRefs: child.evidenceRefs} : {}),
              });
              const artifact = yield* Effect.try({try: () => asArtifact(observed), catch: nativeWorkflowError});
              if (
                artifact.uri !== retained.uri ||
                artifact.memoryId !== retained.memoryId ||
                artifact.revision !== retained.revision ||
                artifact.storageKind !== retained.storageKind ||
                artifact.state !== 'active' ||
                artifact.body !== existing.intent.body
              )
                return yield* fail(
                  'invalid-readback',
                  'An original compact save receipt differs from current artifact readback.',
                );
              return observed;
            }
          }
          return yield* call(input).pipe(Effect.provideService(CurrentNativeAuthoringSave, saveDigest));
        });

      let artifacts = makeAuthoringArtifacts({
        call: authoringCall,
        runId: request.runId,
        generation: request.generation,
        storageKind: state.profile === 'desktop' ? 'durable' : 'handoff',
        codeRefs: document.context.codeRefs,
        evidenceRefs: document.context.evidenceRefs,
        ownedUris: ownedAuthoringUris(state),
      });
      const pending = EffectOption.getOrUndefined(
        EffectArray.findFirst(state.operations, operation => operation.status === 'prepared'),
      );
      const key = 'author-root-' + document.kind;
      if (!initialCompactResume && pending?.intent.artifactKey === key && pending.intent.role === 'authoring-root') {
        const intent = pending.intent;
        if (
          intent.artifactKey !== key ||
          intent.role !== 'authoring-root' ||
          intent.bindingId !== state.bindingId ||
          intent.sourceRunId !== state.runId ||
          intent.storageKind !== (state.profile === 'desktop' ? 'durable' : 'handoff') ||
          intent.nameHint !== document.kind ||
          intent.expectedRevision !== (request.expectedRevision ?? null) ||
          (intent.uri ?? null) !== rootUri ||
          stableJson(intent.codeRefs ?? []) !== stableJson(document.context.codeRefs) ||
          stableJson(intent.evidenceRefs ?? []) !== stableJson(document.context.evidenceRefs)
        )
          return yield* fail(
            'pending-operation',
            'A different native authoring operation is pending. Resume only its exact original save intent.',
          );
        yield* admitLinkedSpec(document);
        const root = yield* Effect.try({
          try: () => decodeAuthoringArtifact(intent.body, AuthoringRootSchema),
          catch: nativeWorkflowError,
        });
        const expectedBinding = {
          bindingId: state.bindingId,
          runId: state.runId,
          generation: state.generation,
          profile: state.profile,
          ...(state.team ? {team: state.team} : {}),
        };
        const text = canonicalAuthoringJson(document);
        if (
          root.kind !== document.kind ||
          root.featureId !== state.featureId ||
          stableJson(root.binding) !== stableJson(expectedBinding) ||
          root.documentHash !== validation.documentHash ||
          root.intentHash !== validation.intentHash ||
          root.dataHash !== sha256HexSync(text) ||
          root.readiness !== readiness ||
          root.baseRevision !== (request.expectedRevision ?? null) ||
          stableJson({confirmation: root.confirmation, review: root.review}) !== stableJson(metadata) ||
          Boolean(root.previous) !== (request.expectedRevision != null)
        )
          return yield* fail('pending-operation', 'The prepared root does not match the exact current save intent.');
        const expectedViews = EffectArray.map(documentViews(document), item => ({
          ...item,
          document: boundedView(item.document),
        }));
        if (
          root.documents.length !== expectedViews.length ||
          stableJson(EffectArray.map(root.documents, item => item.id)) !==
            stableJson(EffectArray.map(expectedViews, item => item.id))
        )
          return yield* fail('pending-operation', 'The prepared root has a different child document set.');
        const links = [
          root.data,
          ...EffectArray.map(root.documents, item => item.reference),
          ...(root.previous ? [root.previous] : []),
        ];
        const contextRelations =
          document.context.evidenceRefs.length > 8
            ? [
                artifactReference(
                  yield* artifacts.write({
                    body: yield* Effect.try({
                      try: () => authoringContextBody(document.context.evidenceRefs),
                      catch: nativeWorkflowError,
                    }),
                    nameHint: 'context',
                    role: 'authoring-context',
                  }),
                ),
              ]
            : document.context.evidenceRefs;
        if (
          stableJson(intent.relations ?? []) !==
          stableJson(authoringRelations(contextRelations, links, root.previous ? [root.previous] : []))
        )
          return yield* fail('pending-operation', 'The prepared root’s native child relations differ from its body.');
        const summary =
          document.objective +
          '\n\nReadiness: ' +
          readiness +
          '. Complete structured data and decision history are linked below.\n\n' +
          EffectArray.join(
            EffectArray.map(links, reference => '- [Artifact](' + reference.uri + ')'),
            '\n',
          );
        const expectedBody = yield* Effect.try({
          try: () => encodeAuthoringArtifact(document.title, summary, root),
          catch: nativeWorkflowError,
        });
        if (intent.body !== expectedBody)
          return yield* fail('pending-operation', 'The prepared root body differs from the current save request.');
        const recoveredData = yield* artifacts.readData(root.data);
        if (recoveredData !== text)
          return yield* fail(
            'pending-operation',
            'The prepared root’s complete structured data differs from this request.',
          );
        for (let index = 0; index < root.documents.length; index++) {
          const saved = yield* artifacts.read(root.documents[index].reference);
          const envelope = yield* Effect.try({
            try: () => decodeNativeDocument(decodeAuthoringArtifact(saved.body, Schema.Unknown)),
            catch: nativeWorkflowError,
          });
          if (stableJson(envelope) !== stableJson(expectedViews[index].document))
            return yield* fail('pending-operation', 'A prepared root child view differs from the current document.');
        }
        const recovered = yield* authoringCall({
          protocolVersion: 1,
          executorVersion: 1,
          action: 'recover',
          runId: request.runId,
          generation: request.generation,
          operationId: intent.operationId,
        }).pipe(Effect.flatMap(value => Effect.try({try: () => asArtifact(value), catch: nativeWorkflowError})));
        const recoveredState = yield* readNativeWorkflowState(config, request.runId);
        if (!recoveredState)
          return yield* fail('run-not-found', 'The original native run disappeared during recovery.');
        const receipt = EffectOption.getOrUndefined(
          EffectArray.findFirst(
            recoveredState.state.operations,
            item => item.intent.operationId === intent.operationId,
          ),
        );
        if (
          receipt?.status !== 'verified' ||
          !receipt.artifact ||
          stableJson(artifactReference(receipt.artifact)) !== stableJson(artifactReference(recovered))
        )
          return yield* fail('invalid-readback', 'The recovered root lacks an exact verified native receipt.');
        artifacts = makeAuthoringArtifacts({
          call: authoringCall,
          runId: request.runId,
          generation: request.generation,
          storageKind: state.profile === 'desktop' ? 'durable' : 'handoff',
          codeRefs: document.context.codeRefs,
          evidenceRefs: document.context.evidenceRefs,
          ownedUris: ownedAuthoringUris(recoveredState.state),
        });
        const verified = yield* artifacts.read(artifactReference(recovered));
        if (verified.body !== intent.body)
          return yield* fail('invalid-readback', 'The recovered native root body differs from its prepared intent.');
        const verifiedRoot = yield* Effect.try({
          try: () => decodeAuthoringArtifact(verified.body, AuthoringRootSchema),
          catch: nativeWorkflowError,
        });
        if (stableJson(verifiedRoot) !== stableJson(root) || (yield* artifacts.readData(verifiedRoot.data)) !== text)
          return yield* fail(
            'invalid-readback',
            'The recovered root or its complete data differs from the prepared intent.',
          );
        yield* clearAuthoringSave(config, request.runId, saveDigest);
        return {...rootSummary(verifiedRoot, verified), changed: false, recovered: true};
      }
      yield* admitLinkedSpec(document);
      const priorOperation = EffectOption.getOrUndefined(
        EffectArray.findFirst(
          [...(initialCompactResume ? [] : state.operations)].reverse(),
          operation =>
            operation.status === 'verified' && operation.intent.artifactKey === 'author-root-' + document.kind,
        ),
      );
      const prior = priorOperation?.artifact
        ? yield* artifacts.read(artifactReference(priorOperation.artifact))
        : undefined;
      const priorRoot = prior
        ? yield* Effect.try({
            try: () => decodeAuthoringArtifact(prior.body, AuthoringRootSchema),
            catch: nativeWorkflowError,
          })
        : undefined;
      if (priorRoot?.kind === 'plan' && document.kind === 'plan') {
        const priorDocumentText = yield* artifacts.readData(priorRoot.data);
        const priorDocument = yield* Effect.try({
          try: () => decodeNativeAuthoringDocument(JSON.parse(priorDocumentText)),
          catch: nativeWorkflowError,
        });
        if (priorDocument.kind === 'plan' && priorDocument.compactOrigin && !document.compactOrigin)
          return yield* fail(
            'compact-confirmation-required',
            'A compact-origin plan must retain its origin marker and exact-intent confirmation obligation through expansion.',
          );
      }
      if (
        prior &&
        priorRoot &&
        priorRoot.documentHash === validation.documentHash &&
        priorRoot.readiness === readiness &&
        stableJson({confirmation: priorRoot.confirmation, review: priorRoot.review}) === stableJson(metadata) &&
        (request.expectedRevision === priorRoot.baseRevision || request.expectedRevision === prior.revision)
      ) {
        yield* clearAuthoringSave(config, request.runId, saveDigest);
        return {...rootSummary(priorRoot, prior), changed: false};
      }
      if (
        (prior?.revision ?? null) !== (request.expectedRevision ?? null) ||
        (request.uri !== undefined && request.uri !== prior?.uri)
      )
        return yield* fail(
          'revision-conflict',
          'Load the current native root and save against its exact revision; the previous root is unchanged.',
        );
      const structural = validateNativeAuthoring(document);
      if (structural.issues.length)
        return yield* WorkflowAutomationError.make({
          code: 'invalid-document',
          message: `Resolve the document’s structural/coverage/source issues before saving; readiness-only questions remain draftable. Issues: ${nativeAuthoringIssueSummary(structural.issues)}`,
          detail: {issues: structural.issues},
        });
      const text = canonicalAuthoringJson(document);
      const views = EffectArray.map(documentViews(document), item => ({...item, document: boundedView(item.document)}));
      const encodedViews = yield* Effect.try({
        try: () =>
          EffectArray.map(views, item => ({
            ...item,
            body: encodeAuthoringDocument(item.document),
          })),
        catch: nativeWorkflowError,
      });
      const pages = splitAuthoringText(text).length;
      const plannedCount =
        pages +
        Math.ceil(pages / 8) +
        Math.ceil(pages / 64) +
        encodedViews.length +
        (prior ? 1 : 0) +
        1 +
        (document.context.evidenceRefs.length > 8 ? 1 : 0);
      const journal = yield* withWorkflowLock(config, state.bindingId, inspectWorkflowJournal(config, state.bindingId));
      const originalOperations = state.operations.slice(
        0,
        state.authoringSave?.operationStart ?? state.operations.length,
      );
      const originalUris = new Set(
        EffectArray.flatMap(originalOperations, operation =>
          operation.status === 'verified' && operation.artifact?.state === 'active' ? [operation.artifact.uri] : [],
        ),
      );
      const sharedRoots = yield* readWorkflowSharedRoots(config, journal.state.binding);
      yield* verifyWorkflowEvidence(config, journal.state.binding, document.context.evidenceRefs);
      let evidenceBytes = 0;
      const store = yield* ResourceStore;
      for (const reference of document.context.evidenceRefs) {
        if (originalUris.has(reference.uri)) continue;
        const content = yield* store.read(
          {account: config.account, home: config.agentContextHome, user: config.user},
          reference.uri,
        );
        yield* Effect.try({
          try: () => assertWorkflowEvidenceSnapshot(journal.state.binding, reference, reference.uri, content),
          catch: nativeWorkflowError,
        });
        evidenceBytes += utf8.encode(JSON.stringify(content)).byteLength;
      }
      const candidate = workflowArtifactUri(journal.state.binding, {
        artifactKey: 'author-' + Effect2.pipe('0', EffectString.repeat(64)),
        storageKind: state.profile === 'desktop' ? 'durable' : 'handoff',
        ...(state.naming ? {naming: {role: 'source', version: 1}} : {}),
      });
      // Naming limits each generated filename to200 ASCII bytes. Retain its
      // actual canonical user/project prefix instead of assuming a short URI.
      const generatedScopeBytes =
        utf8.encode(
          JSON.stringify(
            Effect2.pipe(
              candidate,
              EffectString.slice(
                0,
                Effect2.pipe(
                  candidate,
                  EffectString.lastIndexOf('/'),
                  Effect2.Option.getOrElse(() => -1),
                ) + 1,
              ),
            ) + Effect2.pipe('x', EffectString.repeat(200)),
          ),
        ).byteLength + 1;
      const scopes = [...sharedRoots, ...originalUris];
      const proposedBytes = nativeAuthoringSaveByteBudget({
        contentBytes:
          utf8.encode(text).byteLength +
          EffectArray.reduce(encodedViews, 0, (total, item) => total + utf8.encode(item.body).byteLength),
        evidenceBytes,
        plannedOperations: plannedCount,
        scopeBytes: utf8.encode(JSON.stringify(scopes)).byteLength,
        maximumScopeEntryBytes: Math.max(
          generatedScopeBytes,
          ...EffectArray.map(document.context.evidenceRefs, ref => utf8.encode(JSON.stringify(ref.uri)).byteLength + 1),
        ),
        requestMetadataBytes: utf8.encode(
          stableJson({
            binding: journal.state.binding,
            generation: request.generation,
            codeRefs: document.context.codeRefs,
            evidenceRefs: document.context.evidenceRefs,
          }),
        ).byteLength,
      });
      const operationLimit = yield* CurrentNativeOperationLimit;
      const reservation = yield* Effect.try({
        try: () =>
          admitNativeAuthoringSave(
            {
              intentDigest: saveDigest,
              rootUri,
              operationCount: state.operations.length,
              plannedOperations: plannedCount,
              journalBytes: workflowJournalLogicalBytes(journal.state, true),
              stateBytes: utf8.encode(stableJson(state)).byteLength,
              plannedBytes: proposedBytes,
              prefixDigest: nativeAuthoringPrefixDigest(
                state.operations.slice(0, state.authoringSave?.operationStart ?? state.operations.length),
              ),
              operationLimit: operationLimit,
            },
            state.authoringSave,
          ),
        catch: nativeWorkflowError,
      });
      if (!state.authoringSave)
        yield* withNativeWorkflowLock(
          config,
          request.runId,
          false,
          Effect.gen(function* () {
            const current = yield* readNativeWorkflowState(config, request.runId);
            if (!current || current.revision !== stored.revision || current.state.closeoutSave)
              return yield* fail(
                'state-conflict',
                'This native run changed before authoring admission. Retry from its current receipt.',
              );
            const authoringSave = {...reservation, ...compactPlanField(document, request)};
            yield* writeNativeWorkflowState(config, {...current.state, authoringSave}, current.revision);
          }),
        );
      yield* verifySource(repo, document);
      if (document.context.evidenceRefs.length > 8) {
        const body = yield* Effect.try({
          try: () => authoringContextBody(document.context.evidenceRefs),
          catch: nativeWorkflowError,
        });
        const contextArtifact = yield* artifacts.write({body, nameHint: 'context', role: 'authoring-context'});
        artifacts = makeAuthoringArtifacts({
          call: authoringCall,
          runId: request.runId,
          generation: request.generation,
          storageKind: state.profile === 'desktop' ? 'durable' : 'handoff',
          codeRefs: document.context.codeRefs,
          evidenceRefs: document.context.evidenceRefs,
          contextRelations: [artifactReference(contextArtifact)],
          ownedUris: ownedAuthoringUris(state),
        });
      }
      const data = yield* artifacts.writeData(text);
      const documents: {id: string; reference: AuthoringReference}[] = [];
      for (const view of encodedViews) {
        const artifact = yield* artifacts.write({
          body: view.body,
          nameHint:
            view.id === 'current'
              ? 'arch-current'
              : view.id === 'target'
                ? 'arch-target'
                : view.id === document.kind
                  ? document.kind + '-overview'
                  : view.id,
        });
        documents.push({id: view.id, reference: artifactReference(artifact)});
      }
      const previous = prior
        ? artifactReference(
            yield* artifacts.write({
              body: prior.body,
              nameHint: 'history',
              role: 'authoring-history',
              ...authoringHistoryRelations(
                priorRoot
                  ? [
                      priorRoot.data,
                      ...EffectArray.map(priorRoot.documents, item => item.reference),
                      ...(priorRoot.previous ? [priorRoot.previous] : []),
                    ]
                  : [],
                [data, ...EffectArray.map(documents, item => item.reference)],
              ),
            }),
          )
        : undefined;
      const root: AuthoringRoot = {
        format: 'threadnote-native-authoring-root',
        version: 1,
        kind: document.kind,
        featureId: document.id,
        binding: {
          bindingId: state.bindingId,
          runId: state.runId,
          generation: state.generation,
          profile: state.profile,
          ...(state.team ? {team: state.team} : {}),
        },
        documentHash: validation.documentHash,
        intentHash: validation.intentHash,
        ...(document.kind === 'plan' && planIntentPolicyVersion !== 1 ? {planIntentPolicyVersion} : {}),
        baseRevision: prior?.revision ?? null,
        readiness,
        data,
        dataHash: sha256HexSync(text),
        documents,
        ...(previous ? {previous} : {}),
        ...metadata,
      };
      const links = [data, ...EffectArray.map(documents, item => item.reference), ...(previous ? [previous] : [])];
      const summary =
        document.objective +
        '\n\nReadiness: ' +
        readiness +
        '. Complete structured data and decision history are linked below.\n\n' +
        EffectArray.join(
          EffectArray.map(links, reference => '- [Artifact](' + reference.uri + ')'),
          '\n',
        );
      const body = yield* Effect.try({
        try: () => encodeAuthoringArtifact(document.title, summary, root),
        catch: nativeWorkflowError,
      });
      // A changed source cannot publish a root referring to stale child acceptance.
      yield* verifySource(repo, document, readiness === 'ready');
      const rootWrite = artifacts.write({
        body,
        nameHint: document.kind,
        role: 'authoring-root',
        artifactKey: 'author-root-' + document.kind,
        expectedRevision: prior?.revision ?? null,
        ...(prior ? {uri: prior.uri} : {}),
        relations: links,
        // The history child holds the replaced root body; the root is its current version.
        ...(previous ? {supersedes: [previous]} : {}),
      });
      const artifact = yield* rootWrite.pipe(
        Effect.provideService(CurrentNativeJobReadyPromotion, readiness === 'ready'),
        Effect.provideService(CurrentForegroundAuthoringCitations, undefined),
      );
      const admitted = yield* CurrentNativeJobSourceView;
      if (admitted && readiness === 'ready') yield* assertNativeJobLiveSource(admitted);
      if (initialCompactResume && prefixPosition < retainedPrefix.length)
        return yield* fail(
          'pending-operation',
          'The compact reservation contains operations outside its original save.',
        );
      yield* clearAuthoringSave(config, request.runId, saveDigest);
      return {...rootSummary(root, artifact), changed: true};
    }).pipe(
      Effect.onError(() =>
        Effect.gen(function* () {
          const current = yield* readNativeWorkflowState(config, request.runId);
          const reservation = current?.state.authoringSave;
          // A save that replaced a discarded one keeps its reservation, so a retry still finds the admitted intent.
          if (
            !reservation ||
            current?.state.operations.length !== reservation.operationStart ||
            (reservation.operationStart > 0 && initialAuthoringSave(current.state))
          )
            return;
          const digest = sha256HexSync(
            stableJson({
              documentHash: validation.documentHash,
              readiness: request.ready ? 'ready' : 'draft',
              metadata: {
                ...(request.confirmation ? {confirmation: request.confirmation} : {}),
                ...(request.review ? {review: request.review} : {}),
              },
              expectedRevision: request.expectedRevision ?? null,
              uri: request.uri ?? reservation.rootUri,
            }),
          );
          if (digest === reservation.intentDigest) yield* clearAuthoringSave(config, request.runId, digest, true);
        }).pipe(Effect.ignore),
      ),
    ),
  );

const exportAuthoring = Effect.fn('workflowAutomation.authoring.export')(function* (
  request: Request,
  document: NativeAuthoringDocument,
  root: AuthoringRoot,
  artifact: WorkflowArtifact,
  state: NativeWorkflowState,
) {
  const validation = validateNativeAuthoring(document, {
    ready: true,
    planIntentPolicyVersion: root.planIntentPolicyVersion ?? 1,
    confirmation: root.confirmation,
    review: root.review,
  });
  if (!validation.ready)
    return yield* fail('not-ready', 'Stored readiness evidence is incomplete or stale for the exact document.');
  const binding = {
    bindingId: state.bindingId,
    runId: state.runId,
    generation: state.generation,
    profile: state.profile,
    ...(state.team ? {team: state.team} : {}),
  };
  if (request.command === 'export-plan') {
    if (document.kind !== 'spec')
      return yield* fail('invalid-request', 'Only a verified native spec exports planning intent.');
    return {
      format: 'threadnote-native-spec-export',
      version: 1,
      featureId: document.id,
      project: document.project,
      spec: {
        root: artifactReference(artifact),
        binding,
        documentHash: root.documentHash,
        intentHash: root.intentHash,
        requirements: document.requirements,
        scenarios: document.scenarios,
      },
      document,
      closeout: {
        specRoot: artifactReference(artifact),
        required: 'Verify behavior/domain and bind implemented architecture before retiring owned drafts.',
      },
    };
  }
  if (document.kind !== 'plan') return yield* fail('invalid-request', 'This export requires a verified native plan.');
  if (request.command === 'closeout-input')
    return {
      format: 'threadnote-native-closeout-input',
      version: 1,
      featureId: document.id,
      project: document.project,
      root: artifactReference(artifact),
      binding,
      documentHash: root.documentHash,
      spec: document.spec,
      requirements: document.requirements,
      phases: document.phases,
      decisions: EffectOption.getOrUndefined(EffectArray.findFirst(root.documents, item => item.id === 'decisions'))
        ?.reference,
      current: EffectOption.getOrUndefined(EffectArray.findFirst(root.documents, item => item.id === 'current'))
        ?.reference,
      target: EffectOption.getOrUndefined(EffectArray.findFirst(root.documents, item => item.id === 'target'))
        ?.reference,
      history: root.previous,
      required:
        'Bind verified current code refs and phase acceptance to implemented architecture before retiring owned drafts.',
    };
  if (!request.delivery || !request.bindings)
    return yield* fail(
      'invalid-request',
      'Provide the already-authorized delivery mode and an exact branch/base binding for every phase.',
    );
  if (
    EffectArray.join(EffectRecord.keys(request.bindings).sort(), '\n') !==
    EffectArray.join(EffectArray.map(document.phases, phase => phase.id).sort(), '\n')
  )
    return yield* fail('invalid-request', 'Branch bindings must cover exactly the approved phase IDs.');
  const derivedOwnership = nativeWorkflowPolicyOf(state) === 'standard';
  const phases = [];
  for (const phase of document.phases) {
    const branch = request.bindings[phase.id];
    if (
      !Effect2.pipe(branch.branch, EffectString.trim) ||
      !Effect2.pipe(branch.baseBranch, EffectString.trim) ||
      branch.branch.length > 256 ||
      branch.baseBranch.length > 256 ||
      hasControl(branch.branch + branch.baseBranch)
    )
      return yield* fail('invalid-request', 'Phase branches must be explicit bounded Git references.');
    phases.push({
      id: phase.id,
      definitionHash: nativePlanPhaseDefinitionHash(phase),
      ...(derivedOwnership
        ? {
            intentDefinitionHash: sha256HexSync(
              'threadnote.native-cycle.phase-intent-definition.v1\n' +
                stableJson({...phase, affectedPaths: undefined, newPaths: undefined}),
            ),
          }
        : {}),
      title: phase.title,
      dependsOn: phase.dependsOn,
      allowedPaths: [...phase.affectedPaths, ...phase.newPaths],
      acceptanceCriteria: EffectArray.map(phase.acceptance, item => item.criterion),
      safeToMergeReason: phase.safeBoundary,
      branch: branch.branch,
      baseBranch: branch.baseBranch,
      status: 'pending',
      acceptanceRefs: EffectArray.map(phase.acceptance, item => ({
        id: item.id,
        criterion: item.criterion,
        requirements: item.requirementIds,
        specScenarios: item.scenarioIds ?? [],
      })),
    });
  }
  return {
    format: 'threadnote-native-cycle-plan',
    version: 1,
    featureId: document.id,
    project: document.project,
    objective: document.objective,
    delivery: request.delivery,
    source: {root: artifactReference(artifact), binding, documentHash: root.documentHash},
    spec: document.spec,
    phases,
    decisions: EffectOption.getOrUndefined(EffectArray.findFirst(root.documents, item => item.id === 'decisions'))
      ?.reference,
    completion: {
      root: artifactReference(artifact),
      specRoot: document.spec?.root,
      required:
        'Bind verified current code refs and acceptance to implemented architecture before retiring owned drafts.',
    },
  };
});
