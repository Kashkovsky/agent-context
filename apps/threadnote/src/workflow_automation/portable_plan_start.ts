import {Array as EffectArray, Effect, FileSystem, Path, Schema, Struct, pipe} from 'effect';
import * as EffectRecord from 'effect/Record';
import {SystemInfo} from '@threadnote/platform/system';
import {runBinaryCommandEffect, runCommandEffect} from '@threadnote/platform/command';
import {ResourceStore} from '@threadnote/store/resource-store';
import {formatMemoryDocument} from '@threadnote/memory/document';
import {uriSegment} from '@threadnote/workspace/manifest';
import {workflowTitleSlug} from '@threadnote/workflow-automations/naming';
import {WorkflowAutomationError} from '@threadnote/workflow-automations/contracts';
import type {RuntimeConfig} from '@threadnote/workspace/config';
import {decodeNativeAuthoringDocument, type NativeAuthoringDocument} from '@threadnote/workflow-automations/authoring';
import {gitValue, resolveRepoName} from '../utils.js';
import {sha256HexSync} from '../workflow_memory/native_digest.js';
import {stableJson} from '../workflow_memory/protocol.js';
import {inspectNativeSourcePaths, nativeAuthoringSourceOrigins, nativeSourceDrift} from './authoring.js';
import {runNativeTaskAuthoring, encodeNativeAuthoringTaskRef} from './task_authoring.js';
import {readNativeTaskView} from './task.js';
import {portableEvidenceRefs, readPortablePlanPayload} from './portable_plan.js';
import {readNativeWorkflowState} from './store.js';
import {readNativeTaskInstalledTarget} from './task_admission.js';
import {AuthoringRootSchema, decodeAuthoringArtifact} from './authoring_artifacts.js';
import * as EffectString from 'effect/String';

const fail = (code: string, message: string) => WorkflowAutomationError.make({code, message});
const resultSchema = Schema.Struct({authoringRef: Schema.String, status: Schema.String});
const admittedSchema = Schema.Struct({status: Schema.String, runId: Schema.String});
export interface SharedPlanStartInput {
  readonly callerCwd: string;
  readonly sharedPlanRef: string;
  readonly installationTarget: string;
  readonly graphProject?: string;
  readonly delivery: 'local' | 'commit' | 'pr';
  readonly bindings: Readonly<Record<string, {readonly branch: string; readonly baseBranch: string}>>;
  readonly userResponse: string;
  readonly review: {readonly outcome: 'accepted'; readonly blockingIssueCount: 0};
}

const business = (document: NativeAuthoringDocument) =>
  document.kind === 'spec'
    ? Struct.omit(document, ['format', 'schemaVersion', 'id', 'project', 'source', 'sourceFreeReason', 'kind'])
    : Struct.omit(document, [
        'format',
        'schemaVersion',
        'id',
        'project',
        'source',
        'sourceFreeReason',
        'kind',
        'spec',
        'compactOrigin',
      ]);

interface SourceDrift {
  readonly path: string;
  readonly label: string;
  readonly deleted: boolean;
}

/** A deleted file a phase changed is one the phase now creates; context no longer cites it. */
const withoutDeletedPaths = <D extends NativeAuthoringDocument>(document: D, deleted: ReadonlySet<string>): D => {
  if (deleted.size === 0) return document;
  const context = {
    ...document.context,
    codeRefs: EffectArray.filter(document.context.codeRefs, file => !deleted.has(file)),
  };
  if (document.kind !== 'plan') return {...document, context};
  return {
    ...document,
    context,
    phases: EffectArray.map(document.phases, phase => ({
      ...phase,
      affectedPaths: EffectArray.filter(phase.affectedPaths, file => !deleted.has(file)),
      newPaths: [...phase.newPaths, ...EffectArray.filter(phase.affectedPaths, file => deleted.has(file))],
    })),
  };
};

const noteBytes = 4096;
const utf8Bytes = (text: string) => new TextEncoder().encode(text).byteLength;
const truncateUtf8 = (text: string, maximum: number) => {
  if (utf8Bytes(text) <= maximum) return text;
  let kept = '';
  let size = 0;
  for (const character of text) {
    const width = utf8Bytes(character);
    if (size + width > maximum) break;
    kept += character;
    size += width;
  }
  return kept;
};

/** context.note is outside the plan intent digest, so the record does not change the reviewed intent. */
const driftNote = (note: string, drifted: readonly SourceDrift[], head: string | undefined) => {
  const names = EffectArray.map(drifted, item =>
    item.deleted ? `${item.path} (deleted; moved to newPaths)` : item.path,
  );
  let listed = '';
  for (const [index, name] of names.entries()) {
    const next = listed ? `${listed}, ${name}` : name;
    if (utf8Bytes(next) > 2048) {
      listed = `${listed} and ${names.length - index} more`;
      break;
    }
    listed = next;
  }
  const line = `Recipient start found source drift from the shared snapshot${head ? ` at ${head}` : ''} in ${listed}. Source was re-pinned from the recipient checkout; review before phase 1.`;
  const record = truncateUtf8(line, noteBytes);
  return note ? `${record}\n${truncateUtf8(note, noteBytes - utf8Bytes(record) - 1)}` : record;
};

/** The source fence precedes all local evidence, authoring and cycle writes. */
export const runNativeSharedPlanStart = Effect.fn('workflowAutomation.runNativeSharedPlanStart')(function* (
  config: RuntimeConfig,
  request: SharedPlanStartInput,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  if (!path.isAbsolute(request.callerCwd))
    return yield* fail('wrong-checkout', 'Use an absolute recipient checkout path.');
  const cwd = yield* fs
    .realPath(request.callerCwd)
    .pipe(Effect.mapError(() => fail('wrong-checkout', 'The recipient checkout is unavailable.')));
  const reported = yield* gitValue(['rev-parse', '--show-toplevel'], cwd);
  if (!reported) return yield* fail('wrong-checkout', 'The recipient path must be inside a Git checkout.');
  const checkout = yield* fs.realPath(reported);
  const repositoryName = (yield* resolveRepoName(checkout)) ?? path.basename(checkout);
  const project = yield* Effect.try({
    try: () => workflowTitleSlug(repositoryName),
    catch: () => fail('wrong-project', 'The recipient checkout has no stable project name.'),
  });
  const shared = yield* readPortablePlanPayload(config, request.sharedPlanRef, project);
  const {plan, spec, payload} = shared;
  if (plan.kind !== 'plan') return yield* fail('portable-plan-malformed', 'The shared root is not a plan.');
  const system = yield* SystemInfo;
  const inCheckout = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(Effect.provideService(SystemInfo, {...system, currentDirectory: () => checkout}));
  // Drift is tolerable only in files some phase changes; the recipient re-pins them and reviews again.
  const tolerable = new Set(EffectArray.flatMap(plan.phases, phase => phase.affectedPaths));
  const unverifiable = () =>
    fail(
      'source-drift',
      'The recipient source cannot be verified against the shared snapshot. Commit and review a matching local revision.',
    );
  const checkSource = (document: NativeAuthoringDocument) =>
    Effect.gen(function* () {
      if (!document.source)
        return yield* fail(
          'source-drift',
          'The shared document has no pinned source; review a current local revision.',
        );
      const source = document.source;
      const origins = nativeAuthoringSourceOrigins(document);
      const paths = EffectArray.map(source.files, file => file.path);
      const inspect = (files: readonly string[], fileOrigins: readonly string[]) =>
        inCheckout(inspectNativeSourcePaths(checkout, files, fileOrigins));
      // One whole-snapshot inspection is the common path. When it fails, a per-file
      // pass separates a deleted file from an unreadable one; only deletion is drift.
      const observed: {readonly head: string; readonly files: readonly {path: string; sha256?: string}[]} =
        yield* inspect(paths, origins).pipe(
          Effect.catch(() =>
            Effect.gen(function* () {
              const head = yield* gitValue(['rev-parse', 'HEAD'], checkout);
              if (!head || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(head)) return yield* unverifiable();
              const files: {path: string; sha256?: string}[] = [];
              for (const [index, filePath] of paths.entries()) {
                const one = yield* inspect([filePath], origins.slice(index, index + 1)).pipe(Effect.option);
                if (one._tag === 'Some' && one.value.files[0]) {
                  files.push(one.value.files[0]);
                  continue;
                }
                const target = path.join(checkout, filePath);
                const exists = yield* fs.exists(target).pipe(Effect.mapError(unverifiable));
                const link = yield* fs.readLink(target).pipe(Effect.option);
                if (exists || link._tag === 'Some') return yield* unverifiable();
                files.push({path: filePath});
              }
              return {head, files};
            }),
          ),
        );
      if (observed.files.length !== source.files.length) return yield* unverifiable();
      const drifted: SourceDrift[] = [];
      for (const [index, pinned] of source.files.entries()) {
        const current = observed.files[index];
        if (current?.path !== pinned.path) return yield* unverifiable();
        if (current.sha256 === pinned.sha256) continue;
        const label = nativeSourceDrift({files: [pinned]}, {files: []}, origins.slice(index, index + 1)) ?? pinned.path;
        if (current.sha256 === undefined) {
          drifted.push({path: pinned.path, label, deleted: true});
          continue;
        }
        const sameText = yield* sameCommittedText(pinned, current.sha256, observed.head);
        if (!sameText) drifted.push({path: pinned.path, label, deleted: false});
      }
      const intolerable = EffectArray.findFirst(drifted, item => !tolerable.has(item.path));
      if (intolerable._tag === 'Some')
        return yield* fail(
          'source-drift',
          `${intolerable.value.label} differs from the shared snapshot. Update and review the plan locally.`,
        );
      return drifted;
    });
  // Git may render the same committed text with LF or CRLF on either
  // checkout. Admit only those two exact renderings of the pinned blob.
  const sameCommittedText = (pinned: {readonly path: string; readonly sha256: string}, current: string, head: string) =>
    Effect.gen(function* () {
      const differs = () => fail('source-drift', 'differs');
      const actual = yield* fs.realPath(path.join(checkout, pinned.path)).pipe(Effect.mapError(differs));
      if (!pipe(actual, EffectString.startsWith(checkout + path.sep))) return yield* differs();
      const stat = yield* fs.stat(actual).pipe(Effect.mapError(differs));
      if (stat.type !== 'File' || Number(stat.size) > 1_000_000) return yield* differs();
      const bytes = yield* fs.readFile(actual).pipe(Effect.mapError(differs));
      if (bytes.byteLength > 1_000_000 || sha256HexSync(bytes) !== current) return yield* differs();
      const blob = yield* runBinaryCommandEffect(
        'git',
        ['--no-optional-locks', '--no-replace-objects', '-C', checkout, 'show', `${head}:${pinned.path}`, '--'],
        {allowFailure: true, timeoutMs: 10_000, maxOutputBytes: 1_000_001, sensitiveOutput: true},
      ).pipe(Effect.mapError(differs));
      if (blob.exitCode !== 0 || blob.stdout.byteLength > 1_000_000) return yield* differs();
      let lineFeeds = 0;
      for (const byte of blob.stdout) {
        if (byte === 0 || byte === 13) return yield* differs();
        if (byte === 10) lineFeeds++;
      }
      if (lineFeeds === 0 || blob.stdout.byteLength + lineFeeds > 1_000_000) return yield* differs();
      yield* Effect.try({
        try: () => new TextDecoder('utf-8', {fatal: true}).decode(blob.stdout),
        catch: differs,
      });
      const crlf = new Uint8Array(blob.stdout.byteLength + lineFeeds);
      let position = 0;
      for (const byte of blob.stdout) {
        if (byte === 10) crlf[position++] = 13;
        crlf[position++] = byte;
      }
      const allowed = new Set([sha256HexSync(blob.stdout), sha256HexSync(crlf)]);
      if (!allowed.has(pinned.sha256) || !allowed.has(current)) return yield* differs();
      const clean = yield* runCommandEffect(
        'git',
        [
          '--no-optional-locks',
          '-C',
          checkout,
          'diff',
          '--no-ext-diff',
          '--quiet',
          head,
          '--',
          `:(literal)${pinned.path}`,
        ],
        {allowFailure: true, timeoutMs: 10_000, maxOutputBytes: 4096, sensitiveOutput: true},
      ).pipe(Effect.mapError(differs));
      if (clean.exitCode !== 0) return yield* differs();
    }).pipe(Effect.match({onFailure: () => false, onSuccess: () => true}));
  const planDrift = yield* checkSource(plan);
  const specDrift = spec ? yield* checkSource(spec) : [];
  const driftByPath = new Map<string, SourceDrift>();
  for (const item of [...planDrift, ...specDrift]) driftByPath.set(item.path, driftByPath.get(item.path) ?? item);
  const drifted = [...driftByPath.values()].sort((left, right) =>
    left.path < right.path ? -1 : left.path > right.path ? 1 : 0,
  );
  yield* readNativeTaskInstalledTarget(config, request.installationTarget, checkout);
  const runId = 'task-' + pipe(sha256HexSync(`${project}\n${plan.id}`), EffectString.slice(0, 48));
  const existingRun = yield* readNativeWorkflowState(config, runId);
  if (existingRun?.state.cycle && drifted[0])
    // An admitted run owns its source from admission; its local edits are not a new shared-plan start.
    return yield* fail(
      'source-drift',
      `${drifted[0].label} differs from the shared snapshot and this recipient run is already admitted. Continue it by runId ${runId} instead of restarting from the shared plan.`,
    );
  if (existingRun) {
    const currentRoot = EffectArray.findFirst(
      [...existingRun.state.operations].reverse(),
      operation =>
        operation.status === 'verified' &&
        operation.artifact !== undefined &&
        (operation.intent.artifactKey === 'author-root-plan' || operation.intent.artifactKey === 'author-root-spec'),
    );
    if (currentRoot._tag === 'None' || !currentRoot.value.artifact)
      return yield* fail('portable-plan-conflict', 'An existing recipient run cannot prove its pinned shared plan.');
    const operation = currentRoot.value;
    const artifact = operation.artifact;
    if (!artifact) return yield* fail('portable-plan-conflict', 'The recipient root is unavailable.');
    const root = decodeAuthoringArtifact(artifact.body, AuthoringRootSchema);
    const read = yield* runNativeTaskAuthoring(config, {
      callerCwd: checkout,
      command: 'read',
      detail: 'document',
      authoringRef: encodeNativeAuthoringTaskRef({
        version: 1,
        kind: root.kind,
        runId,
        generationHash: sha256HexSync(existingRun.state.generation),
        operationId: operation.intent.operationId,
        documentHash: root.documentHash,
        stateRevision: existingRun.revision,
      }),
    }).pipe(
      Effect.provideService(SystemInfo, {...system, currentDirectory: () => checkout}),
      Effect.mapError(() =>
        fail('portable-plan-conflict', 'The current recipient plan cannot prove its shared origin.'),
      ),
    );
    const readDocument = yield* Schema.decodeUnknownEffect(Schema.Struct({document: Schema.Unknown}))(read).pipe(
      Effect.mapError(() => fail('portable-plan-conflict', 'The current recipient plan has no readable origin.')),
    );
    const currentDocument = yield* Effect.try({
      try: () => decodeNativeAuthoringDocument(readDocument.document),
      catch: () => fail('portable-plan-conflict', 'The current recipient plan has no readable origin.'),
    });
    if (currentDocument.context.sharedPlanRef !== request.sharedPlanRef)
      return yield* fail('portable-plan-conflict', 'The existing recipient run pins a different shared plan.');
  }
  const bindings = request.bindings;
  if (
    EffectRecord.keys(bindings).length !== plan.phases.length ||
    EffectArray.some(plan.phases, phase => !bindings[phase.id])
  )
    return yield* fail('invalid-bindings', 'Provide one local branch and base branch for each shared plan phase.');
  const localEvidence = new Map<string, {uri: string; memoryId: string; revision: string}>();
  const store = yield* ResourceStore;
  const location = {account: config.account, home: config.agentContextHome, user: config.user};
  const evidenceDirectory = `threadnote://user/${uriSegment(config.user)}/memories/durable/projects/${project}`;
  const preparedEvidence = EffectArray.map(payload.evidence, (item, index) => {
    const memoryId = `tn_${pipe(sha256HexSync(`${payload.provenance.root.revision}\n${index}`), EffectString.slice(0, 32))}`;
    const shortRevision = pipe(payload.provenance.root.revision, EffectString.slice(0, 16));
    const uri = `${evidenceDirectory}/portable-evidence-${shortRevision}-${index}.md`;
    const content = formatMemoryDocument(
      'MEMORY',
      {
        kind: 'durable',
        status: 'active',
        project,
        topic: `portable-evidence-${shortRevision}-${index}`,
        memoryId,
        sourceAgentClient: 'threadnote-portable-plan',
        timestamp: '1970-01-01T00:00:00.000Z',
        visibility: 'external',
        authority: 'external',
        trust: 'untrusted',
      },
      item.body,
    );
    return {sourceUri: item.reference.uri, uri, memoryId, revision: sha256HexSync(content), content};
  });
  // All security and checkout admissions above are pure reads. Durable copies
  // below are deterministic, content-addressed and safe to replay.
  for (const directory of [
    `threadnote://user/${uriSegment(config.user)}/memories/durable`,
    `threadnote://user/${uriSegment(config.user)}/memories/durable/projects`,
    evidenceDirectory,
  ])
    yield* store.makeDirectory(location, directory);
  for (const item of preparedEvidence) {
    const existing = yield* store.read(location, item.uri).pipe(Effect.option);
    if (existing._tag === 'Some' && existing.value !== item.content)
      return yield* fail('portable-plan-conflict', 'A recipient evidence copy differs from the pinned shared plan.');
    if (existing._tag === 'None') yield* store.write(location, item.uri, item.content, {mode: 'create'});
    localEvidence.set(item.sourceUri, {uri: item.uri, memoryId: item.memoryId, revision: item.revision});
  }
  const recipientContext = (document: NativeAuthoringDocument) => {
    const evidenceRefs = EffectArray.map(portableEvidenceRefs(document.context.evidenceRefs, plan), reference => {
      const local = localEvidence.get(reference.uri);
      if (!local) throw fail('portable-plan-missing', 'The recipient evidence mapping is incomplete.');
      return local;
    });
    return {...document.context, evidenceRefs, sharedPlanRef: request.sharedPlanRef};
  };
  const deleted = new Set(
    EffectArray.map(
      EffectArray.filter(drifted, item => item.deleted),
      item => item.path,
    ),
  );
  const recipientSpec = spec ? withoutDeletedPaths({...spec, context: recipientContext(spec)}, deleted) : undefined;
  const plainPlan = withoutDeletedPaths({...plan, context: recipientContext(plan)}, deleted);
  const recipientPlan = drifted.length
    ? {
        ...plainPlan,
        context: {...plainPlan.context, note: driftNote(plainPlan.context.note, drifted, plan.source?.head)},
      }
    : plainPlan;
  return yield* Effect.acquireUseRelease(
    fs.makeTempDirectory({directory: config.agentContextHome, prefix: 'portable-start-'}),
    stage =>
      Effect.gen(function* () {
        const writeBusiness = (name: string, document: NativeAuthoringDocument) =>
          Effect.gen(function* () {
            const file = path.join(stage, name);
            yield* fs.writeFileString(file, stableJson(business(document)));
            return file;
          });
        const common = {
          callerCwd: checkout,
          featureName: plan.id,
          installationTarget: request.installationTarget,
          ...(request.graphProject === undefined ? {} : {graphProject: request.graphProject}),
        };
        let specRef: string | undefined;
        if (recipientSpec) {
          const file = yield* writeBusiness('spec.json', recipientSpec);
          const draftRaw = yield* runNativeTaskAuthoring(config, {
            ...common,
            command: 'start',
            kind: 'spec',
            contentFile: file,
          });
          const draft = yield* Schema.decodeUnknownEffect(resultSchema)(draftRaw);
          const readyRaw = yield* runNativeTaskAuthoring(config, {
            callerCwd: checkout,
            command: 'decide',
            authoringRef: draft.authoringRef,
            userDecision: 'approve',
            userResponse: request.userResponse,
            review: request.review,
          });
          const ready = yield* Schema.decodeUnknownEffect(resultSchema)(readyRaw);
          if (ready.status !== 'ready')
            return yield* fail('approval-required', 'The recipient specification did not become ready.');
          specRef = ready.authoringRef;
        }
        const planFile = yield* writeBusiness('plan.json', recipientPlan);
        const draftRaw = yield* runNativeTaskAuthoring(config, {
          ...common,
          command: 'start',
          kind: 'plan',
          contentFile: planFile,
          ...(specRef === undefined ? {} : {specRef}),
        });
        const draft = yield* Schema.decodeUnknownEffect(resultSchema)(draftRaw);
        // Drift needs a fresh review of the re-pinned draft: start never approves it. A
        // repeated start after that explicit approval resumes at admission.
        if (drifted.length && draft.status !== 'ready')
          return {
            status: 'review-required' as const,
            reason: 'source-drift' as const,
            runId,
            authoringRef: draft.authoringRef,
            sharedPlanRef: request.sharedPlanRef,
            driftedPaths: EffectArray.map(drifted, item => item.path),
            message:
              'Files the plan changes differ from the shared snapshot. The local plan draft pins current source and records the drift in context.note. Review it, approve it with workflow_task_author decide (fresh review and the actual userResponse), then admit it with delivery and bindings.',
          };
        const ready = drifted.length
          ? draft
          : yield* Schema.decodeUnknownEffect(resultSchema)(
              yield* runNativeTaskAuthoring(config, {
                callerCwd: checkout,
                command: 'decide',
                authoringRef: draft.authoringRef,
                userDecision: 'approve',
                userResponse: request.userResponse,
                review: request.review,
              }),
            );
        if (ready.status !== 'ready')
          return yield* fail('approval-required', 'The recipient plan did not become ready.');
        const admitted = yield* Schema.decodeUnknownEffect(admittedSchema)(
          yield* runNativeTaskAuthoring(config, {
            callerCwd: checkout,
            command: 'admit',
            authoringRef: ready.authoringRef,
            delivery: request.delivery,
            bindings,
          }),
        );
        if (admitted.status !== 'admitted')
          return yield* fail('portable-plan-conflict', 'The recipient plan was not admitted.');
        const view = yield* readNativeTaskView(config, {runId: admitted.runId, callerCwd: checkout, detail: 'packet'});
        return {
          status: 'admitted' as const,
          runId: admitted.runId,
          taskRef: admitted.runId,
          sharedPlanRef: request.sharedPlanRef,
          view,
        };
      }),
    stage => fs.remove(stage, {recursive: true, force: true}),
  );
});
