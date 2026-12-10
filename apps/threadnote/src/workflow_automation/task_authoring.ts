import {
  nativeWorkflowPolicies,
  nativeWorkflowPolicyOf,
  nativeNext,
  resolveNativeWorkflowPolicy,
  withNativeNext,
} from '@threadnote/workflow-automations/gates';
import {
  Array as A,
  Cause,
  Effect,
  FileSystem,
  Option as O,
  Path,
  Predicate,
  Schema,
  Struct,
  String as S,
  Record,
} from 'effect';
import {SystemInfo} from '@threadnote/platform/system';
import type {RuntimeConfig} from '@threadnote/workspace/config';
import {ResourceStore} from '@threadnote/store/resource-store';
import {parseMemoryDocument} from '@threadnote/memory/document';
import {WorkflowAutomationError} from '@threadnote/workflow-automations/contracts';
import {
  NativeAuthoringSpecDocumentSchema,
  NativeAuthoringMetadataKeys,
  NativePlanBusinessContentSchema as planContent,
  decodeNativeAuthoringDocument,
  canonicalAuthoringJson,
  nativeAuthoringSchemaDiagnostic,
  nativeAuthoringDigest,
  validateNativeAuthoring,
  type NativeAuthoringDocument,
  nativePlanIntentPolicyFor,
  nativePlanIntentPolicyForSave,
  nativeSpecIntentDigest,
  NativeDerivedOwnershipPlanIntentPolicyVersion,
  NativePlanIntentPolicyVersion,
  nativeAuthoringSchemaDetail,
} from '@threadnote/workflow-automations/authoring';
import {readNativeWorkflowState} from './store.js';
import {runWorkflowAutomation} from './index.js';
import {inspectNativeSourcePaths, nativeAuthoringSourceOrigins, nativeSourceDrift} from './authoring.js';
import {readNativeTaskInstalledTarget} from './task_admission.js';
import {encodeNativeAuthoringTaskRef} from './task.js';
export {encodeNativeAuthoringTaskRef} from './task.js';
import {AuthoringRootSchema, decodeAuthoringArtifact} from './authoring_artifacts.js';
import {validateWorkflowGraphProject} from '../workflow_memory/graph_scope.js';
import {requireWorkflowGraphScope} from './graph.js';
import {workflowTitleSlug} from '@threadnote/workflow-automations/naming';
import {gitValue, resolveRepoName} from '../utils.js';
import {sha256HexSync} from '../workflow_memory/native_digest.js';
import {workflowEvidenceUriInScope} from '../workflow_memory/evidence.js';
import {stableJson} from '../workflow_memory/protocol.js';
import {nativeWorkflowError} from './memory.js';
import {
  isUnshareableAuthoringBody,
  portableEvidenceBody,
  portableEvidenceRefs,
  publishPortablePlanPayload,
  unshareableAuthoringMessage,
  type PortablePlanPayload,
} from './portable_plan.js';

const fail = (code: string, message: string) => WorkflowAutomationError.make({code, message});
const text = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(4096));
const kind = Schema.Literals(['spec', 'plan']);
const metadata = NativeAuthoringMetadataKeys;
const specContent = Schema.Struct(Struct.omit(NativeAuthoringSpecDocumentSchema.fields, [...metadata, 'kind']));
const evidenceRefsSchema = NativeAuthoringSpecDocumentSchema.fields.context.fields.evidenceRefs;
const maximumEvidenceRefs = 16;
const digest = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/u));
const id = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u));
const refSchema = Schema.Struct({
  version: Schema.Literal(1),
  kind,
  runId: id,
  generationHash: digest,
  operationId: id,
  documentHash: digest,
  stateRevision: digest,
});
const jobRefSchema = Schema.Struct({
  version: Schema.Literal(1),
  kind,
  runId: id,
  generationHash: digest,
  jobId: id,
  documentHash: digest,
});
export const decodeNativeAuthoringTaskRef = (ref: string) =>
  Effect.try({
    try: () => {
      if (!S.startsWith('authorref-v1.')(ref))
        throw fail('stale-authoring-ref', 'Read the current authoring continuation.');
      return JSON.parse(atob(S.replaceAll('_', '/')(S.replaceAll('-', '+')(S.slice(13)(ref))))) as unknown;
    },
    catch: () => fail('stale-authoring-ref', 'Read the current authoring continuation.'),
  }).pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(refSchema, {onExcessProperty: 'error'})),
    Effect.mapError(() => fail('stale-authoring-ref', 'Read the current authoring continuation.')),
  );
const encodeNativeAuthoringJobRef = (ref: typeof jobRefSchema.Type) =>
  'authorjob-v1.' + S.replaceAll('/', '_')(S.replaceAll('+', '-')(S.replace(/=+$/u, '')(btoa(stableJson(ref)))));
const decodeNativeAuthoringJobRef = (ref: string) =>
  Effect.try({
    try: () => {
      if (!S.startsWith('authorjob-v1.')(ref))
        throw fail('job-not-found', 'Read the current authoring job continuation.');
      return JSON.parse(atob(S.replaceAll('_', '/')(S.replaceAll('-', '+')(S.slice(13)(ref))))) as unknown;
    },
    catch: () => fail('job-not-found', 'Read the current authoring job continuation.'),
  }).pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(jobRefSchema, {onExcessProperty: 'error'})),
    Effect.mapError(() => fail('job-not-found', 'Read the current authoring job continuation.')),
  );
const scope = {callerCwd: text};
const inputMembers = [
  Schema.Struct({
    ...scope,
    command: Schema.Literal('start'),
    featureName: text,
    kind,
    contentFile: text,
    saveMode: Schema.optionalKey(Schema.Literal('background')),
    installationTarget: Schema.optionalKey(text),
    graphProject: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(256))),
    specRef: Schema.optionalKey(text),
    workflowProfile: Schema.optionalKey(Schema.Literals(nativeWorkflowPolicies)),
  }),
  Schema.Struct({
    ...scope,
    command: Schema.Literal('read'),
    authoringRef: text,
    detail: Schema.optionalKey(Schema.Literals(['summary', 'document'])),
  }),
  Schema.Struct({
    ...scope,
    command: Schema.Literal('share'),
    authoringRef: text,
    team: text,
  }),
  Schema.Struct({
    ...scope,
    command: Schema.Literal('save'),
    authoringRef: text,
    contentFile: text,
    saveMode: Schema.optionalKey(Schema.Literal('background')),
  }),
  Schema.Struct({
    ...scope,
    command: Schema.Literal('job'),
    jobRef: text,
    operation: Schema.Literals(['status', 'result', 'cancel', 'resume']),
    installationTarget: Schema.optionalKey(text),
  }),
  Schema.Struct({
    ...scope,
    command: Schema.Literal('decide'),
    authoringRef: text,
    userDecision: Schema.Literals(['approve', 'reject', 'defer']),
    userResponse: text,
    review: Schema.optionalKey(
      Schema.Struct({
        outcome: Schema.Literals(['accepted', 'changes-requested']),
        blockingIssueCount: Schema.Finite.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(0)),
      }),
    ),
  }),
  Schema.Struct({
    ...scope,
    command: Schema.Literal('admit'),
    authoringRef: text,
    delivery: Schema.optionalKey(Schema.Literals(['local', 'commit', 'pr'])),
    bindings: Schema.Record(id, Schema.Struct({branch: text, baseBranch: text})),
  }),
] as const;
const inputSchema = Schema.Union(inputMembers);
export type NativeTaskAuthoringInput = typeof inputSchema.Type;
const genericRequestRefusal =
  'Provide a typed task-authoring action and business content file; omit protocol, source and binding metadata.';
/** Names the requested command and its first failing field, decoded against that command's own shape. */
const requestRefusal = (input: unknown) => {
  const command = Predicate.isObject(input) ? input.command : undefined;
  const member = A.findFirst(inputMembers, item => item.fields.command.literal === command);
  if (O.isNone(member) || typeof command !== 'string') return fail('invalid-request', genericRequestRefusal);
  const decoded = Schema.decodeUnknownExit(member.value, {onExcessProperty: 'error'})(input);
  const error = decoded._tag === 'Failure' ? O.getOrUndefined(Cause.findErrorOption(decoded.cause)) : undefined;
  const diagnostic = error === undefined ? undefined : nativeAuthoringSchemaDiagnostic(error);
  return diagnostic === undefined
    ? fail('invalid-request', genericRequestRefusal)
    : fail('invalid-request', `Invalid ${command} request: ${diagnostic}`);
};
const object = (value: unknown): Record<string, unknown> => {
  if (!Predicate.isObject(value)) throw fail('invalid-readback', 'The native authoring response is malformed.');
  return value;
};
const unwrap = (value: unknown) => object(object(value).authoring);
const withoutPhasePaths = (content: object) =>
  'phases' in content && A.isArray(content.phases)
    ? {
        ...content,
        phases: A.map(content.phases, (phase: unknown) =>
          Predicate.isObject(phase) ? Struct.omit(phase, ['affectedPaths', 'newPaths']) : phase,
        ),
      }
    : content;
const contentOf = (document: NativeAuthoringDocument) =>
  document.kind === 'spec'
    ? Struct.omit(document, [...metadata, 'kind'])
    : Struct.omit(document, [...metadata, 'kind', 'spec', 'compactOrigin']);
const evidenceRefsShape = 'an array of threadnote:// URIs or {uri,memoryId,revision} references';
const evidenceRefsIssue = (value: unknown) => {
  if (!Predicate.isObject(value) || !Predicate.isObject(value.context)) return undefined;
  const refs = value.context.evidenceRefs;
  if (refs === undefined || !A.isArray(refs)) return `context.evidenceRefs must be ${evidenceRefsShape}.`;
  if (refs.length > maximumEvidenceRefs)
    return `context.evidenceRefs must contain at most ${maximumEvidenceRefs} references.`;
  for (const [index, reference] of refs.entries()) {
    try {
      Schema.decodeUnknownSync(evidenceRefsSchema, {onExcessProperty: 'error'})([reference]);
    } catch {
      return `context.evidenceRefs[${index}] must be a threadnote:// URI or a {uri,memoryId,revision} reference.`;
    }
  }
  return undefined;
};
const evidenceUriInScope = (scope: {readonly user: string; readonly project: string}, uri: string) => {
  try {
    return workflowEvidenceUriInScope(scope, uri);
  } catch {
    return false;
  }
};
/** Pins each plain threadnote:// evidence URI to the memory identity and revision it has now. */
const pinEvidenceRefUris = (config: RuntimeConfig, project: string, raw: unknown) =>
  Effect.gen(function* () {
    if (!Predicate.isObject(raw) || !Predicate.isObject(raw.context)) return raw;
    const refs = raw.context.evidenceRefs;
    if (!A.isArray(refs) || refs.length > maximumEvidenceRefs || !A.some(refs, Predicate.isString)) return raw;
    const store = yield* ResourceStore;
    const location = {account: config.account, home: config.agentContextHome, user: config.user};
    const evidenceRefs = yield* Effect.forEach(refs, (reference: unknown, index) => {
      if (!Predicate.isString(reference) || !S.startsWith('threadnote://')(reference)) return Effect.succeed(reference);
      const unresolved = fail(
        'invalid-content',
        `context.evidenceRefs[${index}] must name a readable Threadnote memory with a native identity.`,
      );
      // Read only the memories that workflow evidence admits, so a refusal reveals nothing about other URIs.
      if (!evidenceUriInScope({user: config.user, project}, reference))
        return Effect.fail(
          fail(
            'out-of-scope',
            `context.evidenceRefs[${index}] must be an exact private memory of this user and project.`,
          ),
        );
      return store.read(location, reference).pipe(
        Effect.mapError(() => unresolved),
        Effect.flatMap(content => {
          const memoryId = parseMemoryDocument(reference, content)?.metadata.memoryId;
          return memoryId === undefined
            ? Effect.fail(unresolved)
            : Effect.succeed({uri: reference, memoryId, revision: sha256HexSync(content)});
        }),
      );
    });
    return {...raw, context: {...raw.context, evidenceRefs}};
  });
/** Refuses at save time evidence that would only fail the share after approval. */
const rejectAuthoringEvidence = (config: RuntimeConfig, project: string, document: NativeAuthoringDocument) =>
  Effect.gen(function* () {
    const store = yield* ResourceStore;
    const location = {account: config.account, home: config.agentContextHome, user: config.user};
    for (const reference of portableEvidenceRefs(document.context.evidenceRefs, document)) {
      if (!evidenceUriInScope({user: config.user, project}, reference.uri)) continue;
      const content = yield* store.read(location, reference.uri).pipe(Effect.option);
      if (O.isNone(content)) continue;
      const body = parseMemoryDocument(reference.uri, content.value)?.body;
      if (body !== undefined && isUnshareableAuthoringBody(body))
        return yield* fail('invalid-content', unshareableAuthoringMessage(`context.evidenceRefs ${reference.uri}`));
    }
  });
/** Decodes caller business JSON; metadata, source evidence and export fields stay runtime-owned. */
const decodeBusinessContent = (config: RuntimeConfig, project: string, documentKind: 'spec' | 'plan', input: unknown) =>
  Effect.gen(function* () {
    const raw = yield* pinEvidenceRefUris(config, project, input);
    const evidenceIssue = evidenceRefsIssue(raw);
    if (evidenceIssue) return yield* fail('invalid-content', evidenceIssue);
    return yield* Schema.decodeUnknownEffect(documentKind === 'spec' ? specContent : planContent, {
      onExcessProperty: 'error',
      reportInput: true,
    })(raw).pipe(
      Effect.mapError(error => {
        const detail = nativeAuthoringSchemaDetail(error);
        return WorkflowAutomationError.make({
          code: 'invalid-content',
          message:
            nativeAuthoringSchemaDiagnostic(error) ??
            'Business content must match spec/plan fields; omit format, id, project, source, spec export and compact-origin metadata.',
          ...(detail === undefined ? {} : {detail}),
        });
      }),
    );
  });
type BusinessContent = Effect.Success<ReturnType<typeof decodeBusinessContent>>;
const normalizeBusinessContent = (content: BusinessContent, requirements: unknown) =>
  'phases' in content
    ? {
        ...content,
        current: {...content.current, diagram: content.current.diagram ?? ''},
        target: {...content.target, diagram: content.target.diagram ?? ''},
        requirements,
      }
    : content;
/** The checkout paths whose current hashes become the document source, each with its first content origin. */
const businessSourceOrigins = (content: BusinessContent) => {
  const entries = [
    ...A.map(content.context.codeRefs, (sourcePath, index) => [sourcePath, `context.codeRefs[${index}]`] as const),
    ...('phases' in content
      ? A.flatMap(content.phases, (phase, phaseIndex) =>
          A.map(
            phase.affectedPaths,
            (sourcePath, pathIndex) => [sourcePath, `phases[${phaseIndex}].affectedPaths[${pathIndex}]`] as const,
          ),
        )
      : []),
  ];
  const origins = new Map<string, string>();
  for (const [sourcePath, origin] of entries) if (!origins.has(sourcePath)) origins.set(sourcePath, origin);
  return {paths: [...origins.keys()], origins: [...origins.values()]};
};
/**
 * Builds a complete native plan from the same business JSON that authoring save accepts. Identity comes from the run
 * and source hashes from the checkout; the caller supplies neither.
 */
export const nativePlanDocumentFromBusiness = (
  config: RuntimeConfig,
  input: unknown,
  base: {
    readonly checkout: string;
    readonly featureId: string;
    readonly project: string;
    readonly previous: Extract<NativeAuthoringDocument, {readonly kind: 'plan'}>;
  },
) =>
  Effect.gen(function* () {
    const content = yield* decodeBusinessContent(config, base.project, 'plan', input);
    const {paths, origins} = businessSourceOrigins(content);
    const source = yield* inspectNativeSourcePaths(base.checkout, paths, origins);
    return decodeNativeAuthoringDocument({
      ...normalizeBusinessContent(content, content.requirements ?? base.previous.requirements),
      format: 'threadnote-native-authoring',
      schemaVersion: 1,
      kind: 'plan',
      id: base.featureId,
      project: base.project,
      source,
      ...(base.previous.spec ? {spec: base.previous.spec} : {}),
    });
  });

/** Business authoring over native receipts. Continuations are projections, not permissions or stored tickets. */
export const runNativeTaskAuthoring = (config: RuntimeConfig, input: unknown) =>
  Effect.gen(function* () {
    if (Predicate.isObject(input) && input.command !== 'read' && Record.has(input, 'detail'))
      return yield* fail('invalid-request', 'The detail option applies only to read; retry with command read.');
    const request = yield* Schema.decodeUnknownEffect(inputSchema, {onExcessProperty: 'error'})(input).pipe(
      Effect.mapError(() => requestRefusal(input)),
    );
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    if (!path.isAbsolute(request.callerCwd))
      return yield* fail('wrong-checkout', 'callerCwd must be an absolute checkout.');
    const cwd = yield* fs.realPath(request.callerCwd);
    const reported = yield* gitValue(['rev-parse', '--show-toplevel'], cwd);
    if (!reported) return yield* fail('wrong-checkout', 'Use the original Git checkout.');
    const checkout = yield* fs.realPath(reported);
    const graphProject =
      request.command === 'start' && request.graphProject !== undefined
        ? yield* validateWorkflowGraphProject(config, checkout, request.graphProject)
        : undefined;
    const system = yield* SystemInfo;
    const inCheckout = <B, E, R>(program: Effect.Effect<B, E, R>) =>
      program.pipe(Effect.provideService(SystemInfo, {...system, currentDirectory: () => checkout}));
    const supplied =
      request.command === 'start' && request.specRef
        ? yield* decodeNativeAuthoringTaskRef(request.specRef)
        : 'authoringRef' in request
          ? yield* decodeNativeAuthoringTaskRef(request.authoringRef)
          : undefined;
    const suppliedJob = request.command === 'job' ? yield* decodeNativeAuthoringJobRef(request.jobRef) : undefined;
    const repositoryName = (yield* resolveRepoName(checkout)) ?? path.basename(checkout);
    const project = yield* Effect.try({
      try: () => workflowTitleSlug(repositoryName),
      catch: nativeWorkflowError,
    });
    const featureId =
      request.command === 'start'
        ? yield* Effect.try({try: () => workflowTitleSlug(request.featureName), catch: nativeWorkflowError})
        : undefined;
    const runId =
      suppliedJob?.runId ?? supplied?.runId ?? 'task-' + S.slice(0, 48)(sha256HexSync(project + '\n' + featureId));
    let stored = yield* readNativeWorkflowState(config, runId);
    if (
      request.command === 'start' &&
      stored &&
      graphProject !== undefined &&
      graphProject !== stored.state.graphProject
    )
      return yield* fail(
        'graph-scope-conflict',
        'This run already has an immutable graph scope. Start a new task with a new feature name and graphProject or --graph-project, or make the manifest unambiguous.',
      );
    if (stored && (stored.state.project !== project || (featureId && stored.state.featureId !== featureId)))
      return yield* fail('binding-drift', 'The authoring task belongs to another feature or checkout namespace.');
    if (!stored && request.command !== 'start')
      return yield* fail('run-not-found', 'The original authoring task is unavailable.');
    if (supplied && (!stored || supplied.generationHash !== sha256HexSync(stored.state.generation)))
      return yield* fail('binding-drift', 'The authoring continuation belongs to another run generation.');
    if (suppliedJob && (!stored || suppliedJob.generationHash !== sha256HexSync(stored.state.generation)))
      return yield* fail('binding-drift', 'The authoring job belongs to another run generation.');
    const call = (command: string, fields: object = {}) => {
      if (!stored) return Effect.fail(fail('run-not-found', 'The original native run is missing.'));
      return inCheckout(
        runWorkflowAutomation(config, {
          protocolVersion: 1,
          executorVersion: 1,
          action: 'authoring',
          runId,
          generation: stored.state.generation,
          command,
          ...fields,
        }),
      ).pipe(Effect.map(unwrap));
    };
    const callJob = (command: 'submit' | 'status' | 'result' | 'cancel' | 'resume', fields: object = {}) => {
      if (!stored) return Effect.fail(fail('run-not-found', 'The original native run is missing.'));
      return inCheckout(
        runWorkflowAutomation(config, {
          protocolVersion: 1,
          executorVersion: 1,
          action: 'job',
          command,
          runId,
          generation: stored.state.generation,
          ...(suppliedJob ? {jobId: suppliedJob.jobId} : {}),
          ...fields,
        }),
      );
    };
    const documentKind = request.command === 'start' ? request.kind : (supplied?.kind ?? suppliedJob?.kind);
    if (!documentKind) return yield* fail('invalid-request', 'Select an authoring document kind.');
    const current = () =>
      Effect.gen(function* () {
        const before = yield* readNativeWorkflowState(config, runId);
        const response = yield* call('current-authoring', {documentKind, detail: 'document'});
        const value = response.currentAuthoring;
        if (!Predicate.isObject(value)) return undefined;
        const document = decodeNativeAuthoringDocument(value.document);
        const after = yield* readNativeWorkflowState(config, runId);
        if (!before || before.revision !== after?.revision)
          return yield* fail('state-conflict', 'Read the authoring document again; the run changed.');
        const operation = O.getOrUndefined(
          A.findFirst(
            [...before.state.operations].reverse(),
            item => item.status === 'verified' && item.intent.artifactKey === 'author-root-' + documentKind,
          ),
        );
        if (!operation?.artifact)
          return yield* fail('invalid-readback', 'The current document lacks its original receipt.');
        const rootBody = operation.artifact.body;
        const root = yield* Effect.try({
          try: () => decodeAuthoringArtifact(rootBody, AuthoringRootSchema),
          catch: nativeWorkflowError,
        });
        return {document, root, operation, stored: before, response: value};
      });
    const referenced =
      supplied && stored
        ? O.getOrUndefined(
            A.findFirst(
              stored.state.operations,
              operation =>
                operation.intent.operationId === supplied.operationId &&
                operation.status === 'verified' &&
                operation.intent.artifactKey === 'author-root-' + supplied.kind,
            ),
          )
        : undefined;
    if (supplied && (!referenced?.artifact || referenced.intent.body !== referenced.artifact.body))
      return yield* fail('stale-authoring-ref', 'The continuation has no exact canonical document receipt.');
    const referencedRoot = referenced?.artifact
      ? decodeAuthoringArtifact(referenced.artifact.body, AuthoringRootSchema)
      : undefined;
    if (supplied && referencedRoot?.documentHash !== supplied.documentHash)
      return yield* fail('stale-authoring-ref', 'The continuation document identity changed.');
    const pendingOriginal = () =>
      Effect.gen(function* () {
        const reservation = stored?.state.authoringSave;
        if (!stored || !reservation || !supplied || !referenced?.artifact || !referencedRoot)
          return yield* fail(
            'pending-operation',
            'Resume the original save using its authoring continuation and unchanged business input.',
          );
        const predecessor = O.getOrUndefined(
          A.findFirst(
            [...stored.state.operations.slice(0, reservation.operationStart)].reverse(),
            operation =>
              operation.status === 'verified' && operation.intent.artifactKey === 'author-root-' + documentKind,
          ),
        );
        if (
          predecessor?.intent.operationId !== referenced.intent.operationId ||
          reservation.rootUri !== referenced.artifact.uri
        )
          return yield* fail('pending-operation', 'This continuation is not the admitted save predecessor.');
        const rootWrite = O.getOrUndefined(
          A.findFirst(
            stored.state.operations.slice(reservation.operationStart),
            operation =>
              operation.intent.role === 'authoring-root' &&
              operation.intent.artifactKey === 'author-root-' + documentKind,
          ),
        );
        let uri = referenced.artifact.uri;
        if (rootWrite) {
          const pendingRoot = yield* Effect.try({
            try: () => decodeAuthoringArtifact(rootWrite.intent.body, AuthoringRootSchema),
            catch: nativeWorkflowError,
          });
          const previous = pendingRoot.previous;
          const history = O.getOrUndefined(
            A.findFirst(
              stored.state.operations.slice(reservation.operationStart),
              operation =>
                operation.status === 'verified' &&
                operation.intent.role === 'authoring-history' &&
                operation.artifact?.uri === previous?.uri &&
                operation.artifact?.memoryId === previous?.memoryId &&
                operation.artifact?.revision === previous?.revision &&
                operation.intent.body === referenced.intent.body &&
                operation.artifact?.body === referenced.intent.body,
            ),
          );
          if (
            !previous ||
            !history?.artifact ||
            pendingRoot.baseRevision !== referenced.artifact.revision ||
            rootWrite.intent.uri !== referenced.artifact.uri
          )
            return yield* fail('pending-operation', 'The admitted root lacks its exact original history and CAS.');
          uri = history.artifact.uri;
        }
        // Only an admitted mutation consumes its original predecessor here. Public reads
        // still use the current-root loader and never present this historical copy as current.
        const loaded = yield* call('load', {uri, detail: 'document'});
        const document = decodeNativeAuthoringDocument(loaded.document);
        if (nativeAuthoringDigest(document) !== supplied.documentHash)
          return yield* fail(
            'invalid-readback',
            'The original save predecessor differs from its canonical continuation.',
          );
        return {document, root: referencedRoot, operation: referenced, stored, response: loaded};
      });
    const result = (
      value: NonNullable<Effect.Success<ReturnType<typeof current>>>,
      replayed = false,
      full = false,
    ) => ({
      status:
        value.root.readiness === 'ready' && value.root.confirmation?.intentHash === value.root.intentHash
          ? 'ready'
          : 'draft',
      replayed,
      runId,
      kind: documentKind,
      authoringRef: encodeNativeAuthoringTaskRef({
        version: 1,
        kind: documentKind,
        runId,
        generationHash: sha256HexSync(value.stored.state.generation),
        operationId: value.operation.intent.operationId,
        documentHash: nativeAuthoringDigest(value.document),
        stateRevision: value.stored.revision,
      }),
      documentHash: value.root.documentHash,
      intentHash: value.root.intentHash,
      root: value.response.root,
      summary: {title: value.document.title, objective: value.document.objective},
      ...(full ? {document: value.document} : {}),
      actorIdentity: 'caller-asserted; not independently authenticated',
    });
    if (request.command === 'job') {
      if (!suppliedJob) return yield* fail('job-not-found', 'Read the current authoring job continuation.');
      if (request.operation === 'resume') {
        if (!stored) return yield* fail('run-not-found', 'The original authoring task is unavailable.');
        // Validate the immutable job and checkout before asking for an installed
        // target, so a foreign continuation cannot be masked as missing resources.
        yield* callJob('status');
        yield* readNativeTaskInstalledTarget(
          config,
          request.installationTarget,
          checkout,
          [stored.state.profile ?? 'desktop'],
          stored.state.generation,
        );
      }
      const response = object(yield* callJob(request.operation));
      if (request.operation !== 'result' || response.status !== 'completed')
        return {status: response.status, jobRef: request.jobRef, job: response};
      const completed = yield* current();
      if (!completed || nativeAuthoringDigest(completed.document) !== suppliedJob.documentHash)
        return yield* fail(
          'invalid-readback',
          'The completed authoring job lacks independent exact canonical readback.',
        );
      return {status: 'completed', jobRef: request.jobRef, job: response, authoring: result(completed, false, true)};
    }
    let existing =
      stored?.state.authoringSave && supplied && (request.command === 'save' || request.command === 'decide')
        ? yield* pendingOriginal()
        : stored
          ? yield* current()
          : undefined;
    if (request.command === 'read') {
      if (!existing) return yield* fail('authoring-root-missing', 'Save a standard authoring draft first.');
      return result(existing, false, request.detail === 'document');
    }
    if (request.command === 'share') {
      if (
        !existing ||
        !supplied ||
        !referenced?.artifact ||
        !stored ||
        existing.operation.intent.operationId !== supplied.operationId ||
        stored.revision !== supplied.stateRevision
      )
        return yield* fail('stale-authoring-ref', 'Read the exact current approved plan before sharing.');
      const document = existing.document;
      const root = existing.root;
      if (
        document.kind !== 'plan' ||
        root.kind !== 'plan' ||
        root.readiness !== 'ready' ||
        root.confirmation?.decision !== 'approved' ||
        root.confirmation.intentHash !== root.intentHash ||
        root.review?.outcome !== 'accepted' ||
        root.review.blockingIssueCount !== 0 ||
        root.review.documentHash !== root.documentHash ||
        nativeAuthoringDigest(document) !== root.documentHash
      )
        return yield* fail(
          'approval-required',
          'Share only the exact current ready approved independently reviewed plan.',
        );
      if (!document.source)
        return yield* fail('portable-plan-source', 'Record current source evidence before sharing this plan.');
      const planOrigins = nativeAuthoringSourceOrigins(document);
      const source = yield* inCheckout(
        inspectNativeSourcePaths(
          checkout,
          A.map(document.source.files, file => file.path),
          planOrigins,
        ),
      ).pipe(Effect.mapError(() => fail('source-drift', 'The plan source cannot be verified for sharing.')));
      const planDrift = nativeSourceDrift(document.source, source, planOrigins);
      if (planDrift !== undefined)
        return yield* fail(
          'source-drift',
          `${planDrift} changed. Refresh and review the plan against the current source before sharing.`,
        );
      let spec: PortablePlanPayload['spec'];
      let linkedSpecDocument: NativeAuthoringDocument | undefined;
      if (document.spec) {
        const loaded = yield* call('load', {uri: document.spec.root.uri, detail: 'document'});
        const specDocument = decodeNativeAuthoringDocument(loaded.document);
        if (
          specDocument.kind !== 'spec' ||
          !specDocument.source ||
          stableJson(loaded.root) !== stableJson(document.spec.root) ||
          nativeAuthoringDigest(specDocument) !== document.spec.documentHash
        )
          return yield* fail('portable-plan-conflict', 'The linked ready specification changed.');
        const specOrigins = nativeAuthoringSourceOrigins(specDocument);
        const specSource = yield* inCheckout(
          inspectNativeSourcePaths(
            checkout,
            A.map(specDocument.source.files, file => file.path),
            specOrigins,
          ),
        ).pipe(
          Effect.mapError(() =>
            fail('source-drift', 'The linked specification source cannot be verified for sharing.'),
          ),
        );
        const specDrift = nativeSourceDrift(specDocument.source, specSource, specOrigins);
        if (specDrift !== undefined)
          return yield* fail(
            'source-drift',
            `${specDrift} changed. Refresh and review the linked specification source before sharing.`,
          );
        linkedSpecDocument = specDocument;
        spec = {document: canonicalAuthoringJson(specDocument), documentHash: nativeAuthoringDigest(specDocument)};
      }
      const store = yield* ResourceStore;
      const evidence: PortablePlanPayload['evidence'][number][] = [];
      const references = new Map<string, (typeof document.context.evidenceRefs)[number]>();
      for (const reference of portableEvidenceRefs(
        [...document.context.evidenceRefs, ...(linkedSpecDocument?.context.evidenceRefs ?? [])],
        document,
      )) {
        const earlier = references.get(reference.uri);
        if (earlier && stableJson(earlier) !== stableJson(reference))
          return yield* fail(
            'portable-plan-conflict',
            'Linked documents pin different revisions of the same evidence.',
          );
        references.set(reference.uri, reference);
      }
      for (const reference of references.values()) {
        const content = yield* store
          .read({account: config.account, home: config.agentContextHome, user: config.user}, reference.uri)
          .pipe(Effect.mapError(() => fail('portable-plan-missing', 'Required plan evidence is missing.')));
        const body = yield* Effect.try({
          try: () => portableEvidenceBody(reference, content, document.project),
          catch: nativeWorkflowError,
        });
        evidence.push({reference, body, bodyHash: sha256HexSync(body), review: 'approved-durable'});
      }
      const payload: PortablePlanPayload = {
        format: 'threadnote-portable-plan',
        version: 1,
        project: document.project,
        plan: {document: canonicalAuthoringJson(document), documentHash: root.documentHash},
        ...(spec ? {spec} : {}),
        evidence,
        provenance: {
          root: {
            uri: referenced.artifact.uri,
            memoryId: referenced.artifact.memoryId,
            revision: referenced.artifact.revision,
          },
          documentHash: root.documentHash,
          intentHash: root.intentHash,
          ...(root.planIntentPolicyVersion === NativePlanIntentPolicyVersion
            ? {}
            : {intentPolicyVersion: root.planIntentPolicyVersion ?? 1}),
          review: {outcome: 'accepted', blockingIssueCount: 0},
          approval: 'approved',
        },
      };
      return yield* publishPortablePlanPayload(config, payload, request.team);
    }
    const exactCurrent = () =>
      existing &&
      supplied &&
      existing.operation.intent.operationId === supplied.operationId &&
      stored?.revision === supplied.stateRevision;
    if (request.command === 'admit') {
      if (!existing || !supplied || existing.operation.intent.operationId !== supplied.operationId)
        return yield* fail('stale-authoring-ref', 'Read the current approved plan before admission.');
      if (
        existing.document.kind !== 'plan' ||
        existing.root.readiness !== 'ready' ||
        existing.root.confirmation?.intentHash !== existing.root.intentHash ||
        existing.root.confirmation?.decision !== 'approved'
      )
        return yield* fail(
          'approval-required',
          'Collect the actual user response and required independent review for this exact plan.',
        );
      if (stored?.state.cycle) {
        const plan = stored.state.cycle.state.plan;
        const priorBindings = Record.fromEntries(
          A.map(plan.phases, phase => [phase.id, {branch: phase.branch, baseBranch: phase.baseBranch}]),
        );
        if (
          plan.source.root.revision === existing.operation.artifact?.revision &&
          plan.source.documentHash === existing.root.documentHash &&
          plan.delivery === (request.delivery ?? 'local') &&
          stableJson(priorBindings) === stableJson(request.bindings)
        )
          return {status: 'admitted', runId, replayed: true};
        return yield* fail(
          'cycle-conflict',
          'This task already has a different admitted plan; follow its current reconciliation action.',
        );
      }
      if (!exactCurrent())
        return yield* fail('stale-authoring-ref', 'Read the current approved plan before admission.');
      const exported = yield* call('export-dev-cycle', {
        uri: existing.operation.artifact?.uri,
        delivery: request.delivery ?? 'local',
        bindings: request.bindings,
      });
      const latest = yield* readNativeWorkflowState(config, runId);
      if (!latest) return yield* fail('run-not-found', 'The native authoring task disappeared.');
      const cycle = yield* inCheckout(
        runWorkflowAutomation(config, {
          protocolVersion: 1,
          executorVersion: 1,
          action: 'cycle',
          command: 'init',
          runId,
          generation: latest.state.generation,
          expectedRevision: latest.revision,
          plan: exported,
        }),
      );
      return {status: 'admitted', runId, cycle};
    }
    if (request.command === 'decide') {
      if (!existing || !supplied || !referencedRoot)
        return yield* fail('authoring-root-missing', 'Read the complete current document before deciding.');
      if (existing.root.documentHash !== supplied.documentHash)
        return yield* fail(
          'stale-authoring-ref',
          'The displayed document changed; read its current content before responding.',
        );
      if (request.userDecision !== 'approve') {
        if (!exactCurrent()) return yield* fail('stale-authoring-ref', 'Read the current document before responding.');
        return {status: request.userDecision, response: request.userResponse};
      }
      if (
        existing.document.review.required &&
        (!request.review || request.review.outcome !== 'accepted' || request.review.blockingIssueCount !== 0)
      )
        return {
          status: 'needs-review',
          missingInputs: ['An actual accepted independent review of this exact document with no blockers'],
        };
      const metadata = {
        confirmation: {intentHash: existing.root.intentHash, decision: 'approved', response: request.userResponse},
        ...(request.review ? {review: {documentHash: existing.root.documentHash, ...request.review}} : {}),
      };
      if (
        existing.root.readiness === 'ready' &&
        existing.root.documentHash === supplied.documentHash &&
        existing.root.baseRevision === referenced?.artifact?.revision &&
        stableJson({confirmation: existing.root.confirmation, review: existing.root.review}) === stableJson(metadata) &&
        !stored?.state.authoringSave
      )
        return result(existing, true);
      if (!exactCurrent() && !stored?.state.authoringSave)
        return yield* fail('stale-authoring-ref', 'Read the current document before supplying a new decision.');
      const confirmation = yield* call('confirm', {
        document: existing.document,
        presentedIntentHash: existing.root.intentHash,
        userDecision: request.userDecision,
        userResponse: request.userResponse,
      });
      const approved = yield* call('save', {
        document: existing.document,
        ready: true,
        uri: referenced?.artifact?.uri,
        expectedRevision: referenced?.artifact?.revision,
        confirmation: confirmation.confirmation,
        ...(request.review ? {review: {documentHash: existing.root.documentHash, ...request.review}} : {}),
      });
      // The runtime saves an approval it cannot make ready as a draft; name what blocked readiness.
      if (A.isArray(approved.readinessBlockers) && approved.readinessBlockers.length > 0) {
        const draft = yield* current();
        if (!draft) return yield* fail('invalid-readback', 'The saved document could not be independently read back.');
        return {...result(draft), status: 'needs-planning', issues: approved.readinessBlockers};
      }
    } else {
      const contentPath = path.isAbsolute(request.contentFile)
        ? request.contentFile
        : path.join(checkout, request.contentFile);
      const bytes = yield* fs.stat(contentPath);
      if (bytes.size > 1_000_000n)
        return yield* fail('content-too-large', 'Business content files are limited to 1000000 bytes.');
      const raw = yield* fs.readFileString(contentPath).pipe(
        Effect.flatMap(value =>
          Effect.try({
            try: () => JSON.parse(value),
            catch: () => fail('invalid-content', 'Provide a UTF-8 business JSON artifact.'),
          }),
        ),
      );
      const content = yield* decodeBusinessContent(config, project, documentKind, raw);
      let spec: unknown;
      let requirements: unknown = content.requirements;
      if (request.command === 'start' && request.specRef) {
        if (documentKind !== 'plan' || supplied?.kind !== 'spec' || !stored || !referenced?.artifact)
          return yield* fail('invalid-spec-ref', 'Use the opaque ready spec reference for this same feature.');
        const specCurrent = yield* call('current-authoring', {documentKind: 'spec', detail: 'document'});
        const specValue = object(specCurrent.currentAuthoring);
        const specRoot = object(specValue.root);
        if (specRoot.revision !== referenced.artifact.revision || referencedRoot?.readiness !== 'ready')
          return yield* fail(
            'stale-spec-ref',
            'The specification changed; review and approve its exact current content first.',
          );
        const packet = yield* call('export-plan', {uri: referenced.artifact.uri});
        const approvedSpec = decodeNativeAuthoringDocument(packet.document);
        if (!approvedSpec.source)
          return yield* fail(
            'needs-planning',
            'The approved specification needs actual source evidence before transfer.',
          );
        const approvedOrigins = nativeAuthoringSourceOrigins(approvedSpec);
        const actualSpecSource = yield* inCheckout(
          inspectNativeSourcePaths(
            checkout,
            A.map(approvedSpec.source.files, file => file.path),
            approvedOrigins,
          ),
        );
        const approvedDrift = nativeSourceDrift(approvedSpec.source, actualSpecSource, approvedOrigins);
        if (approvedDrift !== undefined)
          return yield* fail(
            'source-drift',
            `${approvedDrift} changed in the approved spec source; explicitly update and approve its exact current content before transfer.`,
          );
        spec = packet.spec;
        requirements = object(packet.document).requirements;
      } else if (request.command === 'save' && existing?.document.kind === 'plan') {
        spec = existing.document.spec;
        if (spec && requirements === undefined) requirements = existing.document.requirements;
      }
      const normalized = normalizeBusinessContent(content, requirements);
      const {paths, origins} = businessSourceOrigins(content);
      // The admitted save inspected live source, and `existing` is its predecessor, not the
      // admitted document. A reserved retry therefore inspects live source as well: an
      // unchanged checkout reproduces the exact admitted intent digest.
      const source = yield* inCheckout(inspectNativeSourcePaths(checkout, paths, origins));
      const sameBusinessContent =
        existing !== undefined &&
        stableJson(contentOf(existing.document)) === stableJson(normalized) &&
        stableJson(existing.document.kind === 'plan' ? (existing.document.spec ?? null) : null) ===
          stableJson(spec ?? null);
      const sameSource =
        existing !== undefined && stableJson(existing.document.source ?? null) === stableJson(source ?? null);
      const planIntentPolicyVersion = nativePlanIntentPolicyFor(stored?.state ?? {});
      // Under the standard profile ownership is derived: a path-only edit keeps the plan's compact origin and intent.
      const pathOnlyEdit =
        planIntentPolicyVersion === NativeDerivedOwnershipPlanIntentPolicyVersion &&
        existing?.document.kind === 'plan' &&
        stableJson(withoutPhasePaths(contentOf(existing.document))) === stableJson(withoutPhasePaths(normalized)) &&
        stableJson(existing.document.spec ?? null) === stableJson(spec ?? null);
      if (existing && sameBusinessContent && sameSource && !stored?.state.authoringSave) {
        if (
          request.command === 'start' ||
          existing.root.baseRevision === referenced?.artifact?.revision ||
          exactCurrent()
        )
          return result(existing, true);
      }
      if (request.command === 'start' && existing && !stored?.state.authoringSave)
        return yield* fail(
          'task-intent-conflict',
          'Read this task and save an explicit revision; start cannot replace existing content.',
        );
      if (request.command === 'save' && !exactCurrent() && !stored?.state.authoringSave)
        return yield* fail('stale-authoring-ref', 'Read the current draft before changing business content.');
      const retainedCompactOrigin =
        request.command === 'save' &&
        (sameBusinessContent || pathOnlyEdit) &&
        existing?.document.kind === 'plan' &&
        existing.document.compactOrigin
          ? {compactOrigin: existing.document.compactOrigin}
          : {};
      const document = decodeNativeAuthoringDocument({
        ...normalized,
        ...retainedCompactOrigin,
        format: 'threadnote-native-authoring',
        schemaVersion: 1,
        kind: documentKind,
        id: stored?.state.featureId ?? featureId,
        project,
        source,
        ...(spec ? {spec} : {}),
      });
      yield* rejectAuthoringEvidence(config, project, document);
      const structural = validateNativeAuthoring(document, {planIntentPolicyVersion});
      if (structural.issues.length) return {status: 'needs-planning', issues: structural.issues};
      if (!stored) {
        if (request.command !== 'start' || !featureId)
          return yield* fail('run-not-found', 'Start the authoring task first.');
        const target = yield* readNativeTaskInstalledTarget(config, request.installationTarget, checkout, [
          'desktop',
          'codex-cloud-personal',
          'cursor-cloud-personal',
        ]);
        yield* inCheckout(
          requireWorkflowGraphScope(config, {
            checkout,
            runId,
            project,
            featureId,
            generation: target.installedDigest,
            profile: target.target.profile,
            policy: nativeWorkflowPolicyOf(resolveNativeWorkflowPolicy(config, request.workflowProfile)),
            ...(graphProject === undefined ? {} : {graphProject}),
            recovery: 'same-task',
          }),
        );
        yield* inCheckout(
          runWorkflowAutomation(config, {
            protocolVersion: 1,
            executorVersion: 1,
            action: 'init',
            runId,
            project,
            featureId,
            generation: target.installedDigest,
            profile: target.target.profile,
            title: document.title,
            ...(graphProject === undefined ? {} : {graphProject}),
            ...(request.workflowProfile === undefined ? {} : {policy: request.workflowProfile}),
          }),
        );
        stored = yield* readNativeWorkflowState(config, runId);
      }
      if (request.command === 'start' && spec && document.kind === 'plan')
        yield* call('from-spec', {document, packet: yield* call('export-plan', {uri: referenced?.artifact?.uri})});
      const sourceExisting = existing;
      const priorConfirmation =
        request.command === 'save' &&
        sourceExisting?.root.confirmation?.decision === 'approved' &&
        sourceExisting.root.confirmation.intentHash === sourceExisting.root.intentHash
          ? sourceExisting.root.confirmation
          : undefined;
      // The same content keeps the confirmation under the policy it was given in; a path-only edit under standard
      // carries it to the path-free intent, which both documents share.
      const retainedConfirmation =
        priorConfirmation &&
        sameBusinessContent &&
        nativeSpecIntentDigest(
          document,
          nativePlanIntentPolicyForSave(stored?.state ?? {}, sourceExisting?.root, priorConfirmation.intentHash),
        ) === priorConfirmation.intentHash
          ? priorConfirmation
          : priorConfirmation &&
              pathOnlyEdit &&
              validateNativeAuthoring(sourceExisting!.document, {planIntentPolicyVersion}).intentHash ===
                structural.intentHash
            ? {...priorConfirmation, intentHash: structural.intentHash}
            : undefined;
      const refreshedSameIntent = retainedConfirmation !== undefined;
      const retainedReview =
        sameSource && sourceExisting?.root.review?.documentHash === structural.documentHash
          ? sourceExisting.root.review
          : undefined;
      const saveReady =
        refreshedSameIntent &&
        (!document.review.required ||
          (retainedReview?.documentHash === structural.documentHash &&
            retainedReview.outcome === 'accepted' &&
            retainedReview.blockingIssueCount === 0));
      if ('saveMode' in request && request.saveMode === 'background') {
        const accepted = object(
          yield* callJob('submit', {
            work: {
              protocolVersion: 1,
              executorVersion: 1,
              action: 'authoring',
              command: 'save',
              runId,
              generation: stored!.state.generation,
              document,
              ready: saveReady,
              ...(retainedConfirmation ? {confirmation: retainedConfirmation} : {}),
              ...(retainedReview ? {review: retainedReview} : {}),
              expectedRevision: request.command === 'save' ? referenced?.artifact?.revision : null,
              ...(request.command === 'save' ? {uri: referenced?.artifact?.uri} : {}),
            },
          }),
        );
        if (typeof accepted.jobId !== 'string' || typeof accepted.status !== 'string')
          return yield* fail('job-readback', 'The admitted authoring job has no canonical identity.');
        return {
          status: accepted.status,
          runId,
          kind: document.kind,
          jobRef: encodeNativeAuthoringJobRef({
            version: 1,
            kind: document.kind,
            runId,
            generationHash: sha256HexSync(stored!.state.generation),
            jobId: accepted.jobId,
            documentHash: nativeAuthoringDigest(document),
          }),
          job: accepted,
        };
      }
      yield* call('save', {
        document,
        ready: saveReady,
        expectedRevision: request.command === 'save' ? referenced?.artifact?.revision : null,
        ...(request.command === 'save' ? {uri: referenced?.artifact?.uri} : {}),
        ...(retainedConfirmation ? {confirmation: retainedConfirmation} : {}),
        ...(retainedReview ? {review: retainedReview} : {}),
      });
    }
    existing = yield* current();
    if (!existing) return yield* fail('invalid-readback', 'The saved document could not be independently read back.');
    return result(existing);
  }).pipe(
    Effect.catchDefect(error => Effect.fail(nativeWorkflowError(error))),
    Effect.mapError(error => withAuthoringNext(nativeWorkflowError(error), input)),
  );

/** Every authoring refusal names its next legal command: reread the current authoring card. */
const withAuthoringNext = (error: WorkflowAutomationError, input: unknown) =>
  error.next !== undefined || !Predicate.isObject(input) || typeof input.callerCwd !== 'string'
    ? error
    : withNativeNext(
        error,
        nativeNext.authoringRead(
          input.callerCwd,
          typeof input.authoringRef === 'string' ? input.authoringRef : '<authoringRef>',
        ),
      );
