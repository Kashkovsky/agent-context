import {Array as EffectArray, Effect, Path, String as EffectString} from 'effect';
import {canonicalFileUri, observationKey, type Evidence} from '@threadnote/semantic/contracts';
import * as SqlClient from 'effect/sql/SqlClient';
import {CodeGraphQueryService} from '@threadnote/graph/query';
import {CodeGraphStore} from '@threadnote/graph/store';
import {withCodeGraphDeferredTransaction} from '@threadnote/graph/store/session';
import {createCodeGraphSourceSpanCanonicalizer} from '@threadnote/graph/citation/primitives';
import type {
  CodeGraphQueryNode,
  CodeGraphQueryResult,
  CodeGraphStatus,
  RepositoryIdentity,
} from '@threadnote/graph/types';
import type {RuntimeConfig} from '@threadnote/workspace/config';
import {sha256HexSync} from '@threadnote/platform/sha256';
import {codeGraphCitationSourceKey, readCodeGraphCitationSources} from '@threadnote/graph/citation/source';
import {retrieveContextBriefSourceEvidence, type ContextBriefSourceEvidenceRequest} from './graph/source_evidence.js';
import {projectContextBriefAgentView} from './projector.js';
import type {
  ProjectedContextBriefV1,
  SemanticContextKnowledgeV1,
  SemanticContextSourceBindingV1,
  SemanticContextSymbolTarget,
  ContextBriefMemoryRetrievalV1,
} from './types.js';

/** Human-readable text is a presentation channel; compose from the validated structured evidence. */
export function projectSemanticContextKnowledge(
  projected: ProjectedContextBriefV1,
  binding: SemanticContextSourceBindingV1 | null,
): SemanticContextKnowledgeV1 {
  return binding === null
    ? {scope: 'document', binding: null, brief: null, gaps: ['semantic-graph-source-unbound']}
    : {scope: 'document', binding, brief: projectContextBriefAgentView(projected.structuredContent, true), gaps: []};
}

type AgentViewMemory = NonNullable<NonNullable<SemanticContextKnowledgeV1['brief']>['durableDecisions']>[number];

/** A card without its citation detail; freshness and precise status still carry the citation outcome. */
function withoutCitationDetails(memory: AgentViewMemory): AgentViewMemory {
  const {citationActions, citationSummary, codeRelations, ...rest} = memory;
  return citationActions === undefined && citationSummary === undefined && codeRelations === undefined
    ? memory
    : {...rest, citationDetailsOmitted: true};
}

/**
 * Preserve complete validated guidance before optional graph detail or follow-up actions. As a last stage before
 * the brief is dropped, `omitCitationDetails` removes card citation detail and staleness entries that only repeat
 * a card's own stale or unknown label.
 */
export function compactSemanticContextKnowledge(
  knowledge: SemanticContextKnowledgeV1,
  options: {readonly omitFollowUps?: boolean; readonly omitCitationDetails?: boolean} = {},
): SemanticContextKnowledgeV1 {
  const brief = knowledge.brief;
  if (!brief || ((brief.activeHandoffs?.length ?? 0) === 0 && (brief.durableDecisions?.length ?? 0) === 0))
    return knowledge;
  const graph = brief.graph;
  const omitGraph =
    graph !== undefined &&
    ((graph.cards?.length ?? 0) > 0 ||
      (graph.contracts?.length ?? 0) > 0 ||
      (graph.sources?.length ?? 0) > 0 ||
      graph.continuation !== undefined);
  const followUps = options.omitFollowUps ? brief.recommendedFollowUps : undefined;
  const omitFollowUps = (followUps?.length ?? 0) > 0;
  const cards = [...(brief.activeHandoffs ?? []), ...(brief.durableDecisions ?? [])];
  const labeled = new Set(
    EffectArray.map(
      EffectArray.filter(cards, card => card.freshness !== 'fresh'),
      card => card.uri,
    ),
  );
  const issues = brief.stalenessAndConflicts ?? [];
  const keptIssues = options.omitCitationDetails
    ? EffectArray.filter(
        issues,
        issue =>
          (issue.kind !== 'stale-memory' && issue.kind !== 'unknown-memory-freshness') ||
          issue.uris.length === 0 ||
          !EffectArray.every(issue.uris, uri => labeled.has(uri)),
      )
    : issues;
  const omitCitations =
    options.omitCitationDetails === true &&
    (keptIssues.length < issues.length || EffectArray.some(cards, card => withoutCitationDetails(card) !== card));
  if (!omitGraph && !omitFollowUps && !omitCitations) return knowledge;
  const {answer: _answer, ...withoutDerivedAnswer} = brief;
  const omissions = brief.output?.omissions;
  return {
    ...knowledge,
    brief: {
      ...withoutDerivedAnswer,
      // These omitted optional bundles are counted below, not reported as absent evidence.
      ...(omitGraph ? {graph: {}} : {}),
      ...(omitFollowUps ? {recommendedFollowUps: []} : {}),
      ...(omitCitations
        ? {
            ...(brief.activeHandoffs
              ? {activeHandoffs: EffectArray.map(brief.activeHandoffs, withoutCitationDetails)}
              : {}),
            ...(brief.durableDecisions
              ? {durableDecisions: EffectArray.map(brief.durableDecisions, withoutCitationDetails)}
              : {}),
            ...(brief.stalenessAndConflicts ? {stalenessAndConflicts: keptIssues} : {}),
          }
        : {}),
      evidenceState: brief.evidenceState === 'sufficient' ? 'partial' : brief.evidenceState,
      output: {
        truncated: true,
        omissions: {
          ...omissions,
          ...(omitGraph
            ? {
                graphCards: (omissions?.graphCards ?? 0) + (graph?.cards?.length ?? 0),
                graphContracts: (omissions?.graphContracts ?? 0) + (graph?.contracts?.length ?? 0),
                sourceExcerpts: (omissions?.sourceExcerpts ?? 0) + (graph?.sources?.length ?? 0),
              }
            : {}),
          ...(omitFollowUps
            ? {recommendedFollowUps: (omissions?.recommendedFollowUps ?? 0) + (followUps?.length ?? 0)}
            : {}),
          ...(omitCitations && keptIssues.length < issues.length
            ? {stalenessAndConflicts: (omissions?.stalenessAndConflicts ?? 0) + issues.length - keptIssues.length}
            : {}),
        },
      },
    },
    gaps: [...new Set([...knowledge.gaps, 'knowledge-output-budget-exhausted'])],
  };
}

/** The graph side of one semantic disk join: the exact repository, worktree, snapshot and path hashes. */
export interface SemanticContextSourceGraph {
  readonly identity: RepositoryIdentity;
  readonly repositoryId: string;
  readonly snapshot: Pick<CodeGraphQueryResult['snapshot'], 'id' | 'worktreeId' | 'commit'>;
  readonly freshness: CodeGraphQueryResult['freshness'];
  /** Graph content hashes recorded for the observed path; the join requires exactly one. */
  readonly contentHashes: (path: string) => readonly string[];
}

/**
 * The LSP-owned disk join of one semantic observation to the same graph bytes. It reads only the current
 * worktree file (no commit fallback) and binds it only when those bytes are the observed content.
 * The bytes are returned with a binding so a caller can apply its own line-number rules to them.
 */
export const bindSemanticContextSource = Effect.fn('context.bindSemanticSource')(function* (
  graph: SemanticContextSourceGraph,
  evidence: Evidence,
) {
  const path = yield* Path.Path;
  const observed = evidence.observation;
  const worktree = canonicalFileUri((yield* path.toFileUrl(graph.identity.repoRoot)).href);
  const target = yield* path.fromFileUrl(new URL(observed.uri));
  const project = yield* path.fromFileUrl(new URL(observed.project));
  const relative = EffectArray.join(EffectString.split(path.sep)(path.relative(graph.identity.repoRoot, target)), '/');
  const hashes = [...new Set(graph.contentHashes(relative))];
  const unbound = {binding: null, bytes: undefined} as const;
  if (!(
    evidence.basis === 'semantic' &&
    observed.view.kind === 'disk' &&
    observed.worktree === worktree &&
    graph.repositoryId === graph.identity.repositoryId &&
    graph.snapshot.worktreeId === graph.identity.worktreeId &&
    graph.snapshot.commit === graph.identity.headCommit &&
    graph.freshness === 'current' &&
    (project === graph.identity.repoRoot || EffectString.startsWith(graph.identity.repoRoot + path.sep)(project)) &&
    EffectString.startsWith(project + path.sep)(target) &&
    hashes.length === 1 &&
    relative !== '' &&
    !EffectString.startsWith('../')(relative) &&
    !path.isAbsolute(relative)
  ))
    return unbound;
  const source = {repositoryPath: relative, expectedContentHash: hashes[0], requireBytes: true};
  const resolved = yield* readCodeGraphCitationSources({
    allowCommitFallback: false,
    objectFormat: graph.identity.objectFormat,
    repositoryRoot: graph.identity.repoRoot,
    sourceCommit: graph.snapshot.commit,
    retainedBytesLimit: 4 * 1024 * 1024,
    sources: [source],
  });
  const bytes = resolved.get(codeGraphCitationSourceKey(source));
  if (bytes === undefined || sha256HexSync(bytes) !== observed.content) return unbound;
  const binding: SemanticContextSourceBindingV1 = {
    version: 1,
    scope: 'document',
    observation: sha256HexSync(observationKey(observed)),
    semanticContent: observed.content,
    graph: {
      repositoryId: graph.identity.repositoryId,
      snapshotId: graph.snapshot.id,
      path: relative,
      contentHash: hashes[0],
    },
  };
  return {binding, bytes};
});

/** Bind a document, without treating graph edges or memory as compiler facts. No commit fallback is permitted. */
export const retrieveSemanticContextSourceEvidence = Effect.fn('context.semanticSourceEvidence')(function* (
  request: ContextBriefSourceEvidenceRequest,
  evidence: Evidence,
) {
  const {binding} = yield* bindSemanticContextSource(
    {
      identity: request.identity,
      repositoryId: request.result.repository.repositoryId,
      snapshot: request.result.snapshot,
      freshness: request.result.freshness,
      contentHashes: path =>
        EffectArray.map(
          EffectArray.filter(request.result.nodes, node => node.path === path),
          node => node.contentHash,
        ),
    },
    evidence,
  );
  return {
    binding,
    source:
      binding === null
        ? {excerpts: [], gaps: ['semantic-graph-source-unbound']}
        : yield* retrieveContextBriefSourceEvidence(request),
  };
});

/** @internal Only complete effective-path SQL rows may enter this exact-range join. */
export function selectSemanticContextSymbol(
  bytes: Uint8Array,
  evidence: Evidence,
  target: SemanticContextSymbolTarget,
  nodes: readonly CodeGraphQueryNode[],
  binding: SemanticContextSourceBindingV1,
): {readonly nodeId: string | null; readonly gap?: string} {
  const fail = (gap: string) => ({nodeId: null, gap});
  if (
    target.evidence.basis !== 'semantic' ||
    evidence.basis !== 'semantic' ||
    observationKey(target.evidence.observation) !== observationKey(evidence.observation) ||
    binding.observation !== sha256HexSync(observationKey(evidence.observation)) ||
    target.uri !== evidence.observation.uri ||
    sha256HexSync(bytes) !== evidence.observation.content
  )
    return fail('semantic-symbol-observation-unbound');
  let text: string;
  try {
    text = new TextDecoder('utf-8', {fatal: true, ignoreBOM: true}).decode(bytes);
  } catch {
    return fail('semantic-symbol-range-invalid');
  }
  if (/[\u2028\u2029]/u.test(text)) return fail('semantic-symbol-line-separator-unsupported');
  const span = (range: SemanticContextSymbolTarget['range']) => ({
    line: range.start.line + 1,
    column: range.start.character + 1,
    endLine: range.end.line + 1,
    endColumn: range.end.character + 1,
  });
  const canonicalizer = createCodeGraphSourceSpanCanonicalizer(text);
  const full = canonicalizer.fragment(span(target.range));
  const selection = canonicalizer.fragment(span(target.selectionRange ?? target.range));
  if (
    !full.ok ||
    !selection.ok ||
    full.fragment.startOffset === full.fragment.endOffset ||
    selection.fragment.startOffset < full.fragment.startOffset ||
    selection.fragment.endOffset > full.fragment.endOffset
  )
    return fail('semantic-symbol-range-invalid');
  // selectSymbolsByPaths has exactly one ROW_NUMBER <= min(500, limit) bound
  // after the effective current/base UNION (override/deletion handling), and no
  // later filtering. For one requested path, <500 proves that SQL set exhausted;
  // at 500 it cannot prove exhaustion and must abstain. This is not valid for
  // task-search, traversal cards or a caller-truncated node list.
  if (nodes.length >= 500) return fail('semantic-symbol-lookup-incomplete');
  if (
    EffectArray.some(nodes, node => node.path !== binding.graph.path || node.contentHash !== binding.graph.contentHash)
  )
    return fail('semantic-symbol-source-unbound');
  if (EffectArray.some(nodes, node => !canonicalizer.fragment(node.span).ok))
    return fail('semantic-symbol-lookup-incomplete');
  const offsets = (node: CodeGraphQueryNode) => {
    const fragment = canonicalizer.fragment(node.span);
    return fragment.ok ? fragment.fragment : undefined;
  };
  const exact = EffectArray.filter(nodes, node => {
    const fragment = offsets(node);
    return (
      fragment !== undefined &&
      fragment.startOffset === full.fragment.startOffset &&
      fragment.endOffset === full.fragment.endOffset
    );
  });
  // Providers that report only the name (a plain Location), or a full range with other extent than the graph
  // declaration (for example with attributes or comments), join through the declared name instead. The name is
  // read from the bound bytes, the declaration must contain it, and the two full extents must nest.
  const name = EffectString.slice(selection.fragment.startOffset, selection.fragment.endOffset)(text);
  const named =
    exact.length > 0 || !/^[\p{L}\p{Nl}_$][\p{L}\p{Nl}\p{Mn}\p{Mc}\p{Nd}\p{Pc}$]*$/u.test(name)
      ? []
      : EffectArray.filter(nodes, node => {
          const fragment = offsets(node);
          return (
            fragment !== undefined &&
            node.name === name &&
            fragment.startOffset <= selection.fragment.startOffset &&
            fragment.endOffset >= selection.fragment.endOffset &&
            ((fragment.startOffset <= full.fragment.startOffset && fragment.endOffset >= full.fragment.endOffset) ||
              (fragment.startOffset >= full.fragment.startOffset && fragment.endOffset <= full.fragment.endOffset))
          );
        });
  const matches = exact.length > 0 ? exact : named;
  if (matches.length !== 1)
    return fail(matches.length > 1 ? 'semantic-symbol-target-ambiguous' : 'semantic-symbol-target-unresolved');
  return /^cgs_[0-9a-f]{32}$/u.test(matches[0].id)
    ? {nodeId: matches[0].id}
    : fail('semantic-symbol-target-unresolved');
}

/**
 * Join only the current same-document definition: its exact full range, or else its declared name inside one
 * declaration. Never a lexical container.
 */
export const retrieveSemanticContextSymbol = Effect.fn('context.semanticSymbol')(function* (
  config: RuntimeConfig,
  request: ContextBriefSourceEvidenceRequest,
  evidence: Evidence,
  target: SemanticContextSymbolTarget | null,
  binding: SemanticContextSourceBindingV1 | null,
) {
  if (!binding || !target) return {nodeId: null, gap: 'semantic-symbol-target-unavailable'} as const;
  const query = yield* CodeGraphQueryService;
  const store = yield* CodeGraphStore;
  const readStatus = () =>
    query.status(config.agentContextHome, request.identity.repoRoot, {
      manifestPath: config.manifestPath,
      requestMaintenance: false,
    });
  const matchesBinding = (status: CodeGraphStatus) =>
    status.freshness === 'current' &&
    !status.stale &&
    status.identity.repositoryId === request.identity.repositoryId &&
    status.identity.worktreeId === request.identity.worktreeId &&
    status.readySnapshot?.id === binding.graph.snapshotId;
  const status = request.observedStatus ?? (yield* readStatus());
  if (!matchesBinding(status)) return {nodeId: null, gap: 'semantic-symbol-snapshot-unbound'} as const;
  const source = {
    repositoryPath: binding.graph.path,
    expectedContentHash: binding.graph.contentHash,
    requireBytes: true,
  };
  const resolved = yield* readCodeGraphCitationSources({
    allowCommitFallback: false,
    objectFormat: request.identity.objectFormat,
    repositoryRoot: request.identity.repoRoot,
    sourceCommit: request.result.snapshot.commit,
    retainedBytesLimit: 4 * 1024 * 1024,
    sources: [source],
  });
  const bytes = resolved.get(codeGraphCitationSourceKey(source));
  if (!bytes) return {nodeId: null, gap: 'semantic-symbol-source-unbound'} as const;
  const groups = yield* store.withSession(
    status.databasePath,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      // Existing-only sessions use a writable client fenced by query_only. Its
      // default BEGIN IMMEDIATE would request a forbidden write transaction.
      // Keep base identity and effective rows in one deferred read view.
      return yield* withCodeGraphDeferredTransaction(
        sql,
        store.searchSymbolsByPaths(status.databasePath, binding.graph.snapshotId, [binding.graph.path], 500),
      );
    }),
    {existingOnly: true, readOnly: true},
  );
  // Independently reobserve scope, snapshot, and freshness after the effective rows have been read.
  const closing = yield* readStatus();
  if (!matchesBinding(closing) || closing.databasePath !== status.databasePath)
    return {nodeId: null, gap: 'semantic-symbol-snapshot-unbound'} as const;
  if (groups.length !== 1) return {nodeId: null, gap: 'semantic-symbol-lookup-incomplete'} as const;
  return selectSemanticContextSymbol(bytes, evidence, target, groups[0], binding);
});

/** Bound canonical citation kinds keep true file constraints without admitting other symbols. */
export function filterSemanticContextMemory(
  memory: ContextBriefMemoryRetrievalV1,
  nodeId: string,
  graph: SemanticContextSourceBindingV1['graph'],
  repositoryIdentityKind: 'local' | 'remote',
): ContextBriefMemoryRetrievalV1 {
  const candidates = EffectArray.flatMap(memory.candidates, candidate => {
    const matches = EffectArray.filter(
      candidate.codeLinkMatches ?? [],
      match =>
        match.anchorNodeId === nodeId &&
        match.anchorPath === graph.path &&
        EffectArray.some(
          candidate.codeCitations,
          citation =>
            citation.id === match.citationId &&
            citation.path === graph.path &&
            citation.repositoryId === graph.repositoryId &&
            citation.repositoryIdentityKind === repositoryIdentityKind &&
            (citation.target.kind === 'file' || citation.target.nodeId === nodeId),
        ),
    );
    return matches.length === 0 ? [] : [{...candidate, codeLinkMatches: matches}];
  });
  return {
    ...memory,
    candidates,
    ...(memory.codeAnchorCoverage
      ? {
          codeAnchorCoverage: {...memory.codeAnchorCoverage, matchedMemories: candidates.length},
        }
      : {}),
    // The existing recall API has bounded shared selector lanes. Filtering cannot
    // prove that an applicable file citation was not crowded out by other symbols.
    gaps: [
      ...new Set([
        ...EffectArray.filter(memory.gaps, gap => gap !== 'code-anchor-recall-no-active-memory'),
        'semantic-symbol-memory-coverage-incomplete',
      ]),
    ],
  };
}
