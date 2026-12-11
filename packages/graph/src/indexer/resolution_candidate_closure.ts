import {pipe as EffectArrayPipe} from 'effect';
import {Array as EffectArray} from 'effect';
import {Clock, Effect, FileSystem, Option, Path, Predicate, Result} from 'effect';
import {createRepositoryFactAttributor} from '../extractor.js';
import {finalCodeGraphFactBatches} from '../fact/budget.js';
import {
  type ProjectResolutionLookupKey,
  type ProjectResolutionReexportCandidate,
  PROJECT_INCREMENTAL_CLOSURE_MAX_FILES,
  PROJECT_INCREMENTAL_CLOSURE_MAX_SOURCE_BYTES,
} from '../incremental/closure.js';
import {assessCodeGraphIncrementalFactBytes, codeGraphIncrementalFactBatchesFitBudget} from '../incremental/work.js';
import {activeCachedFactPaths, cachedFactsMetadata, loadCachedFacts} from './materialization.js';
import {codeGraphInventorySha256Hex} from '../inventory/identity.js';
import type {IncrementalOverlayPreassessment} from './types.js';
import type {CodeGraphLanguagePackRegistryShape} from '../languages/registry.js';
import type {CodeGraphWorkspace} from '../languages/types.js';
import type {CodeGraphLayout} from '../layout.js';
import {compareCodeUnits} from '../ordering.js';
import {
  type CodeGraphReusableReexport,
  type CodeGraphReusableReexportSeed,
  type CodeGraphStoreShape,
} from '../store.js';
import {CODE_GRAPH_RESOLUTION_PASS_MAXIMUM} from '../store/resolution.js';
import {
  planProjectResolutionCandidateScan,
  PROJECT_RESOLUTION_CANDIDATE_MAX_LOOKUP_KEYS,
  PROJECT_RESOLUTION_CANDIDATE_SCAN_PAGE_MAX_FACT_BYTES,
  resolveIndexedProjectResolutionCandidateClosure,
  scanProjectResolutionCandidateClosure,
  type ProjectResolutionCandidateClosure,
  type ProjectResolutionCandidateIndex,
  type ProjectResolutionCandidateScanPlan,
  type ProjectResolutionCandidateSpill,
  type ProjectResolutionCandidateSpillError,
  type ProjectResolutionReexportKeys,
} from '../store/resolution/candidate_closure.js';
import type {
  CodeGraphFileFacts,
  CodeGraphEdge,
  CodeGraphInventoryFile,
  CodeGraphOverlayFallbackBoundary,
  CodeGraphReference,
} from '../types.js';
import {createWorkspaceAttributor} from '../workspace.js';
import {
  classifyWorkspaceTransition,
  type WorkspaceTransition,
  type WorkspaceTransitionFile,
} from '../workspace/transition.js';
import {
  sameWorkspaceInventoryFile,
  workspaceMembershipEvidence,
  workspaceTransitionFileEvidence,
} from '../workspace/compatibility.js';
import type {CodeGraphMembershipCandidateWork} from '../incremental/work.js';
import * as EffectString from 'effect/String';
import * as Effect2 from 'effect';

export const assessResolutionCandidateIncrementalClosure = Effect.fn(
  'codeGraph.assessResolutionCandidateIncrementalClosure',
)(function* (input: {
  readonly baseAttributionContext?: {
    readonly files: readonly CodeGraphInventoryFile[];
    readonly workspace: CodeGraphWorkspace;
  };
  readonly baseFileSetFingerprint: string;
  readonly baseFiles: readonly CodeGraphInventoryFile[];
  /**
   * Snapshot that owns persisted evidence for exactly `baseFiles` and
   * `committedWorkspace`, with the extractor set that loads their cached
   * facts. Only set when base facts are attributed in that same context;
   * file-set and workspace transitions re-attribute and scan.
   */
  readonly resolutionEvidenceOwner?: CodeGraphResolutionEvidenceOwner;
  readonly candidateReexports: readonly ProjectResolutionReexportCandidate[];
  readonly committedWorkspace: CodeGraphWorkspace;
  readonly currentChangedFiles: readonly CodeGraphInventoryFile[];
  readonly currentFiles: readonly CodeGraphInventoryFile[];
  readonly currentWorkspace: CodeGraphWorkspace;
  readonly deletedPaths?: readonly string[];
  readonly initialLookupKeys: readonly ProjectResolutionLookupKey[];
  readonly languagePacks: CodeGraphLanguagePackRegistryShape;
  readonly layout: CodeGraphLayout;
  readonly projectCount: number;
  /** Declared-project closure already selected for this update. */
  readonly requiredFiles?: readonly CodeGraphInventoryFile[];
  readonly store: CodeGraphStoreShape;
}) {
  const owner = input.resolutionEvidenceOwner;
  const evidence =
    owner === undefined || input.baseAttributionContext !== undefined
      ? undefined
      : {
          context: resolutionCandidateIndexContext(input.baseFiles, input.committedWorkspace, owner.extractorSet),
          snapshotId: owner.snapshotId,
        };
  const indexState =
    evidence === undefined || input.store.resolutionCandidateIndex === undefined
      ? undefined
      : yield* input.store.resolutionCandidateIndex(input.layout.databasePath, evidence.snapshotId, evidence.context);
  const scan =
    (indexState?.state === 'indexed'
      ? yield* indexedResolutionCandidateClosure(input, evidence!, indexState.reexports, indexState.degradedPaths)
      : undefined) ??
    (yield* scannedResolutionCandidateClosure(
      input,
      indexState === undefined || indexState.state === 'unavailable' ? undefined : evidence,
    ));
  if (scan.mode === 'fallback') return scan;

  const selectedPaths = new Set([
    ...scan.paths,
    ...EffectArray.map(input.currentChangedFiles, file => file.path),
    ...EffectArray.map(input.requiredFiles ?? [], file => file.path),
  ]);
  const stagedAliasIdentities = new Set(
    EffectArray.flatMap(
      [
        ...EffectArrayPipe(scan.reexports, __effectArrayValues =>
          EffectArray.filter(
            __effectArrayValues,
            (reexport, __effectArrayIndex) =>
              __effectArrayIndex in __effectArrayValues && selectedPaths.has(reexport.sourcePath),
          ),
        ),
        ...input.candidateReexports,
      ],
      reexport => EffectArray.map(reexport.aliases, alias => `${alias.resolutionDomain}\0${alias.key}`),
    ),
  );
  if (
    EffectArray.some([...scan.directAliasSymbolConflictIdentities], identity => stagedAliasIdentities.has(identity))
  ) {
    return {mode: 'fallback', reason: 'project-closure-incomplete'} satisfies IncrementalOverlayPreassessment;
  }

  const currentByPath = new Map(EffectArray.map(input.currentFiles, file => [file.path, file]));
  const selectedFiles = EffectArray.filter(
    EffectArray.map([...selectedPaths].sort(compareCodeUnits), path => currentByPath.get(path)),
    (file): file is CodeGraphInventoryFile => file !== undefined,
  );
  if (selectedFiles.length !== selectedPaths.size) {
    return {mode: 'fallback', reason: 'cache-incomplete'} satisfies IncrementalOverlayPreassessment;
  }
  return yield* assessSelectedResolutionCandidateClosure({...input, scan, selectedFiles});
});

type ResolutionCandidateSelection = Extract<ProjectResolutionCandidateClosure, {readonly mode: 'eligible'}> & {
  readonly resolutionEvidenceFiles?: number;
};

interface ResolutionCandidateEvidenceIdentity {
  readonly context: string;
  readonly snapshotId: string;
}

type ResolutionCandidateDiscovery =
  ResolutionCandidateSelection | Extract<IncrementalOverlayPreassessment, {readonly mode: 'fallback'}>;

interface ResolutionCandidateDiscoveryInput {
  readonly baseAttributionContext?: {
    readonly files: readonly CodeGraphInventoryFile[];
    readonly workspace: CodeGraphWorkspace;
  };
  readonly baseFiles: readonly CodeGraphInventoryFile[];
  readonly candidateReexports: readonly ProjectResolutionReexportCandidate[];
  readonly committedWorkspace: CodeGraphWorkspace;
  readonly currentChangedFiles: readonly CodeGraphInventoryFile[];
  readonly initialLookupKeys: readonly ProjectResolutionLookupKey[];
  readonly languagePacks: CodeGraphLanguagePackRegistryShape;
  readonly layout: CodeGraphLayout;
  readonly store: CodeGraphStoreShape;
}

/**
 * Resolve from persisted evidence; `undefined` sends the caller to a fresh
 * scan. That happens when the evidence vanished before the lookup, or when a
 * path that was served degraded at collection time has active facts now: its
 * references, reexports and symbols can differ from the recorded ones, and
 * the fresh scan records evidence from the current facts.
 */
const indexedResolutionCandidateClosure = Effect.fn('codeGraph.indexedResolutionCandidateClosure')(function* (
  input: ResolutionCandidateDiscoveryInput,
  evidence: ResolutionCandidateEvidenceIdentity,
  reexports: readonly ProjectResolutionReexportKeys[],
  degradedPaths: readonly string[],
) {
  const {matchResolutionCandidateIndex} = input.store;
  if (matchResolutionCandidateIndex === undefined) return undefined;
  if (degradedPaths.length > 0) {
    const degraded = new Set(degradedPaths);
    const degradedFiles = EffectArray.filter(input.baseFiles, file => degraded.has(file.path));
    if (degradedFiles.length !== degraded.size) return undefined;
    const active = yield* activeCachedFactPaths(
      input.store,
      input.layout.databasePath,
      degradedFiles,
      input.languagePacks,
    );
    if (active.size > 0) return undefined;
  }
  const closure = yield* resolveIndexedProjectResolutionCandidateClosure({
    additionalReexports: input.candidateReexports,
    initialLookupKeys: input.initialLookupKeys,
    lookup: query =>
      matchResolutionCandidateIndex(input.layout.databasePath, evidence.snapshotId, evidence.context, query),
    maximumSelectedFiles: PROJECT_INCREMENTAL_CLOSURE_MAX_FILES,
    reexports,
  });
  // Evidence that disappeared between the receipt and the lookup is not a closure result.
  if (closure.mode === 'fallback' && closure.reason === 'cache-incomplete') return undefined;
  return closure.mode === 'fallback'
    ? resolutionCandidateScanFallback(closure, input.currentChangedFiles.length)
    : (closure satisfies ResolutionCandidateDiscovery);
});

/**
 * Decode every committed file's cached facts once, bounded per page. Full
 * projection buffers spill to a scoped temporary file when a file system is
 * available, so memory stays at the fixed projection ceiling whatever the
 * repository size; without one, the aggregate in-memory caps apply. With a
 * ready owner the collected evidence is recorded, so later edits against the
 * same base read only the affected evidence.
 */
const scannedResolutionCandidateClosure = Effect.fn('codeGraph.scannedResolutionCandidateClosure')(function* (
  input: ResolutionCandidateDiscoveryInput,
  evidence: ResolutionCandidateEvidenceIdentity | undefined,
) {
  const changedFiles = input.currentChangedFiles.length;
  const recordable = evidence !== undefined && input.store.recordResolutionCandidateIndex !== undefined;
  const metadata = yield* cachedFactsMetadata(
    input.store,
    input.layout.databasePath,
    input.baseFiles,
    input.languagePacks,
  );
  if (metadata.files !== input.baseFiles.length || metadata.bytesByPath.size !== input.baseFiles.length) {
    return {mode: 'fallback', reason: 'cache-incomplete'} satisfies IncrementalOverlayPreassessment;
  }
  const plan = planProjectResolutionCandidateScan({bytesByPath: metadata.bytesByPath, files: input.baseFiles});
  if (plan.mode === 'fallback') return resolutionCandidateScanFallback(plan, changedFiles);

  const attributeBaseFacts = createFactsAttributor(
    input.baseAttributionContext?.files ?? input.baseFiles,
    input.baseAttributionContext?.workspace ?? input.committedWorkspace,
  );
  return yield* Effect.scoped(
    Effect.gen(function* () {
      const spill = yield* resolutionCandidateSpill(input.layout.databasePath);
      let collected: ProjectResolutionCandidateIndex | undefined;
      const scan = yield* scanProjectResolutionCandidateClosure({
        ...(spill === undefined ? {} : {spill}),
        additionalReexports: input.candidateReexports,
        initialLookupKeys: input.initialLookupKeys,
        maximumSelectedFiles: PROJECT_INCREMENTAL_CLOSURE_MAX_FILES,
        ...(recordable
          ? {
              onIndex: (index: ProjectResolutionCandidateIndex) => {
                collected = index;
              },
            }
          : {}),
        plan,
        loadPage: (files: readonly CodeGraphInventoryFile[]) =>
          loadCachedFacts(input.store, input.layout.databasePath, files, input.languagePacks).pipe(
            Effect.map(loaded => {
              const rawFacts = EffectArray.flatMap(files, file => {
                const facts = loaded.facts.get(file.path);
                return facts === undefined ? [] : [input.languagePacks.postprocessFile(file, facts)];
              });
              return {
                bytesByPath: loaded.bytesByPath,
                degradedPaths: loaded.degradedPaths,
                facts: new Map(EffectArray.map(attributeBaseFacts(rawFacts), facts => [facts.path, facts])),
              };
            }),
          ),
      });
      // The evidence is complete even when this edit's closure falls back. A
      // failed write only means the next edit scans again, so it never fails the
      // assessment that already has its answer.
      const recorded =
        collected !== undefined && evidence !== undefined
          ? yield* input.store.recordResolutionCandidateIndex!(
              input.layout.databasePath,
              evidence.snapshotId,
              evidence.context,
              collected,
            ).pipe(Effect.orElseSucceed(() => false))
          : false;
      if (scan.mode === 'fallback') return resolutionCandidateScanFallback(scan, changedFiles);
      // Recorded decoding belongs to the base, not to this delta's attribution context.
      return (
        recorded ? {...scan, resolutionEvidenceFiles: scan.scannedFiles, scannedFiles: 0} : scan
      ) satisfies ResolutionCandidateDiscovery;
    }),
  ).pipe(
    // Scratch storage is an optimization: its failure is an unknown closure, never a failed build.
    Effect.catchIf(isProjectionSpillError, () =>
      Effect.succeed({mode: 'fallback', reason: 'cache-incomplete'} satisfies IncrementalOverlayPreassessment),
    ),
  );
});

/**
 * Temporary append-only scratch file for spilled projection segments, removed
 * when the scan scope closes. It sits beside the graph database, on the same
 * disk-backed file system, so a memory-backed system temporary directory never
 * holds it. Without file system services the scan keeps every record in memory
 * under the aggregate caps.
 */
export const resolutionCandidateSpill = Effect.fn('codeGraph.resolutionCandidateSpill')(function* (
  databasePath: string,
) {
  const fileSystem = yield* Effect.serviceOption(FileSystem.FileSystem);
  const paths = yield* Effect.serviceOption(Path.Path);
  if (Option.isNone(fileSystem) || Option.isNone(paths)) return undefined;
  const fs = fileSystem.value;
  const spillError = (cause: unknown): ProjectResolutionCandidateSpillError => ({
    _tag: 'ProjectResolutionCandidateSpillError',
    cause,
  });
  const directory = paths.value.dirname(databasePath);
  yield* removeAbandonedResolutionCandidateSpills(fs, paths.value, directory);
  const opened = yield* Effect.result(
    Effect.gen(function* () {
      const path = yield* fs.makeTempFileScoped({directory, prefix: RESOLUTION_CANDIDATE_SPILL_PREFIX});
      return yield* fs.open(path, {flag: 'w+'});
    }),
  );
  if (Result.isFailure(opened)) return undefined;
  const file = opened.success;
  let size = 0;
  return {
    append: (bytes: Uint8Array) =>
      Effect.suspend(() => {
        const offset = size;
        size += bytes.byteLength;
        return file.writeAll(bytes).pipe(Effect.as(offset), Effect.mapError(spillError));
      }),
    read: (buffer: Uint8Array, position: number) =>
      file.read(buffer, {position: BigInt(position)}).pipe(Effect.mapError(spillError)),
  } satisfies ProjectResolutionCandidateSpill;
});

const RESOLUTION_CANDIDATE_SPILL_PREFIX = 'resolution-candidate-spill-';
/** A scan finishes in minutes, so an older spill directory belongs to a process that died before its scope closed. */
const RESOLUTION_CANDIDATE_SPILL_ABANDONED_MILLISECONDS = 24 * 60 * 60 * 1_000;

/** Best-effort removal of spill directories left by a crashed scan; never fails the caller. */
const removeAbandonedResolutionCandidateSpills = Effect.fn('codeGraph.removeAbandonedResolutionCandidateSpills')(
  function* (fs: FileSystem.FileSystem, path: Path.Path, directory: string) {
    const now = yield* Clock.currentTimeMillis;
    const entries = yield* fs.readDirectory(directory).pipe(Effect.orElseSucceed((): readonly string[] => []));
    for (const entry of entries) {
      if (!EffectString.startsWith(RESOLUTION_CANDIDATE_SPILL_PREFIX)(entry)) continue;
      const candidate = path.join(directory, entry);
      const info = yield* fs.stat(candidate).pipe(Effect.option);
      if (Option.isNone(info) || info.value.type !== 'Directory') continue;
      const modified = Option.map(info.value.mtime, value => value.getTime());
      if (Option.isNone(modified) || now - modified.value < RESOLUTION_CANDIDATE_SPILL_ABANDONED_MILLISECONDS) continue;
      yield* fs.remove(candidate, {recursive: true}).pipe(Effect.ignore);
    }
  },
);

function isProjectionSpillError(error: unknown): error is ProjectResolutionCandidateSpillError {
  return Predicate.isTagged(error, 'ProjectResolutionCandidateSpillError');
}

export interface CodeGraphResolutionEvidenceOwner {
  /** Extractor set of the base paths; callers have already validated it for this inventory. */
  readonly extractorSet: string;
  readonly snapshotId: string;
}

/** Exact inputs of base-fact attribution: cached facts per content, inventory, workspace and packs. */
function resolutionCandidateIndexContext(
  files: readonly CodeGraphInventoryFile[],
  workspace: CodeGraphWorkspace,
  extractorSet: string,
): string {
  return codeGraphInventorySha256Hex(
    `resolution-candidate-index-v2\n${extractorSet}\n${workspace.fingerprint}\n`,
    files,
    file => `${file.path}\0${file.language}\0${file.mode}\0${file.contentHash}\0${file.content === undefined ? 0 : 1}`,
  );
}

/** Complete two-version evidence with a narrow, metadata-certified inert tail. */
export const assessWorkspaceTransitionIncrementalClosure = Effect.fn(
  'codeGraph.assessWorkspaceTransitionIncrementalClosure',
)(function* (input: {
  readonly baseFileSetFingerprint: string;
  readonly baseFiles: readonly CodeGraphInventoryFile[];
  readonly committedWorkspace: CodeGraphWorkspace;
  readonly currentChangedFiles: readonly CodeGraphInventoryFile[];
  readonly currentFiles: readonly CodeGraphInventoryFile[];
  readonly currentWorkspace: CodeGraphWorkspace;
  readonly languagePacks: CodeGraphLanguagePackRegistryShape;
  readonly layout: CodeGraphLayout;
  readonly store: CodeGraphStoreShape;
}) {
  const evidence = workspaceMembershipEvidence({...input, baseWorkspace: input.committedWorkspace});
  if (!evidence) return {mode: 'fallback', reason: 'workspace-changed'} as const;
  const baseByPath = new Map(EffectArray.map(input.baseFiles, file => [file.path, file]));
  const currentByPath = new Map(EffectArray.map(input.currentFiles, file => [file.path, file]));
  const deletedPaths = EffectArray.map(
    EffectArray.filter(input.baseFiles, file => !currentByPath.has(file.path)),
    file => file.path,
  );
  if (
    new Set([...EffectArray.map(input.currentChangedFiles, file => file.path), ...deletedPaths]).size >
    PROJECT_INCREMENTAL_CLOSURE_MAX_FILES
  )
    return {mode: 'fallback', reason: 'project-closure-unbounded'} as const;
  const [baseMetadata, currentMetadata] = yield* Effect.all(
    [
      cachedFactsMetadata(input.store, input.layout.databasePath, input.baseFiles, input.languagePacks),
      cachedFactsMetadata(input.store, input.layout.databasePath, input.currentFiles, input.languagePacks),
    ],
    {concurrency: 1},
  );
  for (const [files, metadata] of [
    [input.baseFiles, baseMetadata],
    [input.currentFiles, currentMetadata],
  ] as const) {
    if (metadata.files !== files.length || metadata.bytesByPath.size !== files.length)
      return {mode: 'fallback', reason: 'cache-incomplete'} as const;
    const completePlan = planProjectResolutionCandidateScan({files, bytesByPath: metadata.bytesByPath});
    if (completePlan.mode === 'fallback')
      return resolutionCandidateScanFallback(completePlan, input.currentChangedFiles.length);
    for (const bytes of metadata.bytesByPath.values()) {
      if (assessCodeGraphIncrementalFactBytes({aggregateBytes: bytes, factBytes: [bytes]}).mode !== 'eligible')
        return {mode: 'fallback', reason: 'project-closure-unbounded'} as const;
    }
  }
  const unionFiles = EffectArray.map(
    [...new Set([...baseByPath.keys(), ...currentByPath.keys()])].sort(compareCodeUnits),
    path => baseByPath.get(path) ?? currentByPath.get(path)!,
  );
  const distinctCurrent = (path: string) => {
    const before = baseByPath.get(path);
    const after = currentByPath.get(path);
    return after !== undefined && (before === undefined || !sameWorkspaceInventoryFile(before, after));
  };
  const bytesByPath = new Map(
    EffectArray.map(unionFiles, file => [
      file.path,
      (baseMetadata.bytesByPath.get(file.path) ?? 0) +
        (distinctCurrent(file.path) ? currentMetadata.bytesByPath.get(file.path)! : 0),
    ]),
  );
  // Admit the full union before omitting any certified reference-free facts.
  const completePlan = planProjectResolutionCandidateScan({files: unionFiles, bytesByPath});
  if (completePlan.mode === 'fallback')
    return resolutionCandidateScanFallback(completePlan, input.currentChangedFiles.length);
  const scannedFiles = EffectArray.filter(unionFiles, file => !evidence.omittedPaths.has(file.path));
  if (
    EffectArray.some(
      scannedFiles,
      file => bytesByPath.get(file.path)! > PROJECT_RESOLUTION_CANDIDATE_SCAN_PAGE_MAX_FACT_BYTES,
    )
  )
    return {mode: 'fallback', reason: 'project-closure-unbounded'} as const;
  const plan = planProjectResolutionCandidateScan({files: scannedFiles, bytesByPath});
  if (plan.mode === 'fallback') return resolutionCandidateScanFallback(plan, input.currentChangedFiles.length);
  const oldEvidence = new Map<string, WorkspaceTransitionFile>();
  const newEvidence = new Map<string, WorkspaceTransitionFile>();
  for (const path of evidence.omittedPaths) {
    oldEvidence.set(
      path,
      workspaceTransitionFileEvidence(baseByPath.get(path)!, undefined, evidence.basePackageNames.get(path)!)!,
    );
    newEvidence.set(
      path,
      workspaceTransitionFileEvidence(currentByPath.get(path)!, undefined, evidence.currentPackageNames.get(path)!)!,
    );
  }
  const attributeBase = createFactsAttributor(input.baseFiles, input.committedWorkspace);
  const attributeCurrent = createFactsAttributor(input.currentFiles, input.currentWorkspace);
  const requiredPaths = new Set([...EffectArray.map(input.currentChangedFiles, file => file.path), ...deletedPaths]);
  const lookupKeys = new Map<string, ProjectResolutionLookupKey>();
  let evidenceComplete = true;
  let rawBaseFiles = 0;
  let rawCurrentFiles = 0;
  let rawBaseBytes = 0;
  let rawCurrentBytes = 0;
  let transition: WorkspaceTransition | undefined;
  const empty = (path: string): CodeGraphFileFacts => ({path, diagnostics: [], edges: [], symbols: [], references: []});
  const scan = yield* scanProjectResolutionCandidateClosure({
    initialLookupKeys: [],
    maximumSelectedFiles: PROJECT_INCREMENTAL_CLOSURE_MAX_FILES,
    plan,
    finalizeLookupKeys: () => {
      if (!evidenceComplete) return [];
      transition = classifyWorkspaceTransition({
        base: {
          workspace: input.committedWorkspace,
          files: [...oldEvidence.values()],
          inventoryComplete: oldEvidence.size === input.baseFiles.length,
        },
        current: {
          workspace: input.currentWorkspace,
          files: [...newEvidence.values()],
          inventoryComplete: newEvidence.size === input.currentFiles.length,
        },
        resolverExtractorContextUnchanged: true,
      });
      if (transition.mode === 'eligible') {
        for (const path of [...transition.baseAffectedPaths, ...transition.currentAffectedPaths])
          requiredPaths.add(path);
      }
      return [...lookupKeys.values()];
    },
    loadPage: files =>
      Effect.gen(function* () {
        const beforeFiles = EffectArray.flatMap(files, file =>
          baseByPath.has(file.path) ? [baseByPath.get(file.path)!] : [],
        );
        const afterFiles = EffectArray.flatMap(files, file =>
          distinctCurrent(file.path) ? [currentByPath.get(file.path)!] : [],
        );
        const [before, after] = yield* Effect.all(
          [
            loadCachedFacts(input.store, input.layout.databasePath, beforeFiles, input.languagePacks),
            loadCachedFacts(input.store, input.layout.databasePath, afterFiles, input.languagePacks),
          ],
          {concurrency: 1},
        );
        rawBaseFiles += before.facts.size;
        rawCurrentFiles += after.facts.size;
        rawBaseBytes += before.bytes;
        rawCurrentBytes += after.bytes;
        const previousFacts = new Map<string, CodeGraphFileFacts>();
        const facts = new Map<string, CodeGraphFileFacts>();
        const actualBytes = new Map<string, number>();
        for (const file of files) {
          const oldFile = baseByPath.get(file.path);
          const newFile = currentByPath.get(file.path);
          const oldRaw = before.facts.get(file.path);
          const newRaw = distinctCurrent(file.path) ? after.facts.get(file.path) : oldRaw;
          if ((oldFile && !oldRaw) || (newFile && !newRaw)) continue;
          const oldFacts = oldFile
            ? attributeBase([input.languagePacks.postprocessFile(oldFile, oldRaw!)])[0]
            : empty(file.path);
          const newFacts = newFile
            ? attributeCurrent([input.languagePacks.postprocessFile(newFile, newRaw!)])[0]
            : empty(file.path);
          const oldProof = oldFile
            ? workspaceTransitionFileEvidence(oldFile, oldFacts, evidence.basePackageNames.get(file.path)!)
            : undefined;
          const newProof = newFile
            ? workspaceTransitionFileEvidence(newFile, newFacts, evidence.currentPackageNames.get(file.path)!)
            : undefined;
          if (oldFile && oldProof) oldEvidence.set(file.path, oldProof);
          if (newFile && newProof) newEvidence.set(file.path, newProof);
          if ((oldFile && !oldProof) || (newFile && !newProof)) evidenceComplete = false;
          if (
            EffectArray.some(
              [...(oldFacts.references ?? []), ...(newFacts.references ?? [])],
              reference =>
                isStaticReexportReference(reference) &&
                (reference.resolutionDomain !== 'typescript' ||
                  EffectArray.some(
                    [...reference.lookupTiers.flat(), ...(reference.aliasLookupKeys ?? [])],
                    key => parseTypeScriptPathNameLookupKey(key).length !== 1,
                  )),
            )
          )
            evidenceComplete = false;
          const changedSymbols = JSON.stringify(oldFacts.symbols) !== JSON.stringify(newFacts.symbols);
          const changedReferences =
            JSON.stringify(oldFacts.references ?? []) !== JSON.stringify(newFacts.references ?? []);
          if (changedSymbols || changedReferences) {
            requiredPaths.add(file.path);
            for (const side of [oldFacts, newFacts]) {
              for (const symbol of side.symbols)
                for (const key of symbol.lookupKeys ?? []) {
                  const value = {key, resolutionDomain: lookupKeyDomain(key, symbol.resolutionDomain)};
                  if (lookupKeys.size <= PROJECT_RESOLUTION_CANDIDATE_MAX_LOOKUP_KEYS)
                    lookupKeys.set(`${value.resolutionDomain}\0${key}`, value);
                }
              for (const reference of side.references ?? [])
                for (const key of reference.aliasLookupKeys ?? []) {
                  if (lookupKeys.size <= PROJECT_RESOLUTION_CANDIDATE_MAX_LOOKUP_KEYS)
                    lookupKeys.set(`${reference.resolutionDomain}\0${key}`, {
                      key,
                      resolutionDomain: reference.resolutionDomain,
                    });
                }
            }
          }
          if (oldFile) previousFacts.set(file.path, oldFacts);
          facts.set(file.path, newFacts);
          actualBytes.set(
            file.path,
            (before.bytesByPath.get(file.path) ?? 0) + (after.bytesByPath.get(file.path) ?? 0),
          );
        }
        return {facts, previousFacts, bytesByPath: actualBytes};
      }),
  });
  if (scan.mode === 'fallback') return resolutionCandidateScanFallback(scan, input.currentChangedFiles.length);
  if (!evidenceComplete || transition?.mode !== 'eligible')
    return {mode: 'fallback', reason: 'workspace-changed'} as const;
  for (const path of scan.paths) requiredPaths.add(path);
  if (requiredPaths.size > PROJECT_INCREMENTAL_CLOSURE_MAX_FILES)
    return {mode: 'fallback', reason: 'project-closure-unbounded'} as const;
  let sourceBytes = 0;
  for (const path of requiredPaths) {
    if (!currentByPath.has(path) && !deletedPaths.includes(path))
      return {mode: 'fallback', reason: 'cache-incomplete'} as const;
    sourceBytes += Math.max(baseByPath.get(path)?.size ?? 0, currentByPath.get(path)?.size ?? 0);
  }
  if (sourceBytes > PROJECT_INCREMENTAL_CLOSURE_MAX_SOURCE_BYTES)
    return {mode: 'fallback', reason: 'project-closure-unbounded'} as const;
  const selectedFiles = EffectArray.flatMap([...requiredPaths].sort(compareCodeUnits), path =>
    currentByPath.has(path) ? [currentByPath.get(path)!] : [],
  );
  const candidateWork: CodeGraphMembershipCandidateWork = {
    metadataFiles: unionFiles.length,
    metadataFactBytes: completePlan.factBytes,
    omittedFiles: evidence.omittedPaths.size,
    omittedFactBytes: completePlan.factBytes - plan.factBytes,
    rawBaseFiles,
    rawCurrentFiles,
    rawBaseBytes,
    rawCurrentBytes,
    selectedReloadFiles: selectedFiles.length,
    selectedReloadBytes: EffectArray.reduce(
      selectedFiles,
      0,
      (sum, file) => sum + currentMetadata.bytesByPath.get(file.path)!,
    ),
    projectionObservations: scan.projectionObservations ?? 0,
    projectionObservedKeyBytes: scan.projectionObservedKeyBytes ?? 0,
  };
  return yield* assessSelectedResolutionCandidateClosure({
    ...input,
    deletedPaths,
    selectedFiles,
    scan,
    candidateWork,
    projectCount: new Set([...transition.baseProjectClosureIds, ...transition.currentProjectClosureIds]).size,
  });
});

const assessSelectedResolutionCandidateClosure = Effect.fn('codeGraph.assessSelectedResolutionCandidateClosure')(
  function* (input: {
    readonly baseFileSetFingerprint: string;
    readonly changedFiles?: number;
    readonly candidateWork?: CodeGraphMembershipCandidateWork;
    readonly committedWorkspace: CodeGraphWorkspace;
    readonly currentChangedFiles: readonly CodeGraphInventoryFile[];
    readonly currentFiles: readonly CodeGraphInventoryFile[];
    readonly currentWorkspace: CodeGraphWorkspace;
    readonly deletedPaths?: readonly string[];
    readonly languagePacks: CodeGraphLanguagePackRegistryShape;
    readonly layout: CodeGraphLayout;
    readonly projectCount: number;
    readonly scan: ResolutionCandidateSelection;
    readonly selectedFiles: readonly CodeGraphInventoryFile[];
    readonly store: CodeGraphStoreShape;
  }) {
    const changedFiles = input.currentChangedFiles.length;
    if (input.selectedFiles.length > PROJECT_INCREMENTAL_CLOSURE_MAX_FILES) {
      return projectClosureBoundFallback(
        changedFiles,
        {metric: 'candidate-selected-files', stage: 'resolution-candidate-rewrite'},
        input.selectedFiles.length,
        PROJECT_INCREMENTAL_CLOSURE_MAX_FILES,
      );
    }
    const sourceBytes = EffectArray.reduce(input.selectedFiles, 0, (total, file) => total + file.size);
    if (sourceBytes > PROJECT_INCREMENTAL_CLOSURE_MAX_SOURCE_BYTES) {
      return projectClosureBoundFallback(
        changedFiles,
        {metric: 'source-bytes', stage: 'resolution-candidate-rewrite'},
        sourceBytes,
        PROJECT_INCREMENTAL_CLOSURE_MAX_SOURCE_BYTES,
      );
    }
    const metadata = yield* cachedFactsMetadata(
      input.store,
      input.layout.databasePath,
      input.selectedFiles,
      input.languagePacks,
    );
    if (metadata.files !== input.selectedFiles.length || metadata.bytesByPath.size !== input.selectedFiles.length) {
      return {mode: 'fallback', reason: 'cache-incomplete'} satisfies IncrementalOverlayPreassessment;
    }
    const metadataBudget = assessCodeGraphIncrementalFactBytes({
      aggregateBytes: metadata.bytes,
      factBytes: metadata.bytesByPath.values(),
    });
    if (metadataBudget.mode === 'invalid') {
      return {mode: 'fallback', reason: 'cache-incomplete'} satisfies IncrementalOverlayPreassessment;
    }
    if (metadataBudget.mode === 'exceeded') {
      return projectClosureBoundFallback(
        changedFiles,
        {metric: 'cached-fact-bytes', stage: 'resolution-candidate-rewrite'},
        metadataBudget.observedAtDecision,
        metadataBudget.limit,
      );
    }
    const loaded = yield* loadCachedFacts(
      input.store,
      input.layout.databasePath,
      input.selectedFiles,
      input.languagePacks,
    );
    if (EffectArray.some(input.selectedFiles, file => !loaded.facts.has(file.path))) {
      return {mode: 'fallback', reason: 'cache-incomplete'} satisfies IncrementalOverlayPreassessment;
    }
    const rawFacts = EffectArray.map(input.selectedFiles, file =>
      input.languagePacks.postprocessFile(file, loaded.facts.get(file.path)!),
    );
    const attributedFacts = createFactsAttributor(input.currentFiles, input.currentWorkspace)(rawFacts);
    const facts = enrichResolutionCandidateFacts(
      attributedFacts,
      input.scan.affectedAliasLookupIdentities,
      input.scan.reexports,
      input.scan.directAliasSymbolConflictIdentities,
      new Set(EffectArray.map(input.selectedFiles, file => file.path)),
    );
    if (facts === undefined) {
      return {mode: 'fallback', reason: 'project-closure-incomplete'} satisfies IncrementalOverlayPreassessment;
    }
    const deletionOnly = facts.length === 0 && (input.deletedPaths?.length ?? 0) > 0;
    if (!deletionOnly && !codeGraphIncrementalFactBatchesFitBudget(finalCodeGraphFactBatches(facts))) {
      return {mode: 'fallback', reason: 'fact-budget-expanded'} satisfies IncrementalOverlayPreassessment;
    }
    return {
      baseFileSetFingerprint: input.baseFileSetFingerprint,
      closureProjects: input.projectCount,
      committedWorkspace: input.committedWorkspace,
      ...(input.deletedPaths === undefined ? {} : {deletedPaths: input.deletedPaths}),
      facts,
      files: input.selectedFiles,
      mode: 'compatible',
      proportionalWork: {
        ...(input.candidateWork ? {membershipCandidate: input.candidateWork} : {}),
        attributionContextFiles: input.scan.scannedFiles,
        ...(input.scan.resolutionEvidenceFiles === undefined
          ? {}
          : {resolutionEvidenceFiles: input.scan.resolutionEvidenceFiles}),
        baseFactsLoaded: input.selectedFiles.length,
        inventoryFilesInspected: input.currentFiles.length,
        probedDependencyPaths: 0,
      },
      resolutionClosure: 'project',
    } satisfies IncrementalOverlayPreassessment;
  },
);

function createFactsAttributor(
  files: readonly CodeGraphInventoryFile[],
  workspace: CodeGraphWorkspace,
): (facts: readonly CodeGraphFileFacts[]) => readonly CodeGraphFileFacts[] {
  const attributeRepository = createRepositoryFactAttributor(files);
  const attributeWorkspace = createWorkspaceAttributor(workspace);
  return facts => attributeWorkspace(attributeRepository(facts));
}

function resolutionCandidateScanFallback(
  fallback: Extract<
    ProjectResolutionCandidateClosure | ProjectResolutionCandidateScanPlan,
    {readonly mode: 'fallback'}
  >,
  changedFiles: number,
): Extract<IncrementalOverlayPreassessment, {readonly mode: 'fallback'}> {
  if (fallback.reason === 'cache-incomplete') return {mode: 'fallback', reason: 'cache-incomplete'};
  return projectClosureBoundFallback(
    changedFiles,
    {metric: fallback.detail, stage: 'resolution-candidate-scan'},
    fallback.observed,
    fallback.limit,
  );
}

type FallbackBoundaryKind = CodeGraphOverlayFallbackBoundary extends infer Boundary
  ? Boundary extends CodeGraphOverlayFallbackBoundary
    ? Pick<Boundary, 'metric' | 'stage'>
    : never
  : never;

function projectClosureBoundFallback(
  changedFiles: number,
  boundary: FallbackBoundaryKind,
  observedAtDecision: number,
  limit: number,
): Extract<IncrementalOverlayPreassessment, {readonly mode: 'fallback'}> {
  return {
    fallbackBoundary: {changedFiles, limit, observedAtDecision, ...boundary},
    mode: 'fallback',
    reason: 'project-closure-unbounded',
  };
}

export function reusableReexportSeeds(facts: readonly CodeGraphFileFacts[]): readonly CodeGraphReusableReexportSeed[] {
  const seeds = EffectArray.flatMap(facts, file =>
    EffectArray.flatMap(file.references ?? [], reference =>
      reference.resolutionDomain === 'typescript' && isPersistedReexportEnrichableRelation(reference.relation)
        ? EffectArray.flatMap(reference.lookupTiers, tier =>
            EffectArray.flatMap(tier, (__effectFlatMapValue, __effectFlatMapIndex) =>
              __effectFlatMapIndex in tier ? parseTypeScriptPathNameLookupKey(__effectFlatMapValue) : [],
            ),
          )
        : [],
    ),
  );
  return uniqueByKey(seeds, seed => `${seed.path}\0${seed.name}`);
}

/**
 * Resolve selected consumers against CURRENT effective reexport provenance
 * before persisted-delta staging. Delta publishes aliases iteratively, so
 * allowing a selected consumer to see a newly staged alias only after its
 * earlier tiers were deleted would diverge from full materialization.
 */
function enrichResolutionCandidateFacts(
  facts: readonly CodeGraphFileFacts[],
  affectedAliasLookupIdentities: ReadonlySet<string>,
  baseReexports: readonly ProjectResolutionReexportKeys[],
  directAliasSymbolConflictIdentities: ReadonlySet<string>,
  selectedPaths: ReadonlySet<string>,
): readonly CodeGraphFileFacts[] | undefined {
  const currentReferences = EffectArray.filter(
    EffectArray.flatMap(facts, file => file.references ?? []),
    isStaticReexportReference,
  );
  if (EffectArray.some(currentReferences, reference => reference.resolutionDomain !== 'typescript')) return undefined;
  const currentReexports = EffectArray.map(currentReferences, reexportKeysFromReference);
  const stagedAliasLookupIdentities = new Set(
    EffectArray.flatMap(currentReexports, reexport =>
      EffectArray.map(reexport.aliases, alias => `${alias.resolutionDomain}\0${alias.key}`),
    ),
  );
  const safetyAliasIdentities = new Set([...affectedAliasLookupIdentities, ...stagedAliasLookupIdentities]);
  if (
    EffectArray.some(facts, file =>
      EffectArray.some(file.symbols, symbol =>
        EffectArray.some(symbol.lookupKeys ?? [], key =>
          safetyAliasIdentities.has(`${lookupKeyDomain(key, symbol.resolutionDomain)}\0${key}`),
        ),
      ),
    )
  ) {
    return undefined;
  }
  const retainedBase = EffectArray.filter(
    baseReexports,
    (reexport, __effectArrayIndex) =>
      __effectArrayIndex in baseReexports &&
      !selectedPaths.has(reexport.sourcePath) &&
      EffectArray.every(
        [...reexport.aliases, ...reexport.candidates],
        value => value.resolutionDomain === 'typescript',
      ),
  );
  if (
    assessResolutionCandidateReexportSafety({
      directAliasSymbolConflictIdentities,
      reexports: [...retainedBase, ...currentReexports],
      safetyAliasLookupIdentities: safetyAliasIdentities,
      stagedAliasLookupIdentities,
    }).mode === 'fallback'
  ) {
    return undefined;
  }
  const effective = boundedReusableReexportsFromKeys([...retainedBase, ...currentReexports]);
  return effective === undefined ? undefined : enrichPersistedTypeScriptReexports(facts, effective);
}

function isStaticReexportReference(reference: CodeGraphReference): boolean {
  return reference.relation === 'reexports' && (reference.aliasLookupKeys?.length ?? 0) > 0;
}

function reexportKeysFromReference(reference: CodeGraphReference): ProjectResolutionReexportKeys {
  return {
    aliases: EffectArray.map(reference.aliasLookupKeys ?? [], key => ({key, resolutionDomain: 'typescript'})),
    candidates: EffectArray.flatMap(reference.lookupTiers, tier =>
      EffectArray.map(tier, key => ({key, resolutionDomain: reference.resolutionDomain})),
    ),
    sourcePath: reference.evidencePath,
  };
}

export type ResolutionCandidateReexportSafety =
  | {readonly mode: 'eligible'; readonly stagedDepthMaximum: number}
  | {
      readonly mode: 'fallback';
      readonly reason:
        | 'alias-cycle'
        | 'direct-symbol-conflict'
        | 'non-functional-alias'
        | 'staged-depth-unbounded'
        | 'unparseable-alias';
    };

export function assessResolutionCandidateReexportSafety(input: {
  readonly directAliasSymbolConflictIdentities: ReadonlySet<string>;
  readonly reexports: readonly ProjectResolutionReexportKeys[];
  readonly safetyAliasLookupIdentities: ReadonlySet<string>;
  readonly stagedAliasLookupIdentities: ReadonlySet<string>;
}): ResolutionCandidateReexportSafety {
  // A reexport describes the Cartesian relation from every alias to every
  // candidate, but safety needs only to distinguish one target from more than
  // one. Retaining that reduced state keeps broad malformed/ambiguous records
  // linear in their encoded keys instead of materializing aliases*candidates.
  const targetByAlias = new Map<string, string | undefined>();
  const rawIdentitiesByAlias = new Map<string, Set<string>>();
  const safetyAliases = new Set<string>();
  const stagedAliases = new Set<string>();
  for (const reexport of input.reexports) {
    const aliases = EffectArray.flatMap(reexport.aliases, alias =>
      EffectArray.map(parseTypeScriptPathNameLookupKey(alias.key), value => ({alias, value})),
    );
    const candidates = EffectArray.flatMap(reexport.candidates, candidate =>
      EffectArray.map(parseTypeScriptPathNameLookupKey(candidate.key), value => ({candidate, value})),
    );
    if (aliases.length === 0 || candidates.length === 0) {
      return {mode: 'fallback', reason: 'unparseable-alias'};
    }
    const candidateIdentities = new Set(
      EffectArray.map(candidates, ({candidate, value}) =>
        normalizedResolutionIdentity(candidate.resolutionDomain, value.path, value.name),
      ),
    );
    const candidateTarget = candidateIdentities.size === 1 ? candidateIdentities.values().next().value : undefined;
    for (const {alias, value} of aliases) {
      const aliasIdentity = normalizedResolutionIdentity(alias.resolutionDomain, value.path, value.name);
      const rawIdentity = `${alias.resolutionDomain}\0${alias.key}`;
      if (input.safetyAliasLookupIdentities.has(rawIdentity)) safetyAliases.add(aliasIdentity);
      if (input.stagedAliasLookupIdentities.has(rawIdentity)) stagedAliases.add(aliasIdentity);
      const rawIdentities = rawIdentitiesByAlias.get(aliasIdentity) ?? new Set<string>();
      rawIdentities.add(rawIdentity);
      rawIdentitiesByAlias.set(aliasIdentity, rawIdentities);
      if (!targetByAlias.has(aliasIdentity)) {
        targetByAlias.set(aliasIdentity, candidateTarget);
      } else if (targetByAlias.get(aliasIdentity) !== candidateTarget) {
        targetByAlias.set(aliasIdentity, undefined);
      }
    }
  }
  const completedDepth = new Map<string, number>();
  let stagedDepthMaximum = 0;
  for (const root of safetyAliases) {
    const path: string[] = [];
    const pathAliases = new Set<string>();
    let alias = root;
    let forwardDepth: number | undefined;
    while (forwardDepth === undefined) {
      const completed = completedDepth.get(alias);
      if (completed !== undefined) {
        forwardDepth = completed;
        break;
      }
      if (pathAliases.has(alias)) return {mode: 'fallback', reason: 'alias-cycle'};
      for (const rawIdentity of rawIdentitiesByAlias.get(alias) ?? []) {
        if (input.directAliasSymbolConflictIdentities.has(rawIdentity)) {
          return {mode: 'fallback', reason: 'direct-symbol-conflict'};
        }
      }
      if (!targetByAlias.has(alias)) {
        forwardDepth = 0;
        break;
      }
      const target = targetByAlias.get(alias);
      if (target === undefined) return {mode: 'fallback', reason: 'non-functional-alias'};
      path.push(alias);
      pathAliases.add(alias);
      alias = target;
    }
    for (let index = path.length - 1; index >= 0; index -= 1) {
      const pathAlias = path[index];
      forwardDepth += Number(stagedAliases.has(pathAlias));
      completedDepth.set(pathAlias, forwardDepth);
    }
    if (forwardDepth > CODE_GRAPH_RESOLUTION_PASS_MAXIMUM) {
      return {mode: 'fallback', reason: 'staged-depth-unbounded'};
    }
    stagedDepthMaximum = Math.max(stagedDepthMaximum, forwardDepth);
  }
  return {mode: 'eligible', stagedDepthMaximum};
}

function normalizedResolutionIdentity(resolutionDomain: string, path: string, name: string): string {
  return `${resolutionDomain}\0${path}\0${name}`;
}

export const PERSISTED_REEXPORT_PROVENANCE_MAX_ROWS = 40_000;

/**
 * Parse effective reexport provenance without allowing encoded key lists to
 * expand into an unbounded Cartesian product. The row budget conservatively
 * counts per-record unique alias/target pair attempts; duplicates within a
 * record cannot consume memory before the guard is evaluated.
 */
export function boundedReusableReexportsFromKeys(
  reexports: readonly ProjectResolutionReexportKeys[],
  maximumRows = PERSISTED_REEXPORT_PROVENANCE_MAX_ROWS,
): readonly CodeGraphReusableReexport[] | undefined {
  if (!Number.isSafeInteger(maximumRows) || maximumRows < 0) return undefined;
  const output = new Map<string, CodeGraphReusableReexport>();
  let attemptedRows = 0;
  for (const reexport of reexports) {
    const parsed = parsedReusableReexportKeys(reexport);
    if (parsed === undefined) return undefined;
    if (
      parsed.candidates.length > 0 &&
      parsed.aliases.length > Math.floor((maximumRows - attemptedRows) / parsed.candidates.length)
    ) {
      return undefined;
    }
    attemptedRows += parsed.aliases.length * parsed.candidates.length;
    for (const alias of parsed.aliases) {
      for (const candidate of parsed.candidates) {
        const value = {
          importedName: candidate.name,
          localName: alias.name,
          sourcePath: alias.path,
          targetPath: candidate.path,
        };
        const key = reusableReexportKey(value);
        if (!output.has(key)) output.set(key, value);
      }
    }
  }
  return [...output.values()];
}

function parsedReusableReexportKeys(reexport: ProjectResolutionReexportKeys):
  | {
      readonly aliases: readonly CodeGraphReusableReexportSeed[];
      readonly candidates: readonly CodeGraphReusableReexportSeed[];
    }
  | undefined {
  const parsedAliases = EffectArray.map(reexport.aliases, value => parseTypeScriptPathNameLookupKey(value.key));
  const parsedCandidates = EffectArray.map(reexport.candidates, value => parseTypeScriptPathNameLookupKey(value.key));
  if (
    EffectArray.some(parsedAliases, values => values.length === 0) ||
    EffectArray.some(parsedCandidates, values => values.length === 0)
  ) {
    return undefined;
  }
  return {
    aliases: uniqueByKey(parsedAliases.flat(), reusableReexportSeedKey),
    candidates: uniqueByKey(parsedCandidates.flat(), reusableReexportSeedKey),
  };
}

export function enrichPersistedTypeScriptReexports(
  facts: readonly CodeGraphFileFacts[],
  reexports: readonly CodeGraphReusableReexport[],
): readonly CodeGraphFileFacts[] | undefined {
  if (reexports.length === 0) return facts;
  const provenance = new Map<string, CodeGraphReusableReexport[]>();
  for (const reexport of reexports) {
    const key = `${reexport.sourcePath}\0${reexport.localName}`;
    const values = provenance.get(key) ?? [];
    values.push(reexport);
    provenance.set(key, values);
  }
  const terminalResolver = createPersistedReexportTerminalResolver(provenance);
  const enriched = EffectArray.map(facts, file => {
    if (!file.references) return file;
    return {
      ...file,
      references: EffectArray.map(file.references, reference =>
        enrichPersistedTypeScriptReference(reference, provenance, terminalResolver),
      ),
    };
  });
  return terminalResolver.exhausted() ? undefined : enriched;
}

function enrichPersistedTypeScriptReference(
  reference: CodeGraphReference,
  provenance: ReadonlyMap<string, readonly CodeGraphReusableReexport[]>,
  terminalResolver: PersistedReexportTerminalResolver,
): CodeGraphReference {
  if (reference.resolutionDomain !== 'typescript' || !isPersistedReexportEnrichableRelation(reference.relation)) {
    return reference;
  }
  const parsedTargets = EffectArray.flatMap(reference.lookupTiers, tier =>
    EffectArray.flatMap(tier, (__effectFlatMapValue, __effectFlatMapIndex) =>
      __effectFlatMapIndex in tier ? parseTypeScriptPathNameLookupTarget(__effectFlatMapValue) : [],
    ),
  );
  if (!EffectArray.some(parsedTargets, target => provenance.has(`${target.path}\0${target.name}`))) return reference;
  return {
    ...reference,
    lookupTiers: EffectArray.filter(
      EffectArray.map(reference.lookupTiers, tier =>
        uniqueStrings(
          EffectArray.flatMap(tier, key => {
            const parsed = parseTypeScriptPathNameLookupTarget(key);
            if (parsed.length === 0) return [key];
            return EffectArray.flatMap(parsed, target =>
              EffectArray.map(
                terminalResolver.resolve(target) ?? [],
                terminal =>
                  `${target.lookupPrefix}path:${encodeURIComponent(terminal.path)}:${
                    target.member === undefined
                      ? `name:${encodeURIComponent(terminal.name)}`
                      : `qualified:${encodeURIComponent(`${terminal.name}.${target.member}`)}`
                  }${target.lookupSuffix}`,
              ),
            );
          }),
        ),
      ),
      tier => tier.length > 0,
    ),
  };
}

function isPersistedReexportEnrichableRelation(relation: CodeGraphEdge['relation']): boolean {
  return ['calls', 'constructs', 'exports', 'extends', 'implements', 'overrides', 'references'].includes(relation);
}

const PERSISTED_REEXPORT_ENRICHMENT_MAX_OPERATIONS = PERSISTED_REEXPORT_PROVENANCE_MAX_ROWS;
const PERSISTED_REEXPORT_ENRICHMENT_MAX_TERMINALS = 10_000;

type PersistedReexportTerminalTraversal =
  | {readonly mode: 'complete'; readonly operations: number; readonly targets: readonly CodeGraphReusableReexportSeed[]}
  | {readonly mode: 'fallback'; readonly reason: 'reexport-closure-unbounded'};

interface PersistedReexportTerminalResolver {
  readonly exhausted: () => boolean;
  readonly resolve: (target: CodeGraphReusableReexportSeed) => readonly CodeGraphReusableReexportSeed[] | undefined;
}

function createPersistedReexportTerminalResolver(
  provenance: ReadonlyMap<string, readonly CodeGraphReusableReexport[]>,
): PersistedReexportTerminalResolver {
  const cache = new Map<string, readonly CodeGraphReusableReexportSeed[]>();
  let operationsRemaining = PERSISTED_REEXPORT_ENRICHMENT_MAX_OPERATIONS;
  let traversalExhausted = false;
  return {
    exhausted: () => traversalExhausted,
    resolve: target => {
      const key = reusableReexportSeedKey(target);
      const cached = cache.get(key);
      if (cached) return cached;
      if (traversalExhausted) return undefined;
      const traversal = resolvePersistedReexportTerminals(target, provenance, {
        maxOperations: operationsRemaining,
        maxTerminals: PERSISTED_REEXPORT_ENRICHMENT_MAX_TERMINALS,
      });
      if (traversal.mode === 'fallback') {
        traversalExhausted = true;
        return undefined;
      }
      operationsRemaining -= traversal.operations;
      cache.set(key, traversal.targets);
      return traversal.targets;
    },
  };
}

export function resolvePersistedReexportTerminals(
  target: CodeGraphReusableReexportSeed,
  provenance: ReadonlyMap<string, readonly CodeGraphReusableReexport[]>,
  options: {readonly maxOperations?: number; readonly maxTerminals?: number} = {},
): PersistedReexportTerminalTraversal {
  const maxOperations = options.maxOperations ?? PERSISTED_REEXPORT_ENRICHMENT_MAX_OPERATIONS;
  const maxTerminals = options.maxTerminals ?? PERSISTED_REEXPORT_ENRICHMENT_MAX_TERMINALS;
  if (
    !Number.isSafeInteger(maxOperations) ||
    maxOperations < 0 ||
    !Number.isSafeInteger(maxTerminals) ||
    maxTerminals < 0
  ) {
    return {mode: 'fallback', reason: 'reexport-closure-unbounded'};
  }
  const discovered = new Set([reusableReexportSeedKey(target)]);
  const pending = [target];
  const terminals = new Map<string, CodeGraphReusableReexportSeed>();
  let operations = 0;
  const consumeOperation = (): boolean => {
    if (operations >= maxOperations) return false;
    operations += 1;
    return true;
  };
  while (pending.length > 0) {
    if (!consumeOperation()) return {mode: 'fallback', reason: 'reexport-closure-unbounded'};
    const current = pending.pop()!;
    const next = [...(provenance.get(reusableReexportSeedKey(current)) ?? [])].sort((left, right) =>
      compareCodeUnits(reusableReexportKey(left), reusableReexportKey(right)),
    );
    if (next.length === 0) {
      terminals.set(reusableReexportSeedKey(current), current);
      if (terminals.size > maxTerminals) return {mode: 'fallback', reason: 'reexport-closure-unbounded'};
      continue;
    }
    for (let index = next.length - 1; index >= 0; index -= 1) {
      if (!consumeOperation()) return {mode: 'fallback', reason: 'reexport-closure-unbounded'};
      const reexport = next[index];
      const candidate = {name: reexport.importedName, path: reexport.targetPath};
      const key = reusableReexportSeedKey(candidate);
      if (discovered.has(key)) continue;
      discovered.add(key);
      pending.push(candidate);
    }
  }
  if (terminals.size === 0) terminals.set(reusableReexportSeedKey(target), target);
  return {
    mode: 'complete',
    operations,
    targets: [...terminals.values()].sort((left, right) =>
      compareCodeUnits(reusableReexportSeedKey(left), reusableReexportSeedKey(right)),
    ),
  };
}

function reusableReexportSeedKey(value: CodeGraphReusableReexportSeed): string {
  return `${value.path}\0${value.name}`;
}

function reusableReexportKey(value: CodeGraphReusableReexport): string {
  return `${value.sourcePath}\0${value.localName}\0${value.targetPath}\0${value.importedName}`;
}

function lookupKeyDomain(key: string, fallback: string | undefined): string {
  const separator = Effect2.pipe(
    key,
    EffectString.indexOf(':'),
    Effect2.Option.getOrElse(() => -1),
  );
  return separator > 0 ? Effect2.pipe(key, EffectString.slice(0, separator)) : (fallback ?? 'generic');
}

function parseTypeScriptPathNameLookupKey(value: string): readonly CodeGraphReusableReexportSeed[] {
  return EffectArray.map(parseTypeScriptPathNameLookupTarget(value), ({name, path}) => ({name, path}));
}

interface TypeScriptPathNameLookupTarget extends CodeGraphReusableReexportSeed {
  readonly lookupPrefix: string;
  readonly lookupSuffix: string;
  /** For a dotted qualified key such as `outer.inner.Deep`, the path after the reexportable namespace `outer`. */
  readonly member?: string;
}

function parseTypeScriptPathNameLookupTarget(value: string): readonly TypeScriptPathNameLookupTarget[] {
  const match =
    /^typescript:((?:[^:]+:)?)path:([^:]+):(name|qualified):([^:]+)(:(?:arity:\d+|implementation|merge-canonical))?$/.exec(
      value,
    );
  if (!match) return [];
  try {
    const name = decodeURIComponent(match[4]);
    const [head, ...rest] = Effect2.pipe(name, EffectString.split('.'));
    // Only a dotted qualified key names a member of a reexportable namespace; other qualified keys are file-local.
    if (match[3] === 'qualified' && (head === '' || rest.length === 0)) return [];
    return [
      {
        lookupPrefix: `typescript:${match[1]}`,
        lookupSuffix: match[5] ?? '',
        path: decodeURIComponent(match[2]),
        ...(match[3] === 'qualified' ? {member: EffectArray.join(rest, '.'), name: head} : {name}),
      },
    ];
  } catch {
    return [];
  }
}

function uniqueByKey<A>(values: readonly A[], keyOf: (value: A) => string): readonly A[] {
  const output = new Map<string, A>();
  for (const value of values) {
    const key = keyOf(value);
    if (!output.has(key)) output.set(key, value);
  }
  return [...output.values()];
}

function uniqueStrings(values: readonly string[]): readonly string[] {
  return [...new Set(values)];
}
