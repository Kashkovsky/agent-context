import {Array as EffectArray, DateTime, Effect, FileSystem, Option, Path, Schema} from 'effect';
import * as EffectRecord from 'effect/Record';
import * as EffectString from 'effect/String';
import {buildContextHealthReport} from '@threadnote/context/health';
import {normalizeCredentialFreeRemote, resolveRepositoryIdentity} from '@threadnote/graph/repository';
import {codeGraphCommittedContentHash, codeGraphFileContentHashMatchesBytes} from '@threadnote/graph/content_identity';
import {localUserMemoriesRoot} from '@threadnote/memory/local-path';
import type {MemoryCodeCitationV1} from '@threadnote/memory/code/citation';
import {
  isAgentArtifactPath,
  isAgentArtifactUri,
  parseMemoryDocument,
  type MemoryRecord,
} from '@threadnote/memory/document';
import {memoryIdFromIdentityAlias} from '@threadnote/memory/identity-alias';
import {readMemoryWithRelocations} from '@threadnote/memory/relocation';
import {runBinaryCommandEffect} from '@threadnote/platform/command';
import {assertSafeRelativePath, expandPath} from '@threadnote/platform/paths';
import {sha256HexSync} from '@threadnote/platform/sha256';
import {SystemInfo} from '@threadnote/platform/system';
import {iterateRecallLexicalTerms} from '@threadnote/recall/tokenize';
import {canonicalResourceUri, parseResourceId} from '@threadnote/store/resource-id';
import {parseGitCanonicalSharePath} from '@threadnote/remote-memory/git/canonical_store';
import {readCanonicalMutationGeneration} from '@threadnote/store/resource/mutation_generation';
import {readSeedManifest, uriSegment} from '@threadnote/workspace/manifest';
import type {RuntimeConfig} from '@threadnote/workspace/config';
import {guidanceHealthEvidence} from '../../guidance/index.js';
import {readTeamsFile} from '../../share/core.js';
import {resolveGitRemoteRepoName} from '../../utils.js';
import {readNativeCorpusWorkflowOwners, type CorpusPhaseDelivery} from '../../workflow_automation/store.js';
import {readContextMaintenanceCanonicalRecord} from './maintenance_inventory.js';
import {candidateStatusEvidence} from './health_commands.js';
import {
  corpusHandoffCompletionHint,
  corpusHandoffLinkKey,
  corpusHandoffLinks,
  type CorpusHandoffPullProof,
  verifyCorpusHandoffPullRemote,
} from './corpus_handoffs.js';
import {
  activeFeatureSpecifications,
  canArchiveCorpusWorkflowScaffolding,
  exactHistoricalFeature,
  historicalScaffoldingFeature,
  isHistoricalWorkflow,
  verifySpecificationPins,
  workflowOwned,
  type WorkflowOwnership,
} from './corpus_workflow_protection.js';
export {canonicalCorpusFeatureUri} from './corpus_workflow_protection.js';

export interface CorpusScope {
  readonly projects: readonly string[];
  readonly teams: readonly string[];
  readonly bodyTargetBytes?: number;
  readonly activeFeatures?: readonly string[];
  readonly activeRunIds?: readonly string[];
}

export interface CorpusRecord {
  readonly uri: string;
  readonly memoryId?: string;
  readonly contentHash: string;
  readonly bodyHash: string;
  readonly evidenceHash: string;
  readonly project: string;
  readonly topic: string;
  readonly title: string;
  readonly kind: string;
  readonly status: string;
  readonly sharedTeam?: string;
  readonly protected: boolean;
  readonly historicalWorkflow?: boolean;
  readonly historicalScaffolding?: boolean;
  readonly historicalFeature?: string;
  readonly handoffCompletionHint?: string;
  readonly handoffPullProof?: CorpusHandoffPullProof;
  readonly handoffLinks?: readonly string[];
  readonly bodyBytes: number;
  readonly documentBytes: number;
  readonly archivedFrom?: string;
  readonly relations?: MemoryRecord['metadata']['relations'];
  readonly overlapKeys?: readonly string[];
}

export interface CorpusCase {
  readonly id: string;
  readonly kind: 'duplicate' | 'overlap' | 'move' | 'health' | 'publish' | 'size';
  readonly uris: readonly string[];
  readonly revision: string;
  readonly destination?: string;
  readonly details?: readonly string[];
  readonly category?: string;
  readonly project?: string;
  readonly feature?: string;
  readonly specifications?: readonly {readonly uri: string; readonly revision: string}[];
  readonly sourcePath?: string;
  readonly citationId?: string;
  readonly releaseProof?: {readonly tag: string; readonly commit: string};
  readonly pullProof?: CorpusHandoffPullProof;
}

export interface CorpusSource {
  readonly project: string;
  readonly root: string;
  readonly commit: string;
  readonly ref: string;
  readonly repositoryId: string;
  readonly aliases: readonly string[];
}

export interface CorpusInventory {
  readonly revision: string;
  readonly records: readonly CorpusRecord[];
  readonly cases: readonly CorpusCase[];
  readonly sources: readonly CorpusSource[];
  readonly teamRevisions: Readonly<Record<string, string>>;
  readonly complete: boolean;
  readonly gaps: readonly string[];
  readonly workflows?: {readonly main: number; readonly closed: number; readonly protected: number};
  readonly continuation?: string;
}

const MAXIMUM_RECORD_BYTES = 8 * 1024 * 1024;
const MAXIMUM_WORKFLOW_ARCHIVE_BATCH_BYTES = 256 * 1024;
const MAXIMUM_PAGE_BYTES = 16 * 1024 * 1024;
const MAXIMUM_NAMES_PER_PAGE = 1_024;
const MAXIMUM_DIRECTORY_NAMES = 16_384;
const MAXIMUM_GIT_LISTING_BYTES = 2 * 1024 * 1024;
const DEFAULT_BODY_TARGET_BYTES = 48 * 1024;
const OVERLAP_POSTINGS_LIMIT = 16;
const OVERLAP_CASE_LIMIT = 512;
const OVERLAP_TERM_LIMIT = 24;
const OVERLAP_KEY_LENGTH = 24;
const OVERLAP_STOP_TERMS = new Set([
  'about',
  'after',
  'also',
  'before',
  'both',
  'could',
  'does',
  'from',
  'have',
  'here',
  'into',
  'only',
  'other',
  'shall',
  'should',
  'some',
  'such',
  'than',
  'that',
  'their',
  'them',
  'then',
  'these',
  'this',
  'those',
  'through',
  'using',
  'were',
  'when',
  'where',
  'which',
  'while',
  'will',
  'with',
  'without',
  'would',
]);
const PRIMARY_COMMIT = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u;
const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', {fatal: true, ignoreBOM: true});

const DirectoryCursor = Schema.Struct({
  parts: Schema.Array(Schema.String).check(Schema.isMaxLength(16)),
  offset: Schema.Int.check(Schema.isBetween({minimum: 0, maximum: MAXIMUM_DIRECTORY_NAMES})),
  namesHash: Schema.optionalKey(Schema.String),
});
const CORPUS_INVENTORY_VERSION = 6;
const InventoryCursor = Schema.Struct({
  revision: Schema.String,
  directories: Schema.Array(DirectoryCursor).check(Schema.isMaxLength(17)),
  teamIndex: Schema.Int.check(Schema.isBetween({minimum: 0, maximum: 32})),
  teamOffset: Schema.Int.check(Schema.isBetween({minimum: 0, maximum: MAXIMUM_DIRECTORY_NAMES})),
  incompleteAuthority: Schema.Boolean,
});
const decodeCursor = Schema.decodeUnknownEffect(Schema.fromJsonString(InventoryCursor), {onExcessProperty: 'error'});

class CorpusInventoryError extends Schema.TaggedError<CorpusInventoryError, {readonly brand: unique symbol}>()(
  'CorpusInventoryError',
  {
    message: Schema.String,
  },
) {}

export class CorpusInventoryChanged extends Schema.TaggedError<
  CorpusInventoryChanged,
  {readonly brand: unique symbol}
>()('CorpusInventoryChanged', {
  reason: Schema.Literals(['canonical-write', 'snapshot-changed', 'directory-changed', 'team-head-changed']),
}) {}
const hash = (value: unknown) => sha256HexSync(JSON.stringify(value));
const compare = (left: string, right: string) => (left < right ? -1 : left > right ? 1 : 0);
const byUri = (left: {readonly uri: string}, right: {readonly uri: string}) => compare(left.uri, right.uri);

export const checkCorpusWorkflowProtection = Effect.fn('corpus.checkWorkflowProtection')(function* (
  config: RuntimeConfig,
  records: readonly MemoryRecord[],
  scope?: CorpusScope,
  sources: readonly CorpusSource[] = [],
  retainedHistorical?: ReadonlySet<string>,
  requireHistorical?: ReadonlySet<string>,
  requireScaffolding?: ReadonlyMap<string, string>,
  requirements?: {
    readonly feature?: string;
    readonly specifications?: CorpusCase['specifications'];
    readonly blockScaffolding?: boolean;
  },
) {
  const ownership = yield* readCorpusOwners(config, scope, sources, true);
  if (!ownership.complete)
    return yield* CorpusInventoryError.make({
      message: `Workflow dependency proof is incomplete (${ownership.reason ?? 'unknown'}). Complete ownership proof before applying changes.`,
    });
  const feature = requirements?.feature;
  const specificationsChanged =
    feature !== undefined &&
    !(yield* verifySpecificationPins(config, ownership, feature, requirements?.specifications ?? []));
  return new Set(
    EffectArray.map(
      EffectArray.filter(
        records,
        record =>
          workflowOwned(config, record, ownership, scope) ||
          specificationsChanged ||
          (requirements?.blockScaffolding === true &&
            historicalScaffoldingFeature(record, sha256HexSync(record.content), ownership) !== undefined) ||
          (requireHistorical?.has(record.uri) === true && !isHistoricalWorkflow(record, ownership)) ||
          (requireScaffolding?.has(record.uri) === true &&
            historicalScaffoldingFeature(record, requireScaffolding.get(record.uri) ?? '', ownership) === undefined) ||
          (feature !== undefined &&
            exactHistoricalFeature(record, sha256HexSync(record.content), ownership) !== feature) ||
          (retainedHistorical !== undefined &&
            !retainedHistorical.has(record.uri) &&
            isHistoricalWorkflow(record, ownership)),
      ),
      record => record.uri,
    ),
  );
});

const readCorpusOwners = Effect.fn('corpus.readWorkflowOwners')(function* (
  config: RuntimeConfig,
  scope: CorpusScope | undefined,
  sources: readonly CorpusSource[],
  verifySources = false,
) {
  const byProject = new Map(EffectArray.map(sources, source => [source.project, source] as const));
  const verified = new Map<string, boolean>();
  let remainingSquashes = 32;
  let primaryProofLimited = false;
  const reserveSquash = () => {
    if (remainingSquashes > 0) {
      remainingSquashes--;
      return true;
    }
    primaryProofLimited = true;
    return false;
  };
  const ownership = yield* readNativeCorpusWorkflowOwners(config, {
    activeFeatures: scope?.activeFeatures ?? [],
    activeRunIds: scope?.activeRunIds,
    onPrimary: (project, phases) =>
      Effect.gen(function* () {
        const source = byProject.get(project);
        if (!source) return false;
        if (verifySources) {
          const cached = verified.get(project);
          const current = cached ?? (yield* verifyCorpusSource(source));
          verified.set(project, current);
          if (!current) return false;
        }
        return yield* arePhasesOnPrimary(source, phases, reserveSquash);
      }),
  });
  return {...ownership, primaryProofLimited};
});

/**
 * Native workflow ownership with delivery proof against the configured and caller primary branches, for readers
 * that only need to know which runs are closed or merged. Without a source the run is not proven merged.
 */
export const readPrimaryCorpusWorkflowOwners = Effect.fn('corpus.readPrimaryWorkflowOwners')(function* (
  config: RuntimeConfig,
  callerCwd: string,
) {
  const pinned = yield* repositorySources(config, callerCwd);
  return yield* readCorpusOwners(config, undefined, pinned.sources, true);
});

const gitBytes = Effect.fn('corpus.readLocalGit')(function* (
  root: string,
  args: readonly string[],
  maximum = MAXIMUM_GIT_LISTING_BYTES,
) {
  const system = yield* SystemInfo;
  return yield* runBinaryCommandEffect(
    'git',
    [
      '--no-optional-locks',
      '--no-replace-objects',
      '--literal-pathspecs',
      '-c',
      'core.fsmonitor=false',
      '-c',
      'advice.graftFileDeprecated=false',
      '-C',
      root,
      ...args,
    ],
    {
      allowFailure: true,
      env: {
        ...system.environment(),
        GIT_NO_LAZY_FETCH: '1',
        GIT_OPTIONAL_LOCKS: '0',
        GIT_TERMINAL_PROMPT: '0',
        GIT_GRAFT_FILE: '/dev/null',
        GIT_TEST_COMMIT_GRAPH: '0',
      },
      maxOutputBytes: maximum,
      timeoutMs: 2_000,
      sensitiveOutput: true,
    },
  ).pipe(
    Effect.catchTag('CommandFailed', failure =>
      Effect.succeed({exitCode: failure.exitCode, stderr: '', stdout: new Uint8Array()}),
    ),
    Effect.option,
  );
});

interface CorpusPrimaryHistory {
  readonly trees: ReadonlySet<string>;
  readonly commits: ReadonlySet<string>;
  readonly pulls: ReadonlyMap<string, string | undefined>;
  readonly remote?: string;
}

const primaryHistoryCache = new Map<string, CorpusPrimaryHistory>();
const readPrimaryHistory = Effect.fn('corpus.readPrimaryHistory')(function* (source: CorpusSource) {
  const key = source.repositoryId + '/' + source.commit;
  const cached = primaryHistoryCache.get(key);
  if (cached !== undefined) return cached;
  const trees = new Set<string>();
  const commits = new Set<string>();
  const pulls = new Map<string, string | undefined>();
  const output = yield* gitBytes(source.root, [
    '-c',
    'core.commitGraph=false',
    'log',
    '--first-parent',
    '--no-notes',
    '--no-show-signature',
    '--max-count=4096',
    '--format=%H%x09%T%x09%s',
    source.commit,
    '--',
  ]);
  if (Option.isNone(output) || output.value.exitCode !== 0 || output.value.stderr.length !== 0)
    return {trees, commits, pulls};
  const decoded = yield* Effect.try(() => decoder.decode(output.value.stdout)).pipe(Effect.option);
  if (Option.isNone(decoded)) return {trees, commits, pulls};
  for (const line of EffectString.split('\n')(decoded.value)) {
    const [commit, tree, subject] = EffectString.split('\t')(line);
    if (!PRIMARY_COMMIT.test(commit) || !tree || !PRIMARY_COMMIT.test(tree)) continue;
    trees.add(tree);
    commits.add(commit);
    const number = /\(#([1-9][0-9]*)\)$/u.exec(subject ?? '')?.[1];
    if (number) pulls.set(number, pulls.has(number) ? undefined : commit);
  }
  const origin = yield* gitText(source.root, ['config', '--get', 'remote.origin.url']);
  const history: CorpusPrimaryHistory = {
    trees,
    commits,
    pulls,
    remote: origin && normalizeCredentialFreeRemote(origin),
  };
  if (primaryHistoryCache.size >= 32) primaryHistoryCache.clear();
  primaryHistoryCache.set(key, history);
  return history;
});

const squashProofCache = new Map<string, boolean>();
const matchesPrimarySquash = Effect.fn('corpus.matchesPrimarySquash')(function* (
  source: CorpusSource,
  phase: CorpusPhaseDelivery,
  candidate: string,
) {
  const key = hash([source.repositoryId, source.commit, phase, candidate]);
  const cached = squashProofCache.get(key);
  if (cached !== undefined) return cached;
  const match = yield* Effect.gen(function* () {
    const tree = yield* gitText(source.root, ['rev-parse', '--verify', phase.head + '^{tree}']);
    if (tree === undefined || EffectString.trim(tree) !== phase.tree) return false;
    const parent = yield* commitAt(source.root, candidate + '^');
    if (parent === undefined) return false;
    const base = phase.scopeBase;
    if (!base || !PRIMARY_COMMIT.test(base)) return false;
    const ancestry = yield* gitBytes(source.root, ['merge-base', '--is-ancestor', base, parent]);
    if (Option.isNone(ancestry) || ancestry.value.exitCode !== 0 || ancestry.value.stderr) return false;
    const args = ['diff', '--raw', '--no-abbrev', '--no-renames', '--no-ext-diff', '--no-textconv', '-z'];
    const [reviewed, merged] = yield* Effect.all(
      [
        gitBytes(source.root, [...args, base, phase.head, '--']),
        gitBytes(source.root, [...args, parent, candidate, '--']),
      ],
      {concurrency: 2},
    );
    return (
      Option.isSome(reviewed) &&
      Option.isSome(merged) &&
      reviewed.value.exitCode === 0 &&
      merged.value.exitCode === 0 &&
      !reviewed.value.stderr &&
      !merged.value.stderr &&
      reviewed.value.stdout.length > 0 &&
      sha256HexSync(reviewed.value.stdout) === sha256HexSync(merged.value.stdout)
    );
  }).pipe(Effect.timeoutOption('1 second'), Effect.map(Option.getOrElse(() => false)));
  if (squashProofCache.size >= 512) squashProofCache.clear();
  squashProofCache.set(key, match);
  return match;
});

const arePhasesOnPrimary = Effect.fn('corpus.arePhasesOnPrimary')(function* (
  source: CorpusSource,
  phases: readonly CorpusPhaseDelivery[],
  reserveSquash: () => boolean,
) {
  const history = yield* readPrimaryHistory(source);
  for (const phase of phases) {
    if (history.trees.has(phase.tree)) continue;
    const pull = /^https:\/\/(github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\/pull\/([1-9][0-9]*)$/iu.exec(
      phase.pr ?? '',
    );
    if (!pull || !history.remote || EffectString.toLowerCase(pull[1]) !== EffectString.toLowerCase(history.remote))
      return false;
    const candidate = history.pulls.get(pull[2]);
    if (!candidate || !phase.scopeBase || !reserveSquash() || !(yield* matchesPrimarySquash(source, phase, candidate)))
      return false;
  }
  return true;
});

const gitText = Effect.fn('corpus.readLocalGitText')(function* (root: string, args: readonly string[]) {
  const result = yield* gitBytes(root, args);
  if (Option.isNone(result) || result.value.exitCode !== 0) return undefined;
  return yield* Effect.try(() => decoder.decode(result.value.stdout)).pipe(Effect.orElseSucceed(() => undefined));
});

const commitAt = Effect.fn('corpus.commitAt')(function* (root: string, ref: string) {
  const output = yield* gitText(root, ['rev-parse', '--verify', `${ref}^{commit}`]);
  const commit = output === undefined ? undefined : EffectString.trim(output);
  return commit !== undefined && PRIMARY_COMMIT.test(commit) ? commit : undefined;
});

const PublishedRelease = Schema.Struct({
  data: Schema.Struct({
    repository: Schema.Struct({
      release: Schema.Struct({
        tagName: Schema.String,
        tagCommit: Schema.Struct({oid: Schema.String}),
        isDraft: Schema.Literal(false),
        isPrerelease: Schema.Literal(false),
        publishedAt: Schema.String,
      }),
    }),
  }),
});

const verifyPublishedRelease = Effect.fn('corpus.verifyPublishedRelease')(function* (
  source: CorpusSource,
  tag: string,
  commit: string,
) {
  const origin = yield* gitText(source.root, ['config', '--get', 'remote.origin.url']);
  const repository =
    origin && /^github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)$/iu.exec(normalizeCredentialFreeRemote(origin) ?? '');
  if (!repository) return false;
  const system = yield* SystemInfo;
  const release = yield* runBinaryCommandEffect(
    'gh',
    [
      'api',
      'graphql',
      '--hostname',
      'github.com',
      '-f',
      'query=query($owner:String!,$name:String!,$tag:String!){repository(owner:$owner,name:$name){release(tagName:$tag){tagName tagCommit{oid} isDraft isPrerelease publishedAt}}}',
      '-f',
      `owner=${repository[1]}`,
      '-f',
      `name=${repository[2]}`,
      '-f',
      `tag=${tag}`,
    ],
    {
      env: {...system.environment(), GH_PROMPT_DISABLED: '1'},
      maxOutputBytes: 4 * 1024,
      timeoutMs: 3_000,
      sensitiveOutput: true,
    },
  ).pipe(Effect.option);
  if (Option.isNone(release) || release.value.exitCode !== 0 || release.value.stderr) return false;
  const decoded = yield* Effect.try(() => decoder.decode(release.value.stdout)).pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(Schema.fromJsonString(PublishedRelease), {onExcessProperty: 'error'})),
    Effect.option,
  );
  if (Option.isNone(decoded)) return false;
  const result = decoded.value.data.repository.release;
  return result.tagName === tag && result.tagCommit.oid === commit && Number.isFinite(Date.parse(result.publishedAt));
});

const readReleaseTag = Effect.fn('corpus.readReleaseTag')(function* (source: CorpusSource, tag: string, hosted = true) {
  if (!/^v(?:0|[1-9][0-9]{0,5})\.(?:0|[1-9][0-9]{0,5})\.(?:0|[1-9][0-9]{0,5})$/u.test(tag)) return undefined;
  const commit = yield* commitAt(source.root, `refs/tags/${tag}`);
  if (!commit) return undefined;
  const ancestry = yield* gitBytes(source.root, ['merge-base', '--is-ancestor', commit, source.commit]);
  if (Option.isNone(ancestry) || ancestry.value.exitCode !== 0 || ancestry.value.stderr) return undefined;
  const taggedSource = {...source, commit};
  const [notes, manifest] = yield* Effect.all(
    [
      observePinnedBlob(taggedSource, `.github/release-notes/${tag}.md`, 96 * 1024),
      observePinnedBlob(taggedSource, 'package.json', 64 * 1024),
    ],
    {concurrency: 2},
  );
  if (notes.state !== 'content' || manifest.state !== 'content' || notes.bytes.byteLength === 0) return undefined;
  const version = yield* Effect.try(() => JSON.parse(decoder.decode(manifest.bytes))?.version).pipe(
    Effect.orElseSucceed(() => undefined),
  );
  if (version !== EffectString.slice(1)(tag)) return undefined;
  return !hosted || (yield* verifyPublishedRelease(source, tag, commit)) ? commit : undefined;
});

const matchesHandoffPull = Effect.fn('corpus.matchesHandoffPull')(function* (
  source: CorpusSource,
  proof: CorpusHandoffPullProof,
  hosted = true,
) {
  if (source.ref !== 'refs/remotes/origin/main') return false;
  const history = yield* readPrimaryHistory(source);
  if (
    !history.remote ||
    EffectString.toLowerCase(history.remote) !== proof.repository ||
    !history.commits.has(proof.commit)
  )
    return false;
  return !hosted || (yield* verifyCorpusHandoffPullRemote(proof));
});

export const verifyCorpusHandoffCompletion = Effect.fn('corpus.verifyHandoffCompletion')(function* (
  candidate: CorpusCase,
  summary: CorpusRecord,
  record: MemoryRecord,
  sources: readonly CorpusSource[],
  hosted = true,
) {
  const hint = corpusHandoffCompletionHint(record, encoder.encode(record.body).byteLength);
  if (!hint || record.uri !== candidate.uris[0]) return false;
  const source = Option.getOrUndefined(EffectArray.findFirst(sources, item => item.project === summary.project));
  if (typeof hint !== 'string') {
    const matches = (proof: CorpusHandoffPullProof | undefined) =>
      proof?.repository === hint.repository && proof.number === hint.number && proof.commit === hint.commit;
    return (
      matches(candidate.pullProof) &&
      matches(summary.handoffPullProof) &&
      candidate.releaseProof === undefined &&
      source !== undefined &&
      (yield* verifyCorpusSource(source)) &&
      (yield* commitAt(source.root, source.ref)) === source.commit &&
      (yield* matchesHandoffPull(source, hint, hosted))
    );
  }
  if (summary.handoffCompletionHint !== hint || candidate.pullProof !== undefined) return false;
  if (hint === 'terminal') return summary.historicalWorkflow === true && candidate.releaseProof === undefined;
  const proof = candidate.releaseProof;
  return (
    proof?.tag === hint &&
    source !== undefined &&
    (yield* verifyCorpusSource(source)) &&
    (yield* readReleaseTag(source, hint, hosted)) === proof.commit
  );
});

/** Null means Git proved absence. Undefined means the ref could not be read safely. */
const readPrimaryRef = Effect.fn('corpus.readPrimaryRef')(function* (root: string, ref: string) {
  const probe = yield* gitBytes(root, ['for-each-ref', '--format=%(refname) %(objectname)', ref]);
  if (Option.isNone(probe) || probe.value.exitCode !== 0 || probe.value.stderr.length !== 0) return undefined;
  const listing = yield* Effect.try(() => decoder.decode(probe.value.stdout)).pipe(
    Effect.orElseSucceed(() => undefined),
  );
  if (listing === undefined) return undefined;
  const prefix = `${ref} `;
  const entry = Option.getOrUndefined(
    EffectArray.findFirst(EffectString.split(listing, '\n'), line => EffectString.startsWith(prefix)(line)),
  );
  if (entry === undefined) return null;
  const object = EffectString.slice(prefix.length)(entry);
  return PRIMARY_COMMIT.test(object) && (yield* commitAt(root, ref)) === object ? object : undefined;
});

const primaryTip = Effect.fn('corpus.primaryTip')(function* (root: string) {
  const originHeadRef = 'refs/remotes/origin/HEAD';
  const originHead = yield* gitBytes(root, ['symbolic-ref', '--quiet', originHeadRef]);
  if (Option.isNone(originHead)) return undefined;
  let originBranch: string | undefined;
  if (originHead.value.exitCode === 0) {
    const symbolic = yield* Effect.try(() => decoder.decode(originHead.value.stdout)).pipe(
      Effect.orElseSucceed(() => undefined),
    );
    originBranch = symbolic && /^refs\/remotes\/origin\/(.+)$/u.exec(EffectString.trim(symbolic))?.[1];
    if (!originBranch) return undefined;
  } else if (originHead.value.exitCode !== 1 || (yield* readPrimaryRef(root, originHeadRef)) !== null) {
    return undefined;
  }
  for (const branch of originBranch ? [originBranch] : ['main', 'master']) {
    const localRef = `refs/heads/${branch}`;
    const trackedRef = `refs/remotes/origin/${branch}`;
    const {local, tracked} = yield* Effect.all(
      {local: readPrimaryRef(root, localRef), tracked: readPrimaryRef(root, trackedRef)},
      {concurrency: 2},
    );
    if (local === undefined || tracked === undefined) return undefined;
    if (local === null) {
      if (tracked === null) continue;
      return {ref: trackedRef, commit: tracked};
    }
    if (tracked === null) return {ref: localRef, commit: local};
    if (local === tracked) return {ref: trackedRef, commit: tracked};
    const common = yield* gitText(root, ['merge-base', local, tracked]);
    const base = common && EffectString.trim(common);
    if (base === local) return {ref: trackedRef, commit: tracked};
    if (base === tracked) return {ref: localRef, commit: local};
    // Neither tip can prove it is the current continuation of primary history.
    return undefined;
  }
  return undefined;
});

const observePinnedBlob = Effect.fn('corpus.observePinnedBlob')(function* (
  source: CorpusSource,
  relative: string,
  limit: number,
) {
  const checked = yield* Effect.try(() => assertSafeRelativePath(relative)).pipe(Effect.option);
  if (Option.isNone(checked)) return {state: 'unavailable' as const};
  // Only a successful tree listing can distinguish a missing path from an unreachable object.
  const listing = yield* gitText(source.root, ['ls-tree', '-z', source.commit, '--', checked.value]);
  if (listing === undefined) return {state: 'unavailable' as const};
  if (listing.length === 0) return {state: 'missing' as const};
  const entry = /^100(?:644|755) blob ([0-9a-f]+)\t([^\0]+)\0$/u.exec(listing);
  const blobId = entry?.[1];
  if (!blobId || !PRIMARY_COMMIT.test(blobId) || entry[2] !== checked.value) return {state: 'unavailable' as const};
  const response = yield* gitBytes(source.root, ['show', `${source.commit}:${checked.value}`], limit);
  return Option.isSome(response) && response.value.exitCode === 0
    ? {state: 'content' as const, bytes: response.value.stdout, blobId}
    : {state: 'unavailable' as const};
});

export const verifyCorpusSource = Effect.fn('corpus.verifySource')(function* (source: CorpusSource) {
  const repository = yield* resolveRepositoryIdentity(source.root).pipe(Effect.option);
  if (Option.isNone(repository) || repository.value.repositoryId !== source.repositoryId) return false;
  const tip = yield* primaryTip(source.root);
  return tip?.commit === source.commit;
});

export const verifyCorpusAlias = Effect.fn('corpus.verifyAlias')(function* (source: CorpusSource, alias: string) {
  if (!source.aliases.includes(alias) || !(yield* verifyCorpusSource(source))) return false;
  const observed = yield* designatedSource(source.project, source.root);
  return observed?.commit === source.commit && observed.aliases.includes(alias);
});

export const isCorpusSourceFileMissing = Effect.fn('corpus.isSourceFileMissing')(function* (
  source: CorpusSource,
  relative: string,
) {
  return (yield* verifyCorpusSource(source)) && (yield* observePinnedBlob(source, relative, 1)).state === 'missing';
});

export const corpusSourceFileMatchesHash = Effect.fn('corpus.sourceFileMatchesHash')(function* (
  source: CorpusSource,
  relative: string,
  expected: string,
) {
  if (!(yield* verifyCorpusSource(source))) return false;
  const observation = yield* observePinnedBlob(source, relative, MAXIMUM_RECORD_BYTES);
  return (
    observation.state === 'content' &&
    codeGraphFileContentHashMatchesBytes(
      expected,
      observation.blobId.length === 40 ? 'sha1' : 'sha256',
      observation.bytes,
    )
  );
});

export const locateExactCorpusFileRename = Effect.fn('corpus.locateExactFileRename')(function* (
  source: CorpusSource,
  citation: MemoryCodeCitationV1,
) {
  const base = citation.sourceCommit;
  if (
    citation.target.kind !== 'file' ||
    citation.sourceDirty ||
    citation.repositoryId !== source.repositoryId ||
    !PRIMARY_COMMIT.test(base) ||
    base === source.commit ||
    !(yield* verifyCorpusSource(source))
  )
    return undefined;
  const ancestor = yield* gitBytes(source.root, ['merge-base', '--is-ancestor', base, source.commit]);
  if (Option.isNone(ancestor) || ancestor.value.exitCode !== 0) return undefined;
  const old = yield* observePinnedBlob({...source, commit: base}, citation.path, MAXIMUM_RECORD_BYTES);
  if (
    old.state !== 'content' ||
    !codeGraphFileContentHashMatchesBytes(
      citation.fileContentHash.value,
      old.blobId.length === 40 ? 'sha1' : 'sha256',
      old.bytes,
    )
  )
    return undefined;

  const raw = yield* gitText(source.root, [
    'diff',
    '--raw',
    '-z',
    '--no-ext-diff',
    '--no-textconv',
    '--no-abbrev',
    '--find-renames=100%',
    '-l64',
    base,
    source.commit,
    '--',
  ]);
  if (raw === undefined) return undefined;
  const fields = EffectString.split('\0')(raw);
  const removed = new Map<string, number>();
  const added = new Map<string, number>();
  let match: {path: string; hash: string} | undefined;
  for (let index = 0; index < fields.length - 1;) {
    const metadata = /^:[0-7]{6} [0-7]{6} ([a-f0-9]{40,64}) ([a-f0-9]{40,64}) ([ACDMRTUXB]\d*)$/u.exec(fields[index++]);
    const oldPath = fields[index++];
    if (!metadata || !oldPath) return undefined;
    const [, oldHash, newHash, status] = metadata;
    const rename = EffectString.startsWith('R')(status);
    const copy = EffectString.startsWith('C')(status);
    const newPath = rename || copy ? fields[index++] : oldPath;
    if (!newPath) return undefined;
    if (rename || status === 'D') removed.set(oldHash, (removed.get(oldHash) ?? 0) + 1);
    if (rename || copy || status === 'A') added.set(newHash, (added.get(newHash) ?? 0) + 1);
    if (oldPath === citation.path && status === 'R100' && oldHash === old.blobId && oldHash === newHash) {
      if (match) return undefined;
      match = {path: newPath, hash: newHash};
    }
  }
  // Git can pair an arbitrary delete and add when several candidates have the same contents.
  if (!match || removed.get(match.hash) !== 1 || added.get(match.hash) !== 1) return undefined;
  return (yield* corpusSourceFileMatchesHash(source, match.path, citation.fileContentHash.value))
    ? match.path
    : undefined;
});

export const readCorpusSourceFile = Effect.fn('corpus.readSourceFile')(function* (
  source: CorpusSource,
  relative: string,
) {
  if (!(yield* verifyCorpusSource(source))) return undefined;
  const observation = yield* observePinnedBlob(source, relative, 16 * 1024);
  return observation.state === 'content'
    ? yield* Effect.try(() => decoder.decode(observation.bytes)).pipe(Effect.orElseSucceed(() => undefined))
    : undefined;
});

const designatedSource = Effect.fn('corpus.designatedSource')(function* (project: string, candidate: string) {
  const path = yield* Path.Path;
  const linked = yield* resolveRepositoryIdentity(candidate).pipe(Effect.option);
  if (Option.isNone(linked)) return undefined;
  const common = linked.value.gitCommonDirectory;
  if (path.basename(common) !== '.git') return undefined;
  const root = path.dirname(common);
  const primary = yield* resolveRepositoryIdentity(root).pipe(Effect.option);
  if (Option.isNone(primary) || primary.value.gitCommonDirectory !== common) return undefined;
  const tip = yield* primaryTip(root);
  if (tip === undefined) return undefined;
  const worktrees = yield* gitText(root, ['worktree', 'list', '--porcelain', '-z']);
  const aliases =
    worktrees === undefined
      ? []
      : EffectArray.flatMap(EffectString.split(worktrees, '\0\0'), block => {
          const fields = EffectString.split(block, '\0');
          const location = fields[0] === undefined ? undefined : /^worktree (.+)$/u.exec(fields[0])?.[1];
          return location === undefined ||
            !path.isAbsolute(location) ||
            EffectArray.some(fields, field => /^prunable\b/u.test(field))
            ? []
            : [uriSegment(path.basename(location))];
        });
  const source: CorpusSource = {
    project,
    root,
    ...tip,
    repositoryId: primary.value.repositoryId,
    aliases: [...new Set(aliases)].sort(compare),
  };
  return source;
});

const repositorySources = Effect.fn('corpus.repositorySources')(function* (config: RuntimeConfig, callerCwd: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const manifest = yield* readSeedManifest(config.manifestPath).pipe(Effect.option);
  const roots = new Map<string, string>();
  if (Option.isSome(manifest)) {
    for (const project of manifest.value.projects.slice(0, 32)) {
      const expanded = yield* expandPath(project.path);
      roots.set(uriSegment(project.name), path.resolve(path.dirname(config.manifestPath), expanded));
    }
  }
  // Configuration may name a linked checkout. Resolve the physical identity before using it as evidence.
  const results = yield* Effect.forEach(
    [...roots],
    ([project, candidate]) =>
      fs.realPath(candidate).pipe(
        Effect.flatMap(resolved => designatedSource(project, resolved)),
        Effect.orElseSucceed(() => undefined),
      ),
    {concurrency: 4},
  );
  const sources = EffectArray.filter(results, (source): source is CorpusSource => source !== undefined);
  const local = yield* resolveRepositoryIdentity(callerCwd).pipe(Effect.option);
  if (Option.isSome(local) && !EffectArray.some(sources, source => source.repositoryId === local.value.repositoryId)) {
    const remote = yield* resolveGitRemoteRepoName(local.value.repoRoot).pipe(Effect.orElseSucceed(() => undefined));
    const name = uriSegment(remote ?? path.basename(path.dirname(local.value.gitCommonDirectory)));
    if (!roots.has(name)) {
      const source = yield* designatedSource(name, local.value.repoRoot).pipe(Effect.orElseSucceed(() => undefined));
      if (source !== undefined) sources.push(source);
    }
  }
  return {
    sources: sources.sort((a, b) => compare(a.project, b.project)),
    gaps: Option.isSome(manifest) && manifest.value.projects.length > 32 ? ['configured-source-limit'] : [],
  };
});

const teamSnapshots = Effect.fn('corpus.teamSnapshots')(function* (
  config: RuntimeConfig,
  requested: readonly string[],
) {
  const fs = yield* FileSystem.FileSystem;
  if (requested.length === 0) return {teams: [], gaps: []};
  const configFile = yield* readTeamsFile(config).pipe(Effect.option);
  const entries = yield* Effect.forEach(
    requested,
    team =>
      Effect.gen(function* () {
        const entry =
          Option.isSome(configFile) && EffectRecord.has(configFile.value.teams, team)
            ? configFile.value.teams[team]
            : undefined;
        if (entry === undefined) return {gap: `team-not-configured:${team}`};
        const info = yield* fs.stat(entry.worktree).pipe(Effect.option);
        const real = yield* fs.realPath(entry.worktree).pipe(Effect.option);
        if (Option.isNone(info) || Option.isNone(real) || info.value.type !== 'Directory')
          return {gap: `team-snapshot-unavailable:${team}`};
        const top = yield* gitText(real.value, ['rev-parse', '--show-toplevel']);
        if (top === undefined || EffectString.trim(top) !== real.value)
          return {gap: `team-snapshot-unavailable:${team}`};
        const commit = yield* commitAt(real.value, 'HEAD');
        return commit === undefined
          ? {gap: `team-snapshot-unavailable:${team}`}
          : {snapshot: {team, root: real.value, commit}};
      }),
    {concurrency: 4},
  );
  return {
    teams: EffectArray.flatMap(entries, x => (x.snapshot === undefined ? [] : [x.snapshot])),
    gaps: EffectArray.flatMap(entries, x => (x.gap === undefined ? [] : [x.gap])),
  };
});

function teamTreeMemoryPath(entry: string): string | undefined {
  const file = /^100(?:644|755) blob [0-9a-f]+\t(.+)$/u.exec(entry)?.[1];
  return file !== undefined && parseGitCanonicalSharePath(file)?.kind === 'durable' ? file : undefined;
}

export const verifyCorpusHandoffTeamCoverage = Effect.fn('corpus.verifyHandoffTeamCoverage')(function* (
  config: RuntimeConfig,
  scope: CorpusScope,
  inventory: CorpusInventory,
) {
  if (scope.teams.length === 0) return true;
  if (
    !inventory.complete ||
    scope.projects.length > 0 ||
    EffectArray.some(inventory.gaps, gap => /^(?:team-|invalid-team-|invalid-shared-|shared-record-)/u.test(gap))
  )
    return false;
  const current = yield* teamSnapshots(config, scope.teams);
  return (
    current.teams.length === scope.teams.length &&
    EffectArray.every(current.teams, team => inventory.teamRevisions[team.team] === team.commit)
  );
});

export const readCorpusTeamRecord = Effect.fn('corpus.readTeamRecord')(function* (
  config: RuntimeConfig,
  team: string,
  expectedCommit: string,
  uri: string,
) {
  const location = yield* Effect.try(() => parseResourceId(uri)).pipe(Effect.option);
  if (Option.isNone(location) || location.value.namespace !== 'user' || location.value.anchor !== undefined)
    return undefined;
  const [user, collection, shared, selectedTeam, ...parts] = location.value.segments;
  if (user !== uriSegment(config.user) || collection !== 'memories' || shared !== 'shared' || selectedTeam !== team)
    return undefined;
  const file = EffectArray.join(parts, '/');
  if (parseGitCanonicalSharePath(file)?.kind !== 'durable') return undefined;
  const snapshot = (yield* teamSnapshots(config, [team])).teams[0];
  if (snapshot === undefined || snapshot.commit !== expectedCommit) return undefined;
  const listing = yield* gitText(snapshot.root, ['ls-tree', '-z', snapshot.commit, '--', file]);
  if (listing === undefined || teamTreeMemoryPath(EffectString.split(listing, '\0')[0]) !== file) return undefined;
  const response = yield* gitBytes(snapshot.root, ['show', `${snapshot.commit}:${file}`], MAXIMUM_RECORD_BYTES);
  if (
    Option.isNone(response) ||
    response.value.exitCode !== 0 ||
    (yield* commitAt(snapshot.root, 'HEAD')) !== expectedCommit
  )
    return undefined;
  return yield* Effect.try(() => decoder.decode(response.value.stdout)).pipe(Effect.orElseSucceed(() => undefined));
});

interface ScannedRecord {
  readonly record: MemoryRecord;
  readonly contentHash: string;
  readonly documentBytes: number;
  readonly sharedTeam?: string;
}

function corpusOverlapKeys(title: string, topic: string, body: string): readonly string[] {
  const scores = new Map<string, number>();
  const count = (text: string, weight: number) => {
    for (const term of iterateRecallLexicalTerms(text)) {
      if (term.length < 4 || !/\p{L}/u.test(term) || OVERLAP_STOP_TERMS.has(term)) continue;
      scores.set(term, (scores.get(term) ?? 0) + weight);
    }
  };
  count(`${title}\n${topic}`, 3);
  count(EffectString.slice(0, 8_192)(body), 1);
  const terms = [...scores.entries()].sort(
    ([left, leftScore], [right, rightScore]) => rightScore - leftScore || compare(left, right),
  );
  return EffectArray.map(terms.slice(0, OVERLAP_TERM_LIMIT), ([term]) =>
    EffectString.slice(0, OVERLAP_KEY_LENGTH)(sha256HexSync(term)),
  );
}

function summarize(
  config: RuntimeConfig,
  entry: ScannedRecord,
  ownership: WorkflowOwnership,
  scope: CorpusScope,
): CorpusRecord {
  const {record} = entry;
  const {metadata} = record;
  const heading = /^#{1,6}[^\S\r\n]+([^\r\n]{1,240})$/mu.exec(record.body)?.[1];
  const {
    archivedFrom,
    memoryId,
    createdAt: _createdAt,
    timestamp: _timestamp,
    updatedAt: _updatedAt,
    ...evidence
  } = metadata;
  const title = heading ?? metadata.topic ?? 'Untitled memory';
  const protectedRecord = workflowOwned(config, record, ownership, scope);
  const historicalWorkflow = !protectedRecord && isHistoricalWorkflow(record, ownership);
  const historicalFeature = historicalWorkflow
    ? exactHistoricalFeature(record, entry.contentHash, ownership)
    : undefined;
  const historicalScaffolding =
    historicalFeature !== undefined &&
    historicalScaffoldingFeature(record, entry.contentHash, ownership) !== undefined &&
    canArchiveCorpusWorkflowScaffolding(config, record);
  const bodyBytes = encoder.encode(record.body).byteLength;
  const completionHint =
    !protectedRecord && ownership.complete ? corpusHandoffCompletionHint(record, bodyBytes) : undefined;
  const handoffLinks = new Set<string>();
  if (metadata.status === 'active') {
    for (const link of corpusHandoffLinks(metadata)) {
      const key = corpusHandoffLinkKey(link);
      if (
        /^tn_[A-Za-z0-9_-]{1,128}$/u.test(key) ||
        /^threadnote:\/\/user\/[^/]+\/memories\/handoffs\//u.test(key) ||
        ownership.historicalArtifacts.has(key)
      )
        handoffLinks.add(key);
    }
  }
  const relations =
    metadata.supersedes === undefined
      ? metadata.relations
      : [...(metadata.relations ?? []), {type: 'supersedes' as const, uri: metadata.supersedes}];
  return {
    uri: record.uri,
    ...(memoryId === undefined ? {} : {memoryId}),
    ...(archivedFrom === undefined ? {} : {archivedFrom}),
    ...(relations === undefined ? {} : {relations}),
    contentHash: entry.contentHash,
    bodyHash: sha256HexSync(record.body),
    evidenceHash: hash(evidence),
    project: metadata.project === undefined ? '' : uriSegment(metadata.project),
    topic: metadata.topic ?? '',
    title,
    kind: metadata.kind,
    status: metadata.status,
    ...(entry.sharedTeam === undefined ? {} : {sharedTeam: entry.sharedTeam}),
    protected: protectedRecord,
    ...(historicalWorkflow ? {historicalWorkflow} : {}),
    ...(historicalScaffolding ? {historicalScaffolding} : {}),
    ...(historicalFeature === undefined ? {} : {historicalFeature}),
    ...(typeof completionHint === 'string' ? {handoffCompletionHint: completionHint} : {}),
    ...(typeof completionHint === 'object' ? {handoffPullProof: completionHint} : {}),
    ...(handoffLinks.size ? {handoffLinks: [...handoffLinks].sort(compare)} : {}),
    ...(protectedRecord ||
    historicalFeature !== undefined ||
    entry.sharedTeam !== undefined ||
    metadata.kind !== 'durable' ||
    metadata.status !== 'active'
      ? {}
      : {overlapKeys: corpusOverlapKeys(title, metadata.topic ?? '', record.body)}),
    bodyBytes,
    documentBytes: entry.documentBytes,
  };
}

function inScope(record: MemoryRecord, scope: CorpusScope): boolean {
  const project = record.metadata.project === undefined ? '' : uriSegment(record.metadata.project);
  return scope.projects.length === 0 || scope.projects.includes(project);
}

function personalPathInScope(parts: readonly string[], scope: CorpusScope): boolean {
  if (scope.projects.length === 0) return true;
  // Preference and smoke storage is unscoped. A selected project audit cannot inspect it.
  if (parts[0] !== 'durable' && parts[0] !== 'handoffs' && parts[0] !== 'incidents') return false;
  return parts.length < 3 || scope.projects.includes(parts[2]);
}

function findCase(
  kind: CorpusCase['kind'],
  records: readonly CorpusRecord[],
  extra: Omit<CorpusCase, 'id' | 'kind' | 'uris' | 'revision'> = {},
  evidence?: unknown,
  identity?: string,
): CorpusCase {
  const uris = EffectArray.map(records, record => record.uri);
  const scope = {kind, ...extra};
  return {
    ...scope,
    id: hash([kind, extra.category, extra.destination, uris, identity, ...(extra.feature ? [extra.feature] : [])]),
    uris,
    revision: hash([scope, EffectArray.map(records, record => record.contentHash), evidence]),
  };
}

function deriveCorpusCases(
  entries: readonly ScannedRecord[],
  current: readonly CorpusRecord[],
  all: readonly CorpusRecord[],
  sources: readonly CorpusSource[],
  teamRevisions: Readonly<Record<string, string>>,
  bodyTargetBytes: number,
) {
  const cases: CorpusCase[] = [];
  for (const summary of current) {
    const project = summary.project;
    if (summary.status !== 'active') continue;
    if (summary.bodyBytes > bodyTargetBytes || summary.documentBytes > 64 * 1024)
      cases.push(findCase('size', [summary], {project, details: ['Review heading structure and reading limits.']}));
    if (summary.protected || summary.kind !== 'durable') continue;
    if (summary.sharedTeam !== undefined && teamRevisions[summary.sharedTeam] !== undefined)
      cases.push(
        findCase('publish', [summary], {project, destination: summary.sharedTeam}, teamRevisions[summary.sharedTeam]),
      );
    if (
      summary.sharedTeam === undefined &&
      project &&
      !EffectArray.some(sources, source => source.project === project)
    ) {
      const destinations = EffectArray.filter(sources, source => source.aliases.includes(project));
      if (destinations.length === 1)
        cases.push(
          findCase(
            'move',
            [summary],
            {
              project,
              destination: destinations[0].project,
              details: ['The Git worktree registry identifies the canonical project.'],
            },
            destinations[0].commit,
          ),
        );
    }
    const entry = EffectArray.findFirst(entries, item => item.record.uri === summary.uri);
    if (
      Option.isSome(entry) &&
      summary.sharedTeam === undefined &&
      !summary.historicalWorkflow &&
      (entry.value.record.metadata.authority === 'user_approved' || entry.value.record.metadata.trust === 'approved')
    ) {
      for (const team of EffectRecord.keys(teamRevisions).sort(compare))
        cases.push(findCase('publish', [summary], {project, destination: team}, teamRevisions[team]));
    }
  }
  const eligible = EffectArray.filter(
    all,
    record =>
      record.status === 'active' &&
      record.kind === 'durable' &&
      record.sharedTeam === undefined &&
      !record.protected &&
      record.historicalFeature === undefined,
  );
  const currentUris = new Set(EffectArray.map(current, record => record.uri));
  const groups = new Map<string, CorpusRecord[]>();
  for (const record of eligible) {
    const key = hash([record.project, record.bodyHash, record.evidenceHash]);
    const group = groups.get(key) ?? [];
    group.push(record);
    groups.set(key, group);
  }
  for (const group of groups.values()) {
    if (group.length < 2) continue;
    // Use traversal order so later pages retain the same survivor and existing pair identities.
    for (const duplicate of group.slice(1)) {
      if (currentUris.has(duplicate.uri))
        cases.push(
          findCase('duplicate', [group[0], duplicate], {project: duplicate.project, category: 'exact-duplicate'}),
        );
    }
  }
  const byTopic = new Map<string, CorpusRecord[]>();
  for (const record of eligible) {
    const keys = [hash([record.project, 'body', record.bodyHash])];
    if (record.topic) keys.push(hash([record.project, 'topic', record.topic]));
    for (const key of keys) {
      const group = byTopic.get(key) ?? [];
      group.push(record);
      byTopic.set(key, group);
    }
  }
  for (const group of byTopic.values()) {
    if (
      group.length < 2 ||
      !EffectArray.some(group, record => currentUris.has(record.uri)) ||
      new Set(EffectArray.map(group, record => `${record.bodyHash}:${record.evidenceHash}`)).size < 2
    )
      continue;
    cases.push(findCase('overlap', group.sort(byUri).slice(0, 8), {project: group[0].project}));
  }
  return cases;
}

function crossLabelOverlapCases(records: readonly CorpusRecord[]) {
  const eligible = EffectArray.filter(
    records,
    record =>
      (record.overlapKeys?.length ?? 0) >= 3 &&
      record.status === 'active' &&
      record.kind === 'durable' &&
      !record.protected &&
      record.historicalFeature === undefined &&
      record.sharedTeam === undefined,
  ).sort(byUri);
  const cases: CorpusCase[] = [];
  const postings = new Map<string, CorpusRecord[] | null>();
  // A resumed audit can contain older summaries with full-length posting keys.
  const block = (record: CorpusRecord, key: string) =>
    `${record.project}\0${EffectString.slice(0, OVERLAP_KEY_LENGTH)(key)}`;
  for (const record of eligible) {
    for (const term of record.overlapKeys ?? []) {
      const key = block(record, term);
      const existing = postings.get(key);
      if (existing === null) continue;
      if (existing === undefined) postings.set(key, [record]);
      else if (existing.length >= OVERLAP_POSTINGS_LIMIT) postings.set(key, null);
      else existing.push(record);
    }
  }
  const clustered = new Set<string>();
  for (const seed of eligible) {
    if (clustered.has(seed.uri)) continue;
    const counts = new Map<CorpusRecord, number>();
    for (const term of seed.overlapKeys ?? []) {
      for (const match of postings.get(block(seed, term)) ?? []) {
        if (
          match.uri !== seed.uri &&
          !clustered.has(match.uri) &&
          match.topic !== seed.topic &&
          match.bodyHash !== seed.bodyHash
        )
          counts.set(match, (counts.get(match) ?? 0) + 1);
      }
    }
    const similar = EffectArray.filter(
      [...counts],
      ([match, count]) =>
        count >= 3 && count * 4 >= Math.min(seed.overlapKeys?.length ?? 0, match.overlapKeys?.length ?? 0),
    ).sort(([left, leftCount], [right, rightCount]) => rightCount - leftCount || byUri(left, right));
    if (!similar.length) continue;
    if (cases.length === OVERLAP_CASE_LIMIT) return {cases, bounded: true};
    const group = [seed, ...EffectArray.map(similar.slice(0, 7), ([record]) => record)].sort(byUri);
    for (const record of group) clustered.add(record.uri);
    cases.push(
      findCase('overlap', group, {
        project: seed.project,
        details: ['Bounded lexical evidence links different topic labels. Review each source for unique facts.'],
      }),
    );
  }
  return {cases, bounded: false};
}

function explicitSuccessorCases(records: readonly CorpusRecord[]): readonly CorpusCase[] {
  const eligible = EffectArray.filter(
    records,
    record =>
      record.status === 'active' &&
      !record.protected &&
      record.historicalFeature === undefined &&
      record.sharedTeam === undefined,
  );
  const index = new Map<string, CorpusRecord | null>();
  for (const record of eligible) {
    for (const key of new Set([record.uri, record.memoryId])) {
      if (key !== undefined) index.set(key, index.has(key) ? null : record);
    }
  }
  const result: CorpusCase[] = [];
  for (const successor of eligible) {
    for (const relation of successor.relations ?? []) {
      if (relation.type !== 'supersedes') continue;
      const before = index.get(memoryIdFromIdentityAlias(relation.uri) ?? relation.uri);
      if (
        !before ||
        before.uri === successor.uri ||
        before.project !== successor.project ||
        before.kind !== successor.kind
      )
        continue;
      result.push(
        findCase(
          'health',
          [before, successor],
          {
            project: before.project,
            category: 'semantic-contradiction',
            details: ['An active record explicitly declares a successor relation.'],
          },
          relation.uri,
        ),
      );
    }
  }
  return result;
}

const completedHandoffCases = Effect.fn('corpus.completedHandoffCases')(function* (
  records: readonly CorpusRecord[],
  sources: readonly CorpusSource[],
  specificationsFor: ReturnType<typeof activeFeatureSpecifications>,
) {
  const cases: CorpusCase[] = [];
  const referenced = new Set(EffectArray.flatMap(records, record => record.handoffLinks ?? []));
  const candidates = EffectArray.flatMap(records, record => {
    const hint = record.handoffCompletionHint;
    if (!hint && !record.handoffPullProof) return [];
    const linked = referenced.has(record.uri) || (record.memoryId !== undefined && referenced.has(record.memoryId));
    return [{record, hint, linked}];
  });
  const admitted = candidates.slice(0, 128);
  const projects = new Map(EffectArray.map(sources, source => [source.project, source]));
  const requests = new Map<string, {readonly source: CorpusSource; readonly tag: string}>();
  const pullRequests = new Map<string, {readonly source: CorpusSource; readonly proof: CorpusHandoffPullProof}>();
  for (const {record, hint, linked} of admitted) {
    const source = projects.get(record.project);
    if (linked || !source) continue;
    if (hint && EffectString.startsWith('v')(hint)) requests.set(`${record.project}/${hint}`, {source, tag: hint});
    if (record.handoffPullProof) {
      const proof = record.handoffPullProof;
      pullRequests.set(hash([record.project, proof]), {source, proof});
    }
  }
  const releases = new Map<string, {readonly tag: string; readonly commit: string}>();
  const settled = yield* Effect.forEach(
    [...requests.entries()].slice(0, 32),
    ([key, {source, tag}]) =>
      Effect.gen(function* () {
        const commit = yield* readReleaseTag(source, tag);
        if (commit) releases.set(key, {tag, commit});
      }),
    {concurrency: 4, discard: true},
  ).pipe(Effect.timeoutOption('12 seconds'));
  const pulls = new Map<string, CorpusHandoffPullProof>();
  const pullSettled = yield* Effect.forEach(
    [...pullRequests.entries()].slice(0, 16),
    ([key, {source, proof}]) =>
      Effect.gen(function* () {
        if (yield* matchesHandoffPull(source, proof)) pulls.set(key, proof);
      }),
    {concurrency: 4, discard: true},
  ).pipe(Effect.timeoutOption('5 seconds'));
  for (const {record, hint, linked} of admitted) {
    const releaseProof = linked ? undefined : releases.get(`${record.project}/${hint}`);
    const pullProof =
      !linked && record.handoffPullProof ? pulls.get(hash([record.project, record.handoffPullProof])) : undefined;
    const specifications = specificationsFor(record.historicalFeature);
    const complete =
      specifications !== false &&
      (releaseProof !== undefined ||
        pullProof !== undefined ||
        (hint === 'terminal' && record.historicalWorkflow === true));
    const category = complete && !linked ? 'completed-handoff' : 'handoff-completion-unverified';
    const detail =
      specifications === false
        ? 'An exact active specification is unavailable. Keep the handoff active.'
        : linked
          ? 'An active memory links to this handoff. Resolve the reference before archival.'
          : releaseProof
            ? `GitHub published the exact release tag ${releaseProof.tag}. Pinned primary history confirms its committed release evidence.`
            : pullProof
              ? `The exact merge for PR #${pullProof.number} is on the tracked primary branch. The handoff declares that no task work remains.`
              : complete
                ? 'The handoff declares a terminal state and native workflow proof confirms completion.'
                : 'The handoff has a completion clue. Exact completion evidence is unavailable.';
    cases.push(
      findCase('health', [record], {
        category,
        project: record.project,
        ...(record.historicalFeature === undefined ? {} : {feature: record.historicalFeature}),
        ...(specifications === undefined || specifications === false ? {} : {specifications}),
        details: [detail],
        ...(releaseProof === undefined ? {} : {releaseProof}),
        ...(pullProof === undefined ? {} : {pullProof}),
      }),
    );
  }
  return {
    cases,
    bounded: candidates.length > admitted.length,
    proofBounded: requests.size > 32 || Option.isNone(settled),
    pullProofBounded: pullRequests.size > 16 || Option.isNone(pullSettled),
  };
});

function completedWorkflowCases(
  records: readonly CorpusRecord[],
  specificationsFor: ReturnType<typeof activeFeatureSpecifications>,
) {
  type Candidate = CorpusRecord & {readonly historicalFeature: string};
  const candidates = EffectArray.filter(
    records,
    (record): record is Candidate =>
      record.historicalScaffolding === true &&
      record.historicalFeature !== undefined &&
      specificationsFor(record.historicalFeature) !== false,
  );
  const targets = new Map<string, Candidate>();
  const counts = new Map<string, number>();
  const linkedBySource = new Map<string, ReadonlySet<string>>();
  for (const record of candidates) {
    targets.set(record.uri, record);
    if (record.memoryId !== undefined) targets.set(record.memoryId, record);
    counts.set(record.uri, 0);
  }
  for (const record of records) {
    const linked = new Set<string>();
    for (const link of record.handoffLinks ?? []) {
      const target = targets.get(link);
      if (target !== undefined && target.uri !== record.uri) linked.add(target.uri);
    }
    for (const uri of linked) counts.set(uri, (counts.get(uri) ?? 0) + 1);
    if (record.historicalScaffolding && linked.size > 0) linkedBySource.set(record.uri, linked);
  }
  const ready = EffectArray.filter(candidates, record => counts.get(record.uri) === 0).sort(
    (left, right) => compare(left.historicalFeature, right.historicalFeature) || byUri(left, right),
  );
  const cases: CorpusCase[] = [];
  let admitted = 0;
  while (ready.length > 0 && admitted < 128) {
    const project = ready[0].project;
    const feature = ready[0].historicalFeature;
    const specifications = specificationsFor(feature);
    const batch: CorpusRecord[] = [];
    let batchBytes = 0;
    while (
      ready[0]?.historicalFeature === feature &&
      ready[0]?.project === project &&
      batch.length < 8 &&
      admitted < 128 &&
      (batch.length === 0 || batchBytes + ready[0].documentBytes <= MAXIMUM_WORKFLOW_ARCHIVE_BATCH_BYTES)
    ) {
      const record = ready.shift()!;
      batch.push(record);
      batchBytes += record.documentBytes;
      admitted++;
      for (const uri of linkedBySource.get(record.uri) ?? []) {
        const remaining = (counts.get(uri) ?? 0) - 1;
        counts.set(uri, remaining);
        if (remaining === 0) {
          const target = targets.get(uri)!;
          if (target.historicalFeature === feature) ready.unshift(target);
          else ready.push(target);
        }
      }
    }
    cases.push(
      findCase('health', batch, {
        category: 'completed-workflow-scaffolding',
        project,
        feature,
        ...(specifications === undefined || specifications === false ? {} : {specifications}),
        details: ['Native workflow proof and exact artifact receipts confirm this completed authoring work.'],
      }),
    );
  }
  return {cases, bounded: ready.length > 0};
}

const relationCases = Effect.fn('corpus.relationCases')(function* (
  config: RuntimeConfig,
  all: readonly CorpusRecord[],
  completeCoverage: boolean,
) {
  const cases: CorpusCase[] = [];
  let remainingLookups = 32;
  let incomplete = false;
  const root = `threadnote://user/${uriSegment(config.user)}/memories`;
  const personalScopes = EffectArray.map(
    ['durable', 'handoffs', 'incidents', 'preferences', 'smoke'],
    kind => `${root}/${kind}`,
  );
  const byIdentity = new Map<string, CorpusRecord[]>();
  for (const record of all) {
    const aliases = [record.uri, record.archivedFrom, record.memoryId];
    for (const alias of new Set(aliases)) {
      if (alias === undefined) continue;
      const group = byIdentity.get(alias) ?? [];
      group.push(record);
      byIdentity.set(alias, group);
    }
  }
  for (const record of all) {
    if (record.status !== 'active' || record.protected) continue;
    for (const relation of record.relations ?? []) {
      if (isAgentArtifactUri(relation.uri)) continue;
      const identity = memoryIdFromIdentityAlias(relation.uri);
      const key = identity ?? relation.uri;
      let candidates = byIdentity.get(key) ?? [];
      if (!candidates.length && completeCoverage && identity === undefined) {
        if (
          remainingLookups <= 0 ||
          !EffectArray.some(personalScopes, scope => EffectString.startsWith(`${scope}/`)(key))
        ) {
          incomplete = true;
          continue;
        }
        remainingLookups -= 1;
        const relocated = yield* readMemoryWithRelocations(config, key, {allowedUriScopes: personalScopes}).pipe(
          Effect.map(value => ({state: 'resolved' as const, uri: value.canonicalUri})),
          Effect.catchTag('MemoryPointerNotFound', () => Effect.succeed({state: 'missing' as const})),
          Effect.orElseSucceed(() => ({state: 'unavailable' as const})),
        );
        if (relocated.state === 'unavailable') {
          incomplete = true;
          continue;
        }
        if (relocated.state === 'resolved') {
          candidates = byIdentity.get(relocated.uri) ?? [];
          if (!candidates.length) {
            incomplete = true;
            continue;
          }
        }
      }
      if (
        (candidates.length === 0 && !completeCoverage) ||
        (candidates.length === 1 && candidates[0]?.status === 'active')
      )
        continue;
      const status = candidates.length === 0 ? 'missing' : candidates.length > 1 ? 'conflicted' : 'inactive';
      cases.push(
        findCase(
          'health',
          [record, ...candidates.slice(0, 16)],
          {
            category: `relation-target-${status}`,
            project: record.project,
            details: [`The relation target is ${status}.`],
          },
          relation.type,
          relation.uri,
        ),
      );
    }
  }
  return {cases, incomplete};
});

const collectPageHealth = Effect.fn('corpus.collectPageHealth')(function* (
  config: RuntimeConfig,
  scanned: readonly ScannedRecord[],
  current: readonly CorpusRecord[],
  prior: readonly CorpusRecord[],
  sources: readonly CorpusSource[],
) {
  const now = yield* DateTime.nowAsDate;
  const findings: CorpusCase[] = [];
  let remainingCitations = 24;
  const gaps = new Set<string>();
  const currentByUri = new Map(EffectArray.map(current, record => [record.uri, record] as const));
  const previousProjects = new Set(EffectArray.map(prior, record => record.project));
  const byProject = new Map<string, MemoryRecord[]>();
  const bySourceBlob = new Map<
    string,
    | {readonly state: 'missing' | 'unavailable'}
    | {readonly state: 'content'; readonly hash: string; readonly graphHash: string}
  >();
  for (const item of scanned) {
    const record = item.record;
    const subject = currentByUri.get(record.uri);
    if (subject === undefined || subject.status !== 'active' || subject.protected) continue;
    const project = subject.project;
    const stage = byProject.get(project) ?? [];
    stage.push(record.metadata.project === project ? record : {...record, metadata: {...record.metadata, project}});
    byProject.set(project, stage);
    const exact = Option.getOrUndefined(EffectArray.findFirst(sources, row => row.project === project));
    const aliases = project ? EffectArray.filter(sources, row => row.aliases.includes(project)) : [];
    const source = exact ?? (aliases.length === 1 ? aliases[0] : undefined);
    for (const citation of record.metadata.codeCitations ?? []) {
      const unknown = (reason: string) => {
        gaps.add(`citation-coverage:${project || 'unscoped'}`);
        findings.push(
          findCase(
            'health',
            [subject],
            {
              category: 'citation-unknown',
              project,
              citationId: citation.id,
              details: [
                `Cannot verify ${citation.path}: ${reason}. Keep the citation until the source evidence is available.`,
              ],
            },
            [citation.id, citation.path, source?.commit, reason],
            citation.id,
          ),
        );
      };
      if (source === undefined) {
        unknown('no unambiguous primary checkout is available');
        continue;
      }
      if (citation.repositoryId !== source.repositoryId) {
        unknown('the pinned checkout does not match the citation repository');
        continue;
      }
      const blobKey = JSON.stringify([source.root, source.commit, citation.path]);
      if (!bySourceBlob.has(blobKey)) {
        if (remainingCitations <= 0) {
          gaps.add(`citation-inspection-budget:${project || 'unscoped'}`);
          continue;
        }
        remainingCitations -= 1;
        const observed = yield* observePinnedBlob(source, citation.path, MAXIMUM_RECORD_BYTES);
        bySourceBlob.set(
          blobKey,
          observed.state === 'content'
            ? {
                state: 'content',
                hash: sha256HexSync(observed.bytes),
                graphHash: codeGraphCommittedContentHash(
                  observed.blobId.length === 40 ? 'sha1' : 'sha256',
                  observed.blobId,
                ),
              }
            : observed,
        );
      }
      const observed = bySourceBlob.get(blobKey);
      if (observed === undefined || observed.state === 'unavailable') {
        unknown(`Git cannot read the pinned path at ${source.commit}`);
        continue;
      }
      if (observed.state === 'missing') {
        findings.push(
          findCase(
            'health',
            [subject],
            {
              category: 'citation-missing',
              project,
              citationId: citation.id,
              details: [
                `Pinned main at ${source.commit} does not contain ${citation.path}. Review any replacement citation against that commit.`,
              ],
            },
            [source.commit, citation.id, citation.path, 'missing'],
            citation.id,
          ),
        );
        continue;
      }
      if (observed.state !== 'content') continue;
      const actualHash = observed.hash;
      if (actualHash !== citation.fileContentHash.value && observed.graphHash !== citation.fileContentHash.value)
        findings.push(
          findCase(
            'health',
            [subject],
            {
              category: 'citation-changed',
              project,
              sourcePath: citation.path,
              citationId: citation.id,
              details: [`Pinned main has different bytes for ${citation.path}.`],
            },
            [source.commit, citation.id, actualHash],
            citation.id,
          ),
        );
    }
    if (record.metadata.citationErrors?.length) gaps.add(`citation-coverage:${project || 'unscoped'}`);
  }
  for (const [project, records] of byProject) {
    const source = Option.getOrUndefined(EffectArray.findFirst(sources, row => row.project === project));
    const supplemental = project !== '' && !previousProjects.has(project);
    const candidates = supplemental ? yield* candidateStatusEvidence(config, project).pipe(Effect.option) : undefined;
    const guidance =
      supplemental && source !== undefined
        ? yield* guidanceHealthEvidence(config, project, source.root).pipe(Effect.option)
        : undefined;
    if (candidates !== undefined && Option.isNone(candidates)) gaps.add(`candidate-health-coverage:${project}`);
    if (guidance !== undefined && Option.isNone(guidance)) gaps.add(`guidance-health-coverage:${project}`);
    // The existing classifier owns finding categories and temporal decisions. Citation authority above uses only pinned Git bytes.
    const report = buildContextHealthReport({
      project,
      now,
      records,
      includeCitationCoverageFindings: false,
      limit: 128,
      ...(candidates !== undefined && Option.isSome(candidates) ? {candidateEvidence: candidates.value} : {}),
      ...(guidance !== undefined && Option.isSome(guidance) ? {guidanceEvidence: guidance.value} : {}),
    });
    if (report.omittedFindings > 0) gaps.add(`health-finding-limit:${project || 'unscoped'}`);
    if (report.semanticCompleteness.state !== 'complete') gaps.add(`semantic-coverage:${project || 'unscoped'}`);
    for (const finding of report.findings) {
      if (finding.category === 'exact-duplicate' || finding.category === 'citation-unknown') continue;
      const targets = EffectArray.flatMap(finding.uris, uri => {
        const row = currentByUri.get(uri);
        return row === undefined ? [] : [row];
      });
      if (!targets.length && !/^(?:guidance|candidate)-/u.test(finding.category)) continue;
      findings.push(
        findCase(
          'health',
          targets,
          {category: finding.category, project, details: [finding.summary]},
          finding.id,
          finding.id,
        ),
      );
      for (const target of targets) {
        if (target.sharedTeam !== undefined && !target.protected)
          findings.push(
            findCase(
              'publish',
              [target],
              {project, destination: target.sharedTeam, details: [finding.summary]},
              finding.id,
            ),
          );
      }
    }
  }
  return {findings, gaps: [...gaps].sort(compare)};
});

export const buildCorpusInventory = Effect.fn('corpus.buildInventory')(function* (
  config: RuntimeConfig,
  input: {
    readonly scope: CorpusScope;
    readonly callerCwd: string;
    readonly continuation?: string;
    readonly pageSize?: number;
    readonly priorRecords?: readonly CorpusRecord[];
  },
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const home = yield* fs.realPath(config.agentContextHome);
  const root = yield* localUserMemoriesRoot({...config, agentContextHome: home});
  const readGeneration = readCanonicalMutationGeneration(fs, path, home, config.account);
  const generation = yield* readGeneration;
  const scope: CorpusScope = {
    projects: [...new Set(input.scope.projects)].sort(compare),
    teams: [...new Set(input.scope.teams)].sort(compare),
    bodyTargetBytes: input.scope.bodyTargetBytes ?? DEFAULT_BODY_TARGET_BYTES,
    activeFeatures: input.scope.activeFeatures,
    activeRunIds: input.scope.activeRunIds,
  };
  if (scope.teams.length > 32)
    return yield* CorpusInventoryError.make({message: 'Select at most 32 teams for an inventory.'});
  const pinned = yield* repositorySources(config, input.callerCwd);
  const teams = yield* teamSnapshots(config, scope.teams);
  const ownership = yield* readCorpusOwners(config, scope, pinned.sources);
  const teamRevisions = EffectRecord.fromEntries(
    EffectArray.map(teams.teams, team => [team.team, team.commit] as const),
  );
  const sourceRevisions = EffectArray.map(pinned.sources, ({ref: _ref, ...source}) => source);
  // A cursor must not mix pages from different protection policies or owner sets.
  const revision = hash([
    CORPUS_INVENTORY_VERSION,
    config.account,
    config.user,
    generation,
    scope,
    sourceRevisions,
    teamRevisions,
    ownership.revision,
  ]);
  const retained = input.continuation === undefined ? undefined : yield* decodeCursor(input.continuation);
  if (retained !== undefined && retained.revision !== revision)
    return yield* CorpusInventoryChanged.make({reason: 'snapshot-changed'});
  const directories = retained === undefined ? [{parts: [], offset: 0}] : [...retained.directories];
  let teamIndex = retained?.teamIndex ?? 0;
  let teamOffset = retained?.teamOffset ?? 0;
  const pageSize = Math.max(1, Math.min(128, input.pageSize ?? 128));
  const scanned: ScannedRecord[] = [];
  const gaps = [
    ...pinned.gaps,
    ...teams.gaps,
    ...(ownership.complete ? [] : [`workflow-ownership-coverage:${ownership.reason ?? 'unknown'}`]),
    ...(ownership.primaryProofLimited ? ['workflow-primary-proof-limit'] : []),
  ];
  let namesSeen = 0,
    pageBytes = 0,
    attemptedReads = 0;
  const location = (parts: readonly string[]) =>
    canonicalResourceUri('user', [uriSegment(config.user), 'memories', ...parts]);
  while (
    directories.length > 0 &&
    attemptedReads < pageSize &&
    namesSeen < MAXIMUM_NAMES_PER_PAGE &&
    pageBytes < MAXIMUM_PAGE_BYTES
  ) {
    const cursor = directories.at(-1)!;
    if (cursor.parts.length > 0) yield* Effect.try(() => location(cursor.parts));
    const dir = path.join(root, ...cursor.parts);
    if (!(yield* fs.exists(dir))) {
      if (cursor.parts.length !== 0 || cursor.namesHash !== undefined)
        return yield* CorpusInventoryChanged.make({reason: 'directory-changed'});
      directories.pop();
      continue;
    }
    const canonical = yield* fs.realPath(dir).pipe(Effect.option);
    const listed =
      Option.isSome(canonical) && canonical.value === dir
        ? yield* fs.readDirectory(dir).pipe(Effect.option)
        : Option.none<readonly string[]>();
    if (Option.isNone(listed) || listed.value.length > MAXIMUM_DIRECTORY_NAMES) {
      gaps.push(`directory-unavailable-or-too-large:${EffectArray.join(cursor.parts, '/')}`);
      directories.pop();
      continue;
    }
    const names = EffectArray.filter(listed.value, name => !EffectString.startsWith('.')(name)).sort(compare);
    const namesHash = hash(names);
    if (cursor.namesHash !== undefined && cursor.namesHash !== namesHash)
      return yield* CorpusInventoryChanged.make({reason: 'directory-changed'});
    let offset = cursor.offset;
    while (
      offset < names.length &&
      attemptedReads < pageSize &&
      namesSeen < MAXIMUM_NAMES_PER_PAGE &&
      pageBytes < MAXIMUM_PAGE_BYTES
    ) {
      const name = names[offset++];
      namesSeen += 1;
      const parts = [...cursor.parts, name];
      // Shared data is inventoried only from selected committed Git snapshots.
      if (parts[0] === 'shared' || isAgentArtifactPath(parts) || !personalPathInScope(parts, scope)) continue;
      const file = path.join(root, ...parts);
      const info = yield* fs.stat(file).pipe(Effect.option);
      if (Option.isNone(info)) {
        gaps.push('memory-path-unavailable');
        continue;
      }
      if (info.value.type === 'Directory') {
        if (parts.length >= 16) {
          gaps.push('memory-directory-depth-limit');
          continue;
        }
        directories[directories.length - 1] = {parts: cursor.parts, offset, namesHash};
        directories.push({parts, offset: 0});
        break;
      }
      if (!EffectString.endsWith('.md')(name)) continue;
      const uri = yield* Effect.try(() => location(parts)).pipe(Effect.option);
      if (Option.isNone(uri)) {
        gaps.push('invalid-memory-path');
        continue;
      }
      if (info.value.type !== 'File' || Number(info.value.size) > MAXIMUM_RECORD_BYTES) {
        gaps.push(`memory-record-unavailable:${EffectArray.join(parts, '/')}`);
        continue;
      }
      if (pageBytes + Number(info.value.size) > MAXIMUM_PAGE_BYTES) {
        offset -= 1;
        break;
      }
      attemptedReads += 1;
      pageBytes += Number(info.value.size);
      const read = yield* readContextMaintenanceCanonicalRecord(config, uri.value, {
        maxBytes: Math.max(1, Number(info.value.size)),
      }).pipe(Effect.option);
      if (Option.isNone(read)) {
        gaps.push(`invalid-memory-record:${EffectArray.join(parts, '/')}`);
        continue;
      }
      if (inScope(read.value.record, scope))
        scanned.push({record: read.value.record, contentHash: read.value.hash, documentBytes: read.value.bytes});
    }
    if (directories.at(-1)?.parts !== cursor.parts) continue;
    if (offset >= names.length) directories.pop();
    else {
      directories[directories.length - 1] = {parts: cursor.parts, offset, namesHash};
      break;
    }
  }
  while (
    directories.length === 0 &&
    teamIndex < teams.teams.length &&
    attemptedReads < pageSize &&
    pageBytes < MAXIMUM_PAGE_BYTES
  ) {
    const team = teams.teams[teamIndex];
    const prefixes =
      scope.projects.length === 0
        ? ['durable']
        : EffectArray.map(scope.projects, project => `durable/projects/${project}`);
    const listing = yield* gitText(team.root, ['ls-tree', '-r', '-z', team.commit, '--', ...prefixes]);
    const files =
      listing === undefined
        ? []
        : EffectArray.flatMap(EffectString.split(listing, '\0'), entry => {
            if (!entry) return [];
            const file = teamTreeMemoryPath(entry);
            if (file === undefined) {
              gaps.push(`invalid-team-memory-path:${team.team}`);
              return [];
            }
            const parsed = parseGitCanonicalSharePath(file);
            if (scope.projects.length > 0 && (parsed?.kind !== 'durable' || !scope.projects.includes(parsed.project)))
              return [];
            return [file];
          });
    if (listing === undefined || files.length > MAXIMUM_DIRECTORY_NAMES) {
      gaps.push(`team-inventory-unavailable:${team.team}`);
      teamIndex += 1;
      teamOffset = 0;
      continue;
    }
    while (
      teamOffset < files.length &&
      attemptedReads < pageSize &&
      pageBytes <= MAXIMUM_PAGE_BYTES - MAXIMUM_RECORD_BYTES
    ) {
      const file = files[teamOffset++];
      const uri = yield* Effect.try(() => location(['shared', team.team, ...EffectString.split(file, '/')])).pipe(
        Effect.option,
      );
      if (Option.isNone(uri)) {
        gaps.push(`invalid-team-memory-path:${team.team}`);
        continue;
      }
      attemptedReads += 1;
      const blob = yield* gitBytes(team.root, ['show', `${team.commit}:${file}`], MAXIMUM_RECORD_BYTES);
      if (Option.isNone(blob) || blob.value.exitCode !== 0) {
        gaps.push(`shared-record-unavailable:${team.team}/${file}`);
        continue;
      }
      pageBytes += blob.value.stdout.byteLength;
      const record = yield* Effect.try(() => parseMemoryDocument(uri.value, decoder.decode(blob.value.stdout))).pipe(
        Effect.option,
      );
      if (Option.isNone(record) || record.value === undefined) {
        gaps.push(`invalid-shared-record:${team.team}/${file}`);
        continue;
      }
      if (inScope(record.value, scope))
        scanned.push({
          record: record.value,
          contentHash: sha256HexSync(blob.value.stdout),
          documentBytes: blob.value.stdout.byteLength,
          sharedTeam: team.team,
        });
    }
    if (teamOffset < files.length) break;
    if ((yield* commitAt(team.root, 'HEAD')) !== team.commit)
      return yield* CorpusInventoryChanged.make({reason: 'team-head-changed'});
    teamIndex += 1;
    teamOffset = 0;
  }
  if ((yield* readGeneration) !== generation) return yield* CorpusInventoryChanged.make({reason: 'canonical-write'});
  const complete = directories.length === 0 && teamIndex >= teams.teams.length;
  const records = EffectArray.map(scanned, entry => summarize(config, entry, ownership, scope)).sort(byUri);
  const all = [...(input.priorRecords ?? []), ...records];
  const crossLabel = complete ? crossLabelOverlapCases(all) : undefined;
  if (crossLabel?.bounded) gaps.push('cross-label-overlap-candidate-limit');
  for (const project of new Set(EffectArray.map(records, record => record.project))) {
    if (
      project &&
      !EffectArray.some(pinned.sources, source => source.project === project || source.aliases.includes(project))
    )
      gaps.push(`source-authority-unavailable:${project}`);
  }
  const health = yield* collectPageHealth(config, scanned, records, input.priorRecords ?? [], pinned.sources);
  const incompleteAuthority = retained?.incompleteAuthority === true || gaps.length > 0;
  const relations = complete
    ? yield* relationCases(config, all, !incompleteAuthority && scope.projects.length === 0)
    : undefined;
  if (relations?.incomplete) gaps.push('relation-target-coverage');
  const specificationsFor = activeFeatureSpecifications(ownership, all);
  const handoffs = complete ? yield* completedHandoffCases(all, pinned.sources, specificationsFor) : undefined;
  const completedWorkflows = complete ? completedWorkflowCases(all, specificationsFor) : undefined;
  if (handoffs?.bounded) gaps.push('completed-handoff-candidate-limit');
  if (handoffs?.proofBounded) gaps.push('completed-handoff-release-proof-limit');
  if (handoffs?.pullProofBounded) gaps.push('completed-handoff-pull-proof-limit');
  if (completedWorkflows?.bounded) gaps.push('completed-workflow-scaffolding-limit');
  if ((yield* readGeneration) !== generation) return yield* CorpusInventoryChanged.make({reason: 'canonical-write'});
  if (!complete) gaps.push('inventory-page-incomplete');
  if (all.length > 0 && !complete) gaps.push('cross-page-health-coverage');
  return {
    revision,
    records,
    cases: [
      ...(completedWorkflows?.cases ?? []),
      ...deriveCorpusCases(
        scanned,
        records,
        all,
        pinned.sources,
        teamRevisions,
        scope.bodyTargetBytes ?? DEFAULT_BODY_TARGET_BYTES,
      ),
      ...(crossLabel?.cases ?? []),
      ...(complete ? explicitSuccessorCases(all) : []),
      ...(handoffs?.cases ?? []),
      ...health.findings,
      ...(relations?.cases ?? []),
    ],
    sources: pinned.sources,
    teamRevisions,
    complete,
    workflows: ownership.workflows,
    gaps: [...new Set([...gaps, ...health.gaps])].sort(compare),
    ...(complete
      ? {}
      : {continuation: JSON.stringify({revision, directories, teamIndex, teamOffset, incompleteAuthority})}),
  } satisfies CorpusInventory;
});
