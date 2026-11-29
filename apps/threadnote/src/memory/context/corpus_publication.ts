import {Array as EffectArray, Option} from 'effect';
import * as EffectString from 'effect/String';
import {Effect, Schema} from 'effect';
import {resolveRepositoryIdentity} from '@threadnote/graph/repository';
import {formatMemoryDocument, parseMemoryDocument, type MemoryRecord} from '@threadnote/memory/document';
import {memoryCodeCitationContentSharingBlocker} from '@threadnote/memory/code/citation-policy';
import {CommandExecutor} from '@threadnote/platform/command';
import {sha256HexSync} from '@threadnote/platform/sha256';
import {SystemInfo} from '@threadnote/platform/system';
import {parseGitCanonicalSharePath} from '@threadnote/remote-memory/git/canonical_store';
import {materializeExactCorpusGitProposal} from '../../git_proposal/commands.js';
import type {RuntimeConfig} from '@threadnote/workspace/config';
import {
  applyScrubber,
  resourceUriToWorktreeRelative,
  resolveTeam,
  setMemoryVisibility,
  sharedTeamNameForUri,
  sharedUriFor,
  stripPersonalProvenanceForSharedPublication,
} from '../../share/index.js';
import {assertSafeShareRelativePath} from '../../share/core.js';
import {sharePublishEligibilityError} from '../../share/publish_policy.js';
import {stableJson} from '../../workflow_memory/protocol.js';
import type {CorpusDecision} from './corpus_contract.js';
import type {CorpusCase, CorpusInventory, CorpusScope} from './corpus_inventory.js';
import {
  corpusChangeError,
  corpusPrivateUri,
  persistCorpusResource,
  readCorpusResource,
} from './corpus_change_journal.js';
import {assembleCorpusDraft, validateCorpusDraft, type VerifiedCorpusEvidence} from './corpus_draft.js';

export interface CorpusPublicationProposal {
  readonly proposalId: string;
  readonly team: string;
  readonly expectedRevision: string;
  readonly destinationUri: string;
  readonly path: string;
  readonly expectedContentHash?: string;
  readonly proposedContentHash: string;
  readonly diff: string;
  readonly rationale: string;
}

function publicationDiff(path: string, previous: string | undefined, next: string) {
  const lines = (text: string | undefined) =>
    text === undefined
      ? []
      : EffectString.split('\n')(EffectString.endsWith('\n')(text) ? EffectString.slice(0, -1)(text) : text);
  const before = lines(previous);
  const after = lines(next);
  return EffectArray.join(
    [
      `--- ${previous === undefined ? '/dev/null' : `a/${path}`}`,
      `+++ b/${path}`,
      `@@ -${before.length === 0 ? '0,0' : `1,${before.length}`} +1,${after.length} @@`,
      ...EffectArray.map(before, line => `-${line}`),
      ...(previous !== undefined && !EffectString.endsWith('\n')(previous) ? ['\\ No newline at end of file'] : []),
      ...EffectArray.map(after, line => `+${line}`),
      ...(!EffectString.endsWith('\n')(next) ? ['\\ No newline at end of file'] : []),
    ],
    '\n',
  );
}

export const prepareCorpusPublication = Effect.fn('corpusChange.proposePublication')(function* (
  config: RuntimeConfig,
  input: {
    readonly runId: string;
    readonly case: CorpusCase;
    readonly decision: CorpusDecision;
    readonly inventory: CorpusInventory;
    readonly scope: CorpusScope;
    readonly evidence?: readonly VerifiedCorpusEvidence[];
  },
  records: readonly {readonly record: MemoryRecord; readonly raw: string; readonly hash: string}[],
) {
  const teamName = input.case.destination;
  if (input.case.kind !== 'publish' || !teamName || !input.scope.teams.includes(teamName))
    return yield* corpusChangeError('The run does not authorize this publication proposal.');
  const selected = Option.getOrUndefined(
    EffectArray.findFirst(records, entry => entry.record.uri === (input.decision.targetUri ?? input.case.uris[0])),
  );
  if (!selected || selected.record.metadata.kind !== 'durable' || !selected.record.metadata.memoryId)
    return yield* corpusChangeError('Publication review requires an identified durable memory.');
  const evidence = input.evidence ?? [];
  const referencedEvidence = new Set([
    ...input.decision.support,
    ...EffectArray.flatMap(input.decision.sectionEdits ?? [], section => section.support),
  ]);
  if (
    referencedEvidence.size === 0 ||
    EffectArray.some([...referencedEvidence], id => !EffectArray.some(evidence, fragment => fragment.id === id))
  )
    return yield* corpusChangeError('The publication candidate lacks verified supporting evidence.');

  const team = yield* resolveTeam(config, teamName);
  const repository = yield* resolveRepositoryIdentity(team.config.worktree);
  const expectedRevision = input.inventory.teamRevisions[teamName];
  if (!expectedRevision || !repository.remoteIdentity || expectedRevision !== repository.headCommit)
    return yield* corpusChangeError('The pinned shared Git revision is unavailable or has changed.');

  const shared = selected.record.metadata.visibility === 'shared';
  if (shared && sharedTeamNameForUri(config, selected.record.uri) !== teamName)
    return yield* corpusChangeError('The selected record belongs to another team.');
  const destinationUri = shared ? selected.record.uri : sharedUriFor(config, selected.record.uri, teamName);
  const path = assertSafeShareRelativePath(resourceUriToWorktreeRelative(config, destinationUri, teamName));
  const command = yield* CommandExecutor;
  const system = yield* SystemInfo;
  const git = (args: readonly string[]) =>
    command.execute('git', ['--no-optional-locks', '--literal-pathspecs', '-c', 'core.fsmonitor=false', ...args], {
      cwd: team.config.worktree,
      timeoutMs: 30_000,
      maxOutputBytes: 512 * 1024,
      env: {...system.environment(), GIT_NO_LAZY_FETCH: '1', GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0'},
      sensitiveOutput: true,
    });
  if ((yield* git(['status', '--porcelain=v1', '-z', '--untracked-files=normal'])).stdout.length > 0)
    return yield* corpusChangeError('The team worktree is not clean.');
  const tree = (yield* git(['ls-tree', expectedRevision, '--', path])).stdout;
  if (shared ? !EffectString.startsWith('100644 blob ')(tree) : tree.length > 0)
    return yield* corpusChangeError('The shared destination is missing, occupied, or noncanonical.');
  const previous = shared ? selected.raw : undefined;
  if (shared && (previous === undefined || sha256HexSync(previous) !== selected.hash))
    return yield* corpusChangeError('The local shared memory differs from the pinned committed bytes.');

  const next = yield* Effect.try({
    try: () => {
      if (memoryCodeCitationContentSharingBlocker(selected.record.uri, selected.raw))
        throw new Error('Code evidence cannot be shared.');
      if (!shared) {
        const eligibilityError = sharePublishEligibilityError(config, selected.record.uri, selected.raw);
        if (eligibilityError) throw new Error('The selected memory cannot be proposed for publication.');
        return setMemoryVisibility(stripPersonalProvenanceForSharedPublication(selected.raw), 'shared');
      }
      const {metadata} = selected.record;
      if (metadata.topicMaintenance || metadata.reviewedSupport || metadata.consolidation)
        throw new Error('The existing shared record requires its established provenance workflow.');
      const body = assembleCorpusDraft(
        selected.record.body,
        input.decision,
        evidence,
        EffectArray.map(records, entry => entry.record),
      );
      const content = formatMemoryDocument(selected.record.headerTitle, metadata, body);
      validateCorpusDraft(
        body,
        new TextEncoder().encode(content).byteLength,
        input.decision.sizeException,
        input.scope.bodyTargetBytes,
      );
      return content;
    },
    catch: error => corpusChangeError(error instanceof Error ? error.message : 'The proposal cannot be constructed.'),
  });
  const scrub = applyScrubber(next, {redact: false});
  if (scrub.blocker) return yield* corpusChangeError('The proposed publication contains sensitive material.');
  if (previous === scrub.cleaned)
    return {
      status: 'unchanged' as const,
      detail: 'The proposed content matches the published record.',
      uris: [destinationUri],
    };
  if ((yield* resolveRepositoryIdentity(team.config.worktree)).headCommit !== expectedRevision)
    return yield* corpusChangeError('The team revision changed during proposal review.');

  const proposedContentHash = sha256HexSync(scrub.cleaned);
  const privateProposal = {
    version: 1 as const,
    runId: input.runId,
    caseRevision: input.case.revision,
    team: teamName,
    repositoryId: repository.repositoryId,
    expectedRevision,
    destinationUri,
    path,
    expectedContentHash: previous === undefined ? undefined : sha256HexSync(previous),
    proposedContentHash,
    diff: publicationDiff(path, previous, scrub.cleaned),
    rationale: input.decision.rationale,
    expectedContent: previous,
    proposedContent: scrub.cleaned,
    evidence: EffectArray.map(records, entry => ({uri: entry.record.uri, revision: entry.hash})),
  };
  const proposalId = sha256HexSync(stableJson(privateProposal));
  const proposal: CorpusPublicationProposal = {
    proposalId,
    team: privateProposal.team,
    expectedRevision: privateProposal.expectedRevision,
    destinationUri: privateProposal.destinationUri,
    path: privateProposal.path,
    expectedContentHash: privateProposal.expectedContentHash,
    proposedContentHash: privateProposal.proposedContentHash,
    diff: privateProposal.diff,
    rationale: privateProposal.rationale,
  };
  yield* persistCorpusResource(config, 'publication-' + proposalId, stableJson(privateProposal));
  return {
    status: 'proposed' as const,
    detail: 'Saved an exact private proposal. Publication remains a separate action.',
    uris: EffectArray.map(records, entry => entry.record.uri),
    proposal,
  };
});

const Digest = Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/u));
const PrivatePublication = Schema.Struct({
  version: Schema.Literal(1),
  runId: Schema.String,
  caseRevision: Digest,
  team: Schema.String,
  repositoryId: Schema.String,
  expectedRevision: Schema.String.check(Schema.isPattern(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u)),
  destinationUri: Schema.String,
  path: Schema.String,
  expectedContentHash: Schema.optionalKey(Digest),
  proposedContentHash: Digest,
  diff: Schema.String,
  rationale: Schema.String,
  expectedContent: Schema.optionalKey(Schema.String),
  proposedContent: Schema.String,
  evidence: Schema.Array(Schema.Struct({uri: Schema.String, revision: Digest})).check(Schema.isMaxLength(16)),
});

/** A separate reviewed command may materialize the exact private proposal; it never pushes. */
export const materializeCorpusPublication = Effect.fn('corpusChange.materializePublication')(function* (
  config: RuntimeConfig,
  options: {readonly proposalId: string; readonly apply?: boolean; readonly approvalDigest?: string},
) {
  const id = options.proposalId;
  if (!/^[0-9a-f]{64}$/u.test(id)) return yield* corpusChangeError('Provide a valid corpus proposal ID.');
  if (options.apply && options.approvalDigest !== id)
    return yield* corpusChangeError('Approve the exact proposal digest before local materialization.');

  const raw = yield* readCorpusResource(config, corpusPrivateUri(config, 'publication-' + id));
  if (raw === undefined || sha256HexSync(raw) !== id)
    return yield* corpusChangeError('The private corpus proposal is missing or changed.');
  const proposal = yield* Schema.decodeEffect(Schema.fromJsonString(PrivatePublication), {onExcessProperty: 'error'})(
    raw,
  ).pipe(Effect.mapError(() => corpusChangeError('The private corpus proposal is invalid.')));
  const record = parseMemoryDocument(proposal.destinationUri, proposal.proposedContent);
  const target = parseGitCanonicalSharePath(proposal.path);
  const before =
    proposal.expectedContent === undefined
      ? undefined
      : parseMemoryDocument(proposal.destinationUri, proposal.expectedContent);
  if (
    sharedTeamNameForUri(config, proposal.destinationUri) !== proposal.team ||
    resourceUriToWorktreeRelative(config, proposal.destinationUri, proposal.team) !== proposal.path ||
    target?.kind !== 'durable' ||
    target.project !== record?.metadata.project ||
    target.topic !== record?.metadata.topic ||
    !record ||
    record.metadata.kind !== 'durable' ||
    record.metadata.status !== 'active' ||
    record.metadata.visibility !== 'shared' ||
    !record.metadata.memoryId ||
    record.metadata.corpusProvenance ||
    record.metadata.corpusProvenanceError ||
    (proposal.expectedContent !== undefined && before?.metadata.memoryId !== record.metadata.memoryId) ||
    proposal.proposedContentHash !== sha256HexSync(proposal.proposedContent) ||
    proposal.expectedContentHash !==
      (proposal.expectedContent === undefined ? undefined : sha256HexSync(proposal.expectedContent)) ||
    applyScrubber(proposal.proposedContent, {redact: false}).blocker ||
    memoryCodeCitationContentSharingBlocker(proposal.destinationUri, proposal.proposedContent)
  )
    return yield* corpusChangeError('The exact private proposal is no longer eligible for materialization.');

  for (const source of proposal.evidence) {
    const team = sharedTeamNameForUri(config, source.uri);
    const current =
      team === proposal.team
        ? source.uri === proposal.destinationUri
          ? proposal.expectedContent
          : undefined
        : team === undefined
          ? yield* readCorpusResource(config, source.uri)
          : undefined;
    if (current === undefined || sha256HexSync(current) !== source.revision)
      return yield* corpusChangeError('A source memory changed after the publication proposal.');
  }
  const materialized = yield* materializeExactCorpusGitProposal(config, {
    team: proposal.team,
    repositoryId: proposal.repositoryId,
    base: proposal.expectedRevision,
    path: proposal.path,
    before: proposal.expectedContent,
    content: proposal.proposedContent,
    proposalHash: id,
    apply: options.apply,
    approvalDigest: options.approvalDigest,
  });
  return {
    ...materialized,
    proposalId: id,
    expectedRevision: proposal.expectedRevision,
    path: proposal.path,
    diff: proposal.diff,
  };
});
