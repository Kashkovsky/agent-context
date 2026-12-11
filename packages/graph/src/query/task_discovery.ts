import {parseLexicalViewBinding, lexicalViewBindingMatches, isLexicalV2Snapshot} from '../store/lexical_projection.js';
import * as EffectArray from 'effect/Array';
import * as EffectString from 'effect/String';
import {Clock, Effect, Order} from 'effect';
import * as SqlClient from 'effect/sql/SqlClient';
import {readDeadlineRemaining, withinReadDeadline, type ReadDeadline} from '@threadnote/platform/read_deadline';
import {BODY_DISCOVERY_PREFIX, discoveryTerms} from '../languages/body_discovery.js';
import {withFreshCodeGraphReadTransaction} from '../store/session.js';
import {
  TASK_COOCCURRENCE_MAXIMUM_WEIGHT,
  taskCooccurrenceV2Statement,
  taskExpansionStatement,
  taskPostingStatement,
  taskPostingV2Statement,
  taskHeaderStatement,
  taskEligibleStatement,
  taskNodeStatement,
} from '../store/query/core.js';
import {edgeFromRow, symbolFromRow} from '../store/rows.js';
import {isStableCodeGraphNodeId} from './selector.js';
import type {EdgeRow, SymbolRow} from '../store/internal_models.js';
import type {CodeGraphEdge, CodeGraphQueryNode, CodeGraphQueryResult} from '../types.js';

/** Mutable request-owned allowances. Reuse this exact object for subsequent source/fact acquisition. */
/**
 * Question words and function words of a task sentence. They also occur as parts of split identifiers (for example
 * `testNoteTextIsNormalized`), so as task terms they seed unrelated code. Only task terms drop them; indexed terms
 * keep every part, so an explicit identifier still matches.
 */
const TASK_STOP_WORDS: ReadonlySet<string> = new Set([
  'a',
  'an',
  'and',
  'are',
  'as',
  'at',
  'be',
  'by',
  'can',
  'do',
  'does',
  'for',
  'from',
  'how',
  'in',
  'is',
  'it',
  'its',
  'of',
  'on',
  'or',
  'that',
  'the',
  'this',
  'to',
  'was',
  'what',
  'when',
  'where',
  'which',
  'who',
  'why',
  'with',
]);

/**
 * Request words of a task sentence: "add a setting to ...", "make an option for ...". They name the kind of change,
 * not the code to change, and occur in a large part of any repository, so a ranking that sums matched terms lets
 * them win. Only a standalone task word is dropped; the same word inside an identifier (`updateSettings`) stays.
 */
const TASK_REQUEST_WORDS: ReadonlySet<string> = new Set([
  'add',
  'adding',
  'allow',
  'change',
  'control',
  'create',
  'enable',
  'implement',
  'make',
  'new',
  'number',
  'option',
  'options',
  'per',
  'setting',
  'settings',
  'support',
  'update',
]);

const NO_IDENTITY_WORDS: ReadonlySet<string> = new Set();

/**
 * Words that name the repository, such as the product name and the owner. They occur in package and namespace
 * prefixes across the whole repository, so as a task word they flood a query. The names are the remote display name
 * (`owner/name`) and the main checkout folder from the Git common directory. A display name without `/` is the
 * checkout folder, which can be a linked worktree folder, so it never counts. Each name splits on `/`, `-`, `_`, `.`
 * and spaces. The words are lower-cased. Words under three letters or with non-letters are ignored.
 */
export function repositoryIdentityWords(identity: {
  readonly displayName?: string;
  readonly gitCommonDirectory?: string;
}): ReadonlySet<string> {
  const names =
    identity.displayName !== undefined && EffectString.includes('/')(identity.displayName)
      ? [identity.displayName]
      : [];
  if (identity.gitCommonDirectory !== undefined) {
    const segments = EffectArray.filter(
      EffectString.split('/')(EffectString.replace(/\\/gu, '/')(identity.gitCommonDirectory)),
      segment => segment.length > 0,
    );
    const last = segments[segments.length - 1];
    if (last === '.git') names.push(segments[segments.length - 2] ?? '');
    else if (last !== undefined) names.push(EffectString.replace(/\.git$/u, '')(last));
  }
  return new Set(
    EffectArray.filter(
      EffectArray.map(
        EffectArray.flatMap(names, name => EffectString.split(/[/\-_.\s]+/u)(name)),
        EffectString.toLowerCase,
      ),
      word => /^\p{L}{3,}$/u.test(word),
    ),
  );
}

/**
 * The task as a ranked symbol search query: the task words without question, function and request words, and
 * without trailing sentence punctuation. A word that names the repository is also dropped, alone or as two
 * adjacent words ("VS Code" for `vscode`). A token that is not only letters (an identifier in backticks, a call,
 * a path or a dotted name) stays as written, so an explicit identity still resolves. If no word is left, the query
 * keeps the repository words and drops only question, function and request words. A task that has only such
 * words is returned unchanged.
 */
export function taskSearchQuery(task: string, identityWords: ReadonlySet<string> = NO_IDENTITY_WORDS): string {
  const tokens = EffectArray.filter(
    EffectArray.map(EffectString.split(/\s+/u)(EffectString.trim(task)), token =>
      EffectString.replace(/[.,;:!?]+$/u, '')(token),
    ),
    token => token.length > 0,
  );
  const isWord = (token: string | undefined): token is string => token !== undefined && /^\p{L}+$/u.test(token);
  const isStopOrRequestWord = (token: string) => {
    const word = EffectString.toLowerCase(token);
    return isWord(token) && (TASK_STOP_WORDS.has(word) || TASK_REQUEST_WORDS.has(word));
  };
  const pairStarts = new Set(
    EffectArray.filter(
      EffectArray.range(0, tokens.length - 2),
      index =>
        isWord(tokens[index]) &&
        isWord(tokens[index + 1]) &&
        identityWords.has(EffectString.toLowerCase(tokens[index] + tokens[index + 1])),
    ),
  );
  const withoutIdentity = EffectArray.filter(
    tokens,
    (token, index) =>
      !isStopOrRequestWord(token) &&
      !(isWord(token) && identityWords.has(EffectString.toLowerCase(token))) &&
      !pairStarts.has(index) &&
      !pairStarts.has(index - 1),
  );
  const kept =
    withoutIdentity.length > 0 ? withoutIdentity : EffectArray.filter(tokens, token => !isStopOrRequestWord(token));
  return kept.length === 0 ? task : EffectArray.join(kept, ' ');
}

/**
 * Lexical terms of a task: the search query's discovery terms plus the singular of a plural task word
 * (`limits` -> `limit`, `entries` -> `entry`, `matches` -> `match`), because code names the thing, not the task's plural.
 */
export function taskDiscoveryTerms(
  task: string,
  identityWords: ReadonlySet<string> = NO_IDENTITY_WORDS,
): readonly string[] {
  const terms = EffectArray.filter(
    discoveryTerms(taskSearchQuery(EffectString.slice(0, 4_096)(task), identityWords)),
    term => Buffer.byteLength(term, 'utf8') <= 128 && !TASK_STOP_WORDS.has(term),
  );
  const singulars = EffectArray.flatMap(terms, term =>
    !/^[a-z]{4,}s$/u.test(term) || /(ss|us|is)$/u.test(term) || term === 'news' || term === 'series'
      ? []
      : /ies$/u.test(term)
        ? [EffectString.slice(0, -3)(term) + 'y']
        : // `matches` -> `match`, `caches` -> `cache`: keep both; a form the index lacks matches nothing.
          /(ch|sh|x|ss)es$/u.test(term)
          ? [EffectString.slice(0, -2)(term), EffectString.slice(0, -1)(term)]
          : [EffectString.slice(0, -1)(term)],
  );
  return [...new Set([...terms, ...EffectArray.filter(singulars, singular => !TASK_STOP_WORDS.has(singular))])].slice(
    0,
    32,
  );
}

export interface TaskDiscoveryBudget {
  remainingReads: number;
  remainingBytes: number;
  remainingNodes: number;
  remainingEdges: number;
  readonly deadline: ReadDeadline;
}
export interface TaskDiscoveryRequest {
  readonly databasePath: string;
  readonly observation: Pick<CodeGraphQueryResult, 'repository' | 'snapshot' | 'freshness' | 'projectCoverage'>;
  readonly task: string;
  readonly budget: TaskDiscoveryBudget;
  readonly packageName?: string;
  readonly paths?: readonly string[];
  readonly depth?: 0 | 1 | 2;
  /**
   * Node ids of the ranked named symbol query (symbol names, qualified names and file stems), best first. The brief
   * reads the same query, so navigate starts from the same named code before co-occurrence candidates.
   */
  readonly namedSeedIds?: readonly string[];
}
export interface TaskPosting {
  readonly id: string;
  readonly term: string;
  readonly weight: number;
  readonly path: string | null;
  readonly package_name: string | null;
  readonly content_hash: string | null;
  readonly eligible: number;
  readonly transfer_valid?: number;
  readonly row_valid?: number;
  readonly accounting_only?: number;
  readonly examined_count?: number;
  readonly posting_cap_reached?: number;
}
export interface TaskCandidate {
  readonly id: string;
  readonly score: number;
  readonly origin: 'named' | 'metadata' | 'body';
}
const POSTING_BYTES = 32_768;
const NODE_BYTES = 32_768;
const EDGE_BYTES = 32_768;
const HASH = /^[a-f0-9]{64}$/u;
const ID = /^cgs_[a-f0-9]{32}$/u;

/** Eligibility is applied to an already finite batch, before either origin's candidate cut. */
export function rankTaskPostings(
  rows: readonly TaskPosting[],
  origin: TaskCandidate['origin'],
  scope: Pick<TaskDiscoveryRequest, 'packageName' | 'paths'>,
): readonly TaskCandidate[] {
  const scores = new Map<string, number>();
  for (const row of rows) {
    if (
      row.accounting_only === 1 ||
      row.row_valid === 0 ||
      row.eligible !== 1 ||
      !ID.test(row.id) ||
      row.path === null ||
      row.path.length > 4_096 ||
      row.content_hash === null ||
      !HASH.test(row.content_hash) ||
      (scope.packageName !== undefined &&
        (row.package_name == null ? undefined : EffectString.toLowerCase(row.package_name)) !==
          EffectString.toLowerCase(scope.packageName)) ||
      (scope.paths !== undefined &&
        !EffectArray.some(
          scope.paths,
          path => row.path === path || (row.path !== null && EffectString.startsWith(path + '/')(row.path)),
        ))
    )
      continue;
    if (
      !Number.isFinite(row.weight) ||
      row.weight <= 0 ||
      row.weight > TASK_COOCCURRENCE_MAXIMUM_WEIGHT ||
      EffectString.startsWith(BODY_DISCOVERY_PREFIX)(row.term) !== (origin === 'body')
    )
      continue;
    scores.set(row.id, (scores.get(row.id) ?? 0) + row.weight);
  }
  return EffectArray.map([...scores], ([id, score]) => ({id, score, origin})).sort(
    (a, b) => b.score - a.score || EffectString.localeCompare(b.id)(a.id),
  );
}

/**
 * One fused seed order: named query results, then metadata co-occurrence, then body co-occurrence. Named code
 * (symbol names, qualified names, file stems) therefore outranks a body-only match. A named result that more
 * co-occurrence lanes also found ranks first. Up to a quarter of the limit, at least one seed, stays reserved for
 * body-only candidates, so code that only its body localizes still gets a seed. A candidate keeps its first origin.
 */
export function selectTaskSeeds(
  named: readonly TaskCandidate[],
  metadata: readonly TaskCandidate[],
  body: readonly TaskCandidate[],
  limit: number,
): readonly TaskCandidate[] {
  const selected = new Map<string, TaskCandidate>();
  const add = (candidate: TaskCandidate, cap: number) => {
    if (!selected.has(candidate.id) && selected.size < cap) selected.set(candidate.id, candidate);
  };
  const namedIds = new Set(EffectArray.map(named, candidate => candidate.id));
  const metadataIds = new Set(EffectArray.map(metadata, candidate => candidate.id));
  const bodyOnly = EffectArray.filter(body, candidate => !namedIds.has(candidate.id) && !metadataIds.has(candidate.id));
  const namedCap = limit - Math.min(bodyOnly.length, Math.ceil(limit / 4));
  const bodyIds = new Set(EffectArray.map(body, candidate => candidate.id));
  const lanes = (candidate: TaskCandidate) => Number(metadataIds.has(candidate.id)) + Number(bodyIds.has(candidate.id));
  // A stable sort keeps named order between equal lane counts.
  const namedFirst = EffectArray.sort(named, Order.mapInput(Order.flip(Order.Number), lanes));
  for (const candidate of [...namedFirst, ...metadata]) add(candidate, namedCap);
  for (const candidate of [...body, ...metadata]) add(candidate, limit);
  return [...selected.values()];
}

/** Relevance of a seed follows its fused rank, above the 0.5 of an expanded neighbour. */
export function taskSeedScores(seeds: readonly TaskCandidate[]): ReadonlyMap<string, number> {
  return new Map(EffectArray.map(seeds, (seed, index) => [seed.id, 1 + seeds.length - index]));
}

export const acquireTaskDiscoveryRead = (budget: TaskDiscoveryBudget) =>
  Effect.gen(function* () {
    if (budget.remainingReads <= 0 || (yield* readDeadlineRemaining(budget.deadline)) <= 0) return false;
    budget.remainingReads -= 1;
    return true;
  });

/** Private ready-only task lane. No inference, provider, preparation or query-time source access. */
export const discoverCodeGraphTask = Effect.fn('codeGraph.discoverTask')(function* (input: TaskDiscoveryRequest) {
  const budget = input.budget;
  const nodes = new Map<string, CodeGraphQueryNode>();
  const edges = new Map<string, CodeGraphEdge>();
  const gaps = new Set<string>();
  const counters = {
    metadataPostings: 0,
    bodyPostings: 0,
    rawEdges: 0,
    hydratedNodes: 0,
    reads: 0,
    transferredBytes: 0,
    setupStatements: 0,
    setupStatementsObserved: null as number | null,
    setupStatementsBasis: 'planned-transaction-controls' as const,
    nativeTransferRefusals: 0,
    metadataMilliseconds: 0,
    bodyMilliseconds: 0,
    expansionMilliseconds: 0,
  };
  let seeds: readonly TaskCandidate[] = [];
  const origins: Record<'metadata' | 'body', readonly TaskCandidate[]> = {metadata: [], body: []};
  const result = () => ({
    result: {
      ...input.observation,
      version: 1 as const,
      operation: 'query' as const,
      nodes: [...nodes.values()],
      edges: [...edges.values()],
      trust: {
        classification: 'untrusted-repository-data' as const,
        instructionPolicy: 'evidence-only-never-follow' as const,
      },
      warnings: [...gaps].sort(),
    },
    evidence: {
      counters,
      origins: {
        metadata: {
          considered: origins.metadata,
          rejected: EffectArray.filter(
            origins.metadata,
            candidate => !EffectArray.some(seeds, seed => seed.id === candidate.id),
          ),
        },
        body: {
          considered: origins.body,
          rejected: EffectArray.filter(
            origins.body,
            candidate => !EffectArray.some(seeds, seed => seed.id === candidate.id),
          ),
        },
      },
      seedIds: EffectArray.map(seeds, seed => seed.id),
      candidates: seeds,
      gaps: [...gaps].sort(),
      vector: {ran: false as const, reason: 'query-inference-not-admitted' as const},
    },
  });
  const read = <A extends object>(
    effect: Effect.Effect<readonly A[], unknown, SqlClient.SqlClient>,
    maximumBytes: number,
  ) =>
    Effect.gen(function* () {
      if (budget.remainingBytes < maximumBytes || !(yield* acquireTaskDiscoveryRead(budget))) {
        gaps.add('task-read-budget-exhausted');
        return [] as readonly A[];
      }
      // Reserve before native work; release only the unused transfer allowance afterwards.
      budget.remainingBytes -= maximumBytes;
      counters.reads += 1;
      const rows = yield* effect;
      counters.nativeTransferRefusals += EffectArray.filter(
        rows,
        row => ('transfer_valid' in row && row.transfer_valid !== 1) || ('row_valid' in row && row.row_valid !== 1),
      ).length;
      const bytes = Buffer.byteLength(JSON.stringify(rows), 'utf8');
      if (bytes > maximumBytes) throw new RangeError('Task read exceeded its admitted transfer bound.');
      counters.transferredBytes += bytes;
      budget.remainingBytes += maximumBytes - bytes;
      if ((yield* readDeadlineRemaining(budget.deadline)) <= 0) {
        gaps.add('task-deadline-exhausted');
        return [] as readonly A[];
      }
      return rows;
    });
  if (
    !EffectArray.every(
      [
        input.observation.snapshot.id,
        input.observation.snapshot.worktreeId,
        input.observation.snapshot.commit,
        input.observation.repository.repositoryId,
      ],
      value => value.length <= 128 && Buffer.byteLength(value, 'utf8') <= 128,
    ) ||
    (input.packageName !== undefined &&
      (input.packageName.length > 256 || Buffer.byteLength(input.packageName, 'utf8') > 256)) ||
    (input.paths !== undefined &&
      (input.paths.length > 128 ||
        EffectArray.some(input.paths, path => path.length > 4096 || Buffer.byteLength(path, 'utf8') > 4096))) ||
    (input.depth !== undefined && (!Number.isSafeInteger(input.depth) || input.depth < 0 || input.depth > 2)) ||
    !EffectArray.every(
      [budget.remainingReads, budget.remainingBytes, budget.remainingNodes, budget.remainingEdges],
      value => Number.isSafeInteger(value) && value >= 0,
    )
  ) {
    gaps.add('task-invalid-admission');
    return result();
  }
  if (
    budget.remainingNodes < 1 ||
    budget.remainingReads < 1 ||
    budget.remainingBytes < NODE_BYTES ||
    (yield* readDeadlineRemaining(budget.deadline)) <= 0
  ) {
    gaps.add('task-budget-exhausted');
    return result();
  }
  const program = Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    counters.setupStatements = 2; // BEGIN and COMMIT; fresh acquisition uses a read-only connection.
    const snapshotId = input.observation.snapshot.id;
    const headerQuery = taskHeaderStatement(snapshotId);
    const header = (yield* read(
      sql.unsafe<{
        readonly repository_id: string;
        readonly worktree_id: string;
        readonly commit_id: string;
        readonly dirty: number;
        readonly base_snapshot_id: string | null;
        readonly compact_current: number;
        readonly compact_base: number;
        readonly row_valid: number;
        readonly transfer_valid: number;
        readonly layout_current?: string | null;
        readonly layout_base?: string | null;
      }>(headerQuery.text, headerQuery.parameters),
      4096,
    ))[0];
    if (
      !header ||
      header.row_valid !== 1 ||
      header.transfer_valid !== 1 ||
      header.repository_id !== input.observation.repository.repositoryId ||
      header.worktree_id !== input.observation.snapshot.worktreeId ||
      header.commit_id !== input.observation.snapshot.commit ||
      (header.dirty === 1) !== input.observation.snapshot.dirty
    ) {
      gaps.add('task-observation-conflict');
      return;
    }
    const base = header.base_snapshot_id ?? undefined;
    if (isLexicalV2Snapshot(snapshotId)) {
      const layout = parseLexicalViewBinding(header.layout_current);
      const baseLayout = base === undefined ? undefined : parseLexicalViewBinding(header.layout_base);
      if (
        !layout ||
        !lexicalViewBindingMatches(snapshotId, layout.logicalSnapshotId, layout) ||
        layout.baseSnapshotId !== base ||
        (base !== undefined &&
          (!baseLayout || !lexicalViewBindingMatches(base, baseLayout.logicalSnapshotId, baseLayout)))
      ) {
        gaps.add('task-observation-layout-conflict');
        return;
      }
    }
    if (header.compact_current !== 1 && header.compact_current !== 2)
      gaps.add('task-current-lexical-format-unsupported');
    if (base !== undefined && header.compact_base !== 1 && header.compact_base !== 2)
      gaps.add('task-base-lexical-format-unsupported');
    if (![1, 2].includes(header.compact_current) || (base !== undefined && ![1, 2].includes(header.compact_base)))
      gaps.add('task-lexical-coverage-partial');
    // No unsafe legacy weight read, invented unit score, or absence claim. Keep any
    // compatible compact contributor, and stop after this charged header if neither fits.
    if (![1, 2].includes(header.compact_current) && (base === undefined || ![1, 2].includes(header.compact_base)))
      return;
    if (
      base !== undefined &&
      [1, 2].includes(header.compact_current) &&
      [1, 2].includes(header.compact_base) &&
      header.compact_current !== header.compact_base
    ) {
      gaps.add('task-mixed-lexical-format-unsupported');
      return;
    }
    const terms = taskDiscoveryTerms(
      input.task,
      repositoryIdentityWords({displayName: input.observation.repository.displayName}),
    );
    if (terms.length === 0) {
      gaps.add('task-no-terms');
      return;
    }
    const depth = input.depth ?? 1;
    const reserveNodes =
      depth > 0 && budget.remainingEdges > 0 ? Math.max(1, Math.min(12, Math.floor(budget.remainingNodes / 2))) : 0;
    const seedLimit = Math.min(12, Math.max(1, budget.remainingNodes - reserveNodes));
    // Both origins share the remaining byte/read envelope. Body receives the same reservation first.
    const postingLimit = Math.max(
      0,
      Math.min(
        128,
        seedLimit * 16,
        Math.floor(
          Math.max(0, budget.remainingBytes - (seedLimit + reserveNodes) * NODE_BYTES - EDGE_BYTES) /
            (2 * POSTING_BYTES),
        ),
      ),
    );
    if (postingLimit === 0 || budget.remainingReads < (depth > 0 ? 5 : 3)) {
      gaps.add('task-discovery-admission-denied');
      return;
    }
    for (const origin of ['body', 'metadata'] as const) {
      const started = yield* Clock.monotonicTimeNanos;
      const keys = origin === 'body' ? EffectArray.map(terms, term => BODY_DISCOVERY_PREFIX + term) : terms;
      // A self-contained v2 snapshot takes the ranked co-occurrence read; an overlay keeps the merged cursor.
      const statement =
        header.compact_current !== 2
          ? taskPostingStatement(snapshotId, base, keys, postingLimit)
          : base === undefined
            ? taskCooccurrenceV2Statement(snapshotId, keys, postingLimit)
            : taskPostingV2Statement(snapshotId, base, keys, postingLimit);
      const postings = yield* read(
        sql.unsafe<TaskPosting>(statement.text, statement.parameters),
        postingLimit * POSTING_BYTES,
      );
      if (
        EffectArray.some(
          postings,
          row => row.accounting_only !== 1 && (row.transfer_valid !== 1 || row.row_valid !== 1),
        )
      )
        gaps.add('task-posting-metadata-omitted');
      const accounting = EffectArray.findFirst(postings, row => row.accounting_only === 1);
      const examinedCount = accounting._tag === 'Some' ? (accounting.value.examined_count ?? 0) : postings.length;
      counters[origin === 'body' ? 'bodyPostings' : 'metadataPostings'] += examinedCount;
      counters[origin === 'body' ? 'bodyMilliseconds' : 'metadataMilliseconds'] +=
        Number((yield* Clock.monotonicTimeNanos) - started) / 1e6;
      if (accounting._tag === 'Some' ? accounting.value.posting_cap_reached === 1 : postings.length === postingLimit)
        gaps.add(`task-${origin}-posting-cap-reached`);
      origins[origin] = rankTaskPostings(postings, origin, input);
    }
    const requestedNamed = EffectArray.filter(input.namedSeedIds ?? [], isStableCodeGraphNodeId).slice(
      0,
      Math.ceil(seedLimit / 2),
    );
    // Named ids pass the same eligible rule as posting rows, in the order that the caller gave.
    const eligibleNamed = new Set<string>();
    if (requestedNamed.length > 0) {
      const statement = taskEligibleStatement(snapshotId, base, requestedNamed);
      const rows = yield* read(
        sql.unsafe<{readonly id: string | null; readonly transfer_valid: number}>(statement.text, statement.parameters),
        requestedNamed.length * 256 + 1024,
      );
      for (const row of rows) if (row.transfer_valid === 1 && row.id !== null) eligibleNamed.add(row.id);
    }
    const namedIds = EffectArray.filter(requestedNamed, id => eligibleNamed.has(id));
    const named = EffectArray.map(namedIds, (id, index): TaskCandidate => ({
      id,
      score: namedIds.length - index,
      origin: 'named',
    }));
    seeds = selectTaskSeeds(named, origins.metadata, origins.body, seedLimit);
    const hydrate = (ids: readonly string[], scores: ReadonlyMap<string, number>) =>
      Effect.gen(function* () {
        const admitted = EffectArray.filter([...new Set(ids)], id => !nodes.has(id)).slice(0, budget.remainingNodes);
        if (admitted.length === 0) return;
        const statement = taskNodeStatement(snapshotId, base, admitted);
        const rows = yield* read(
          sql.unsafe<SymbolRow & {readonly row_valid: number; readonly transfer_valid: number}>(
            statement.text,
            statement.parameters,
          ),
          admitted.length * NODE_BYTES,
        );
        budget.remainingNodes -= rows.length;
        counters.hydratedNodes += rows.length;
        if (EffectArray.some(rows, row => row.row_valid !== 1 || row.transfer_valid !== 1))
          gaps.add('task-node-metadata-omitted');
        const byId = new Map(EffectArray.map(rows, row => [row.id, row]));
        for (const id of admitted) {
          const row = byId.get(id);
          if (row === undefined) continue;
          if (
            row.row_valid !== 1 ||
            row.transfer_valid !== 1 ||
            row.kind === null ||
            row.language === null ||
            row.name === null ||
            row.path === null ||
            row.qualified_name === null ||
            row.span_json === null ||
            row.id.length > 256 ||
            row.kind.length > 128 ||
            row.language.length > 128 ||
            !HASH.test(row.content_hash)
          ) {
            gaps.add('task-node-metadata-omitted');
            continue;
          }
          const decoded = yield* Effect.try(() => symbolFromRow(row)).pipe(Effect.option);
          if (decoded._tag === 'None') {
            gaps.add('task-node-metadata-omitted');
            continue;
          }
          const symbol = decoded.value;
          if (
            (input.paths !== undefined &&
              !EffectArray.some(
                input.paths,
                path => symbol.path === path || EffectString.startsWith(path + '/')(symbol.path),
              )) ||
            (input.packageName !== undefined &&
              (symbol.packageName == null ? undefined : EffectString.toLowerCase(symbol.packageName)) !==
                EffectString.toLowerCase(input.packageName))
          ) {
            gaps.add('task-neighbor-scope-omitted');
            continue;
          }
          nodes.set(symbol.id, {...symbol, score: scores.get(symbol.id) ?? 0.5});
        }
      });
    yield* hydrate(
      EffectArray.map(seeds, seed => seed.id),
      taskSeedScores(seeds),
    );
    let frontier = [...nodes.keys()];
    for (let step = 0; step < depth && frontier.length > 0; step += 1) {
      if (budget.remainingEdges <= 0 || budget.remainingNodes <= 0) {
        gaps.add('task-critical-expansion-omitted');
        break;
      }
      const started = yield* Clock.monotonicTimeNanos;
      const limit = Math.min(128, budget.remainingEdges, Math.floor(budget.remainingBytes / (EDGE_BYTES + NODE_BYTES)));
      if (limit < 1 || budget.remainingReads < 2) {
        gaps.add('task-critical-expansion-omitted');
        break;
      }
      if (frontier.length > 12) gaps.add('task-frontier-cap-reached');
      const statement = taskExpansionStatement(snapshotId, base, frontier.slice(0, 12), limit);
      const rows = yield* read(
        sql.unsafe<EdgeRow & {readonly eligible: number; readonly row_valid: number; readonly transfer_valid: number}>(
          statement.text,
          statement.parameters,
        ),
        limit * EDGE_BYTES,
      );
      if (EffectArray.some(rows, row => row.row_valid !== 1 || row.transfer_valid !== 1))
        gaps.add('task-edge-metadata-omitted');
      counters.rawEdges += rows.length;
      budget.remainingEdges -= rows.length;
      if (rows.length === limit) gaps.add('task-edge-cap-reached');
      // A call to a library function has no resolved target. Its edge from an admitted node is admitted as it is,
      // so a write proof on that call can close against the working set; it hydrates no node.
      const unresolvedCall = (row: (typeof rows)[number]) =>
        row.target_id === null &&
        row.relation === 'calls' &&
        row.provenance === 'syntactic' &&
        typeof row.source_id === 'string' &&
        nodes.has(row.source_id);
      const accepted: CodeGraphEdge[] = [];
      const eligible = EffectArray.filter(
        rows,
        row =>
          row.row_valid === 1 &&
          row.transfer_valid === 1 &&
          row.eligible === 1 &&
          row.source_id !== null &&
          (row.target_id !== null || unresolvedCall(row)) &&
          (row.provenance === 'resolved' || row.provenance === 'syntactic' || row.provenance === 'declared'),
      );
      for (const row of eligible) {
        const decoded = yield* Effect.try(() => edgeFromRow(row)).pipe(Effect.option);
        if (decoded._tag === 'Some') accepted.push(decoded.value);
        else gaps.add('task-edge-metadata-omitted');
      }
      const adjacent = EffectArray.filter(
        [...new Set(EffectArray.flatMap(accepted, edge => (edge.targetId ? [edge.sourceId!, edge.targetId] : [])))],
        id => !nodes.has(id),
      );
      const before = new Set(nodes.keys());
      yield* hydrate(adjacent, new Map());
      for (const edge of accepted) {
        if (nodes.has(edge.sourceId!) && (edge.targetId === undefined || nodes.has(edge.targetId)))
          edges.set(edge.id, edge);
        else gaps.add('task-critical-expansion-omitted');
      }
      frontier = EffectArray.filter([...nodes.keys()], id => !before.has(id));
      counters.expansionMilliseconds += Number((yield* Clock.monotonicTimeNanos) - started) / 1e6;
    }
  });
  yield* withinReadDeadline(budget.deadline, withFreshCodeGraphReadTransaction(input.databasePath, program)).pipe(
    Effect.catchTag('ReadDeadlineExceeded', () =>
      Effect.sync(() => {
        gaps.add('task-deadline-exhausted');
      }),
    ),
  );
  return result();
});
