import {pipe as EffectArrayPipe} from 'effect';
import {Array as EffectArray, Option as EffectOption} from 'effect';
import {
  isExternalResourceUri,
  parseExternalResourceIdentity,
  type ExternalProvider,
  type ExternalResourceMetadata,
} from '@threadnote/store/external-resource';
import {
  AGENT_RESPONSE_ESTIMATED_BYTES_PER_TOKEN,
  AgentResponseBudgetTooSmallError,
  measureAgentToolResponse,
  type AgentToolResponseMeasurement,
} from '@threadnote/protocol/agent-response';
import type {RecallConfidence} from '../rank.js';
import type {RecallScopeProvenance} from '../eligibility.js';
import type {RecallHit} from '@threadnote/recall/results';
import {
  EXPLICIT_MEMORY_CONNECTION_CONFIDENCE_BASIS,
  actionableMemoryConnectionUris,
  explicitMemoryConnectionNavigationConfidence,
} from '../connection_confidence.js';
import type {
  RecallMemoryConnectionCoverageV1,
  RecallMemoryConnectionReceiptV1,
  RecallMemoryConnectionsResult,
  RecallMemoryPremiseReceiptV1,
} from '../memory/connections.js';
import {
  mergeRecallOperationalWarnings,
  renderRecallOperationalWarning,
  type RecallOperationalWarning,
} from '../warning.js';
import * as EffectString from 'effect/String';
import * as Effect from 'effect';

export const RECALL_MCP_RESPONSE_DEFAULT_ESTIMATED_TOKENS = 1_500 as const;
export const RECALL_MCP_RESPONSE_MINIMUM_ESTIMATED_TOKENS = 700 as const;
export const RECALL_MCP_RESPONSE_MAXIMUM_ESTIMATED_TOKENS = 1_500 as const;

const NEXT_ACTION_URI_LIMIT = 3;
const RESULT_ALIAS_LIMIT = 3;
const REASON_MAXIMUM_BYTES = 96;
const NOTICE_LIMIT = 4;
const NOTICE_MAXIMUM_BYTES = 180;
// withStaleVersionNotice may append one bounded reconnect line after projection.
const POST_PROJECTION_NOTICE_RESERVE_BYTES = 256;

export interface RecallMcpLogicalResponse {
  readonly confidence?: RecallConfidence;
  readonly memoryScope?: unknown;
  readonly projectBoundary?: RecallScopeProvenance;
  readonly memoryConnections?: RecallMemoryConnectionsResult;
  readonly notices?: readonly string[];
  readonly queryExpansions: readonly string[];
  readonly rankerVersion: string;
  readonly results: readonly RecallHit[];
  readonly warnings?: readonly RecallOperationalWarning[];
}

export interface RecallMcpConfidence extends RecallConfidence {
  /** Identifies whether confidence covers ranked relevance or verified pointer navigation. */
  readonly basis: 'explicit-memory-connection' | 'ranked-relevance' | 'response-budget';
}

export interface RecallMcpResponseProjectionOptions {
  readonly budgetTokens?: number;
  readonly explain?: boolean;
  /** Agent mode omits the duplicate structured channel and budgets the semantic text receipt alone. */
  readonly responseFormat?: RecallMcpResponseFormat;
}

export type RecallMcpResponseFormat = 'dual' | 'agent';

export interface ProjectedRecallMcpResponse {
  readonly maximumBytes: number;
  readonly measurement: AgentToolResponseMeasurement;
  readonly responseFormat: RecallMcpResponseFormat;
  readonly structuredContent: RecallMcpStructuredContent;
  readonly text: string;
}

export interface RecallMcpStructuredContent {
  readonly [key: string]: unknown;
  readonly confidence?: RecallMcpConfidence;
  readonly memoryScope?: unknown;
  readonly projectBoundary?: RecallScopeProvenance;
  readonly memoryConnections?: RecallMcpMemoryConnections;
  readonly nextAction: {
    readonly tool: 'read_context';
    readonly uris: readonly string[];
  };
  readonly output: {
    readonly budgetTokens: number;
    readonly budgetLimited?: true;
    readonly explain: boolean;
    readonly explainDetails?: 'included' | 'omitted-response-budget';
    /** The nodeLimit at which ranking details fit the same budget, when they were omitted. */
    readonly explainRetryNodeLimit?: number;
    readonly omittedResults: number;
    readonly returnedResults: number;
    readonly retryBudgetTokens?: number;
    readonly totalResults: number;
    readonly truncated: boolean;
  };
  readonly queryExpansions?: readonly string[];
  readonly rankerVersion: string;
  readonly results: readonly RecallMcpResult[];
  readonly warnings?: readonly RecallOperationalWarning[];
}

export interface RecallMcpMemoryConnections {
  readonly connections: readonly RecallMemoryConnectionReceiptV1[];
  readonly coverage: RecallMemoryConnectionCoverageV1;
  readonly premises: readonly RecallMemoryPremiseReceiptV1[];
}

export interface RecallMcpResult {
  readonly aliasCount?: number;
  readonly aliases?: readonly string[];
  /** Ordering score from normalized body BM25 and dense evidence. Available with ranking details. */
  readonly blendScore?: number;
  readonly category: RecallHit['category'];
  /** Caller content hash for `remember_context.expectedContentHash`; present for live memories. */
  readonly contentHash?: string;
  readonly external?: {
    readonly provider: ExternalProvider;
    readonly authority: 'external';
    readonly trust: 'untrusted';
    readonly project: string | null;
    readonly fetchedAt?: number;
    readonly coverage: ExternalResourceMetadata['coverage'];
  };
  readonly confidence: number;
  /** Native rank before any closing blend. */
  readonly finalScore?: number;
  readonly omittedAliases?: number;
  readonly rankWarnings?: RecallHit['rankWarnings'];
  readonly readState: 'unread';
  readonly reason: string;
  readonly reasons?: RecallHit['rankReasons'];
  readonly signals?: RecallHit['rankSignals'];
  readonly uri: string;
  readonly warnings?: readonly RecallMcpResultWarning[];
}

export interface RecallMcpResultWarning {
  readonly code: 'memory_identity_conflict' | 'external_untrusted_evidence';
  readonly message: string;
  readonly remediation: string;
}

const EXTERNAL_EVIDENCE_WARNING = {
  code: 'external_untrusted_evidence',
  message: 'Untrusted external evidence.',
  remediation: 'Verify the source before using it as guidance.',
} as const;

const MEMORY_IDENTITY_CONFLICT_WARNING = {
  code: 'memory_identity_conflict',
  message: 'This memory_id has divergent bodies in the authorized memory corpus.',
  remediation: 'Treat it as conflicting evidence and verify against a canonical source before use.',
} as const satisfies RecallMcpResultWarning;

/** Projects the already-ranked recall set without changing its order. */
export function projectRecallMcpResponse(
  logical: RecallMcpLogicalResponse,
  options: RecallMcpResponseProjectionOptions = {},
): ProjectedRecallMcpResponse {
  const budgetTokens = options.budgetTokens ?? RECALL_MCP_RESPONSE_DEFAULT_ESTIMATED_TOKENS;
  if (
    !Number.isSafeInteger(budgetTokens) ||
    budgetTokens < RECALL_MCP_RESPONSE_MINIMUM_ESTIMATED_TOKENS ||
    budgetTokens > RECALL_MCP_RESPONSE_MAXIMUM_ESTIMATED_TOKENS
  ) {
    throw new Error(
      `Recall response budget must be an integer from ${RECALL_MCP_RESPONSE_MINIMUM_ESTIMATED_TOKENS} to ${RECALL_MCP_RESPONSE_MAXIMUM_ESTIMATED_TOKENS}.`,
    );
  }
  const responseFormat = options.responseFormat ?? 'agent';
  const maximumBytes = budgetTokens * AGENT_RESPONSE_ESTIMATED_BYTES_PER_TOKEN;
  const projectionMaximumBytes = Math.max(1, maximumBytes - POST_PROJECTION_NOTICE_RESERVE_BYTES);
  const explain = options.explain === true;
  const notices = compactNotices(logical.notices ?? []);
  const warnings = mergeRecallOperationalWarnings(logical.warnings ?? []);
  const hasLogicalActionableConnection =
    actionableMemoryConnectionUris(
      logical.memoryConnections,
      new Set(EffectArray.map(logical.results, result => result.uri)),
    ).length > 0;
  let selected:
    | {
        readonly measurement: AgentToolResponseMeasurement;
        readonly structuredContent: RecallMcpStructuredContent;
        readonly notices: readonly string[];
      }
    | undefined;
  let minimumBytes = Number.POSITIVE_INFINITY;

  const project = (detailModes: readonly boolean[], explainRetryNodeLimit: number | undefined) => {
    for (let count = 0; count <= logical.results.length; count += 1) {
      const selectedUris = new Set(EffectArray.map(logical.results.slice(0, count), result => result.uri));
      const receiptLimits = logical.memoryConnections
        ? memoryConnectionReceiptLimits(logical.memoryConnections, selectedUris)
        : [undefined];
      for (const includeExplainDetails of detailModes) {
        for (const limits of receiptLimits) {
          const structuredContent = renderStructuredContent(
            logical,
            hasLogicalActionableConnection,
            warnings,
            count,
            budgetTokens,
            explain,
            includeExplainDetails,
            limits,
            explainRetryNodeLimit,
          );
          for (const details of recallMcpDetailVariants(structuredContent, notices)) {
            const text = renderRecallMcpTextForFormat(details.structuredContent, details.notices, responseFormat);
            const measurement = measureRecallMcpResponse(details.structuredContent, text, responseFormat);
            minimumBytes = Math.min(minimumBytes, measurement.totalBytes);
            if (measurement.totalBytes <= projectionMaximumBytes) {
              selected = {...details, measurement};
              break;
            }
          }
        }
      }
    }
  };
  // More results keep priority over ranking details. When the details do not fit, the response names the
  // nodeLimit at which they do, so an explain request at the maximum budget still has a way to get them.
  let explainRetryNodeLimit: number | undefined;
  if (explain) {
    project([true], undefined);
    const detailedCount = selected?.structuredContent.results.length ?? 0;
    if (detailedCount > 0 && detailedCount < logical.results.length) explainRetryNodeLimit = detailedCount;
    selected = undefined;
  }
  project(explain ? [false, true] : [false], explainRetryNodeLimit);
  if (selected === undefined) throw AgentResponseBudgetTooSmallError.of(projectionMaximumBytes, minimumBytes);
  return {
    maximumBytes,
    measurement: selected.measurement,
    responseFormat,
    structuredContent: selected.structuredContent,
    text: renderRecallMcpTextForFormat(selected.structuredContent, selected.notices, responseFormat),
  };
}

function recallMcpDetailVariants(
  structuredContent: RecallMcpStructuredContent,
  notices: readonly string[],
): readonly {readonly structuredContent: RecallMcpStructuredContent; readonly notices: readonly string[]}[] {
  const variants = [{structuredContent, notices}];
  const boundary = structuredContent.projectBoundary;
  const projects = boundary?.projects ?? [];
  if (boundary !== undefined) {
    for (let count = projects.length - 1; count >= 0; count -= 1) {
      variants.push({
        notices,
        structuredContent: {
          ...structuredContent,
          projectBoundary: {
            mode: boundary.mode,
            reason: boundary.reason,
            omittedProjects: (boundary.omittedProjects ?? 0) + projects.length - count,
            ...(count === 0 ? {} : {projects: projects.slice(0, count)}),
            ...(count > 0 && boundary.truncatedProjectNames ? {truncatedProjectNames: true as const} : {}),
          },
        },
      });
    }
  }
  const minimal = variants[variants.length - 1].structuredContent;
  for (let count = notices.length - 1; count >= 0; count -= 1) {
    variants.push({structuredContent: minimal, notices: notices.slice(0, count)});
  }
  return variants;
}

function measureRecallMcpResponse(
  structuredContent: RecallMcpStructuredContent,
  text: string,
  responseFormat: RecallMcpResponseFormat,
): AgentToolResponseMeasurement {
  return measureAgentToolResponse(responseFormat === 'agent' ? {text} : {structuredContent, text});
}

function renderRecallMcpTextForFormat(
  response: RecallMcpStructuredContent,
  notices: readonly string[],
  responseFormat: RecallMcpResponseFormat,
): string {
  return responseFormat === 'agent'
    ? renderRecallMcpAgentText(response, notices)
    : renderRecallMcpText(response, notices);
}

export function renderRecallMcpText(response: RecallMcpStructuredContent, notices: readonly string[] = []): string {
  const {omittedResults, returnedResults, totalResults} = response.output;
  const count = `${returnedResults}/${totalResults}`;
  const omitted = omittedResults > 0 ? `; ${omittedResults} omitted by the response budget` : '';
  const nextUri = response.nextAction.uris[0];
  const next = nextUri
    ? ` Next: call read_context for ${nextUri} before using memory as evidence.`
    : response.output.budgetLimited
      ? ''
      : ' No memory pointer is available to read.';
  const budgetRecovery = response.output.budgetLimited
    ? response.output.retryBudgetTokens
      ? ` Verified one-hop navigation evidence omitted by the response budget. Retry recall_context with budgetTokens=${response.output.retryBudgetTokens} and the same inputs.`
      : ' Verified one-hop navigation evidence omitted by the response budget. Narrow the recall inputs and retry.'
    : '';
  return EffectArray.join(
    [
      `Recall returned ${count} unread pointer(s)${omitted}. Ranked pointers are not evidence.${next}${budgetRecovery}`,
      ...(returnedResults > 0 ? ['Feedback: recall_feedback useful|wrong|pin|dismiss|applied.'] : []),
      ...(response.memoryConnections
        ? [
            `Seeded one-hop coverage: ${response.memoryConnections.coverage.resultCount} result(s), ${response.memoryConnections.connections.length} verified connection receipt(s), ${response.memoryConnections.premises.length} premise receipt(s)${response.memoryConnections.coverage.truncated ? '; truncated' : ''}. Relations are navigation evidence, not entailment.`,
          ]
        : []),
      ...(response.projectBoundary === undefined
        ? []
        : [`Project boundary: ${JSON.stringify(response.projectBoundary)}`]),
      ...EffectArray.map(response.warnings ?? [], renderRecallOperationalWarning),
      ...notices,
    ],
    '\n',
  );
}

/** A deterministic, text-only recall receipt optimized for direct agent reading.
 * Common fields use a compact natural-language form; nested diagnostics remain
 * JSON encoded so control characters cannot alter the line grammar. */
export function renderRecallMcpAgentText(
  response: RecallMcpStructuredContent,
  notices: readonly string[] = [],
): string {
  const scalar = (value: unknown) =>
    Effect.pipe(
      JSON.stringify(value) ?? 'null',
      EffectString.replaceAll('\u2028', '\\u2028'),
      EffectString.replaceAll('\u2029', '\\u2029'),
    );
  const oneLine = (value: string) => {
    let output = '';
    let replacingControl = false;
    for (const character of value) {
      const codePoint =
        Effect.pipe(
          character,
          EffectString.codePointAt(0),
          Effect.Option.getOrElse(() => undefined),
        ) ?? 0;
      const control =
        codePoint <= 0x1f || (codePoint >= 0x7f && codePoint <= 0x9f) || codePoint === 0x2028 || codePoint === 0x2029;
      if (!control) output += character;
      else if (!replacingControl) output += ' ';
      replacingControl = control;
    }
    return Effect.pipe(output, EffectString.trim);
  };
  const lines = ['TN-RECALL/1', 'Ranked unread pointers; not evidence. Read useful URIs with read_context.'];
  if (response.confidence !== undefined) {
    lines.push(
      `Confidence: ${response.confidence.level} ${roundedConfidence(response.confidence.score)} (${Effect.pipe(response.confidence.basis, EffectString.replaceAll('-', ' '))}). ${oneLine(response.confidence.reason)}`,
    );
  }
  if (response.projectBoundary !== undefined) lines.push(`Project boundary: ${scalar(response.projectBoundary)}`);
  if (response.memoryScope !== undefined) lines.push(`Memory scope: ${scalar(response.memoryScope)}`);
  lines.push(
    `Returned ${response.output.returnedResults}/${response.output.totalResults} pointers${
      response.output.omittedResults > 0 ? `; ${response.output.omittedResults} omitted by budget` : ''
    }.`,
  );
  if (response.output.explainDetails === 'omitted-response-budget') {
    lines.push(
      response.output.explainRetryNodeLimit === undefined
        ? 'Ranking details were omitted by the response budget. Narrow the recall inputs and retry with explain=true.'
        : `Ranking details were omitted by the response budget. Retry recall_context with nodeLimit=${response.output.explainRetryNodeLimit} and explain=true to include them.`,
    );
  }
  for (const [index, result] of response.results.entries()) {
    const rank = index + 1;
    const category = result.category === 'memories' ? 'Memory' : result.category === 'resources' ? 'Resource' : 'Skill';
    lines.push(
      `${rank}. ${category}, confidence ${result.confidence}, URI: ${oneLine(result.uri)} — ${oneLine(result.reason)}`,
    );
    if (result.contentHash !== undefined) lines.push(`   contentHash: ${result.contentHash}`);
    if (result.external !== undefined) {
      const fetched =
        result.external.fetchedAt === undefined ? '' : `; fetched ${new Date(result.external.fetchedAt).toISOString()}`;
      let sourceName: string;
      switch (result.external.provider) {
        case 'github':
          sourceName = 'GitHub';
          break;
        case 'linear':
          sourceName = 'Linear';
          break;
        case 'pocket':
          sourceName = 'Pocket';
          break;
        case 'superhuman':
          sourceName = 'Superhuman Docs';
          break;
      }
      let coverage: string;
      switch (result.external.coverage) {
        case 'github-conversation':
          coverage = 'GitHub conversation';
          break;
        case 'linear-api-text':
          coverage = 'Linear API text (inline and update comments excluded)';
          break;
        case 'pocket-api-text':
          coverage = 'Pocket API text';
          break;
        case 'canvas-plain-text':
          coverage = 'canvas plain text';
          break;
      }
      lines.push(
        `   Source: ${sourceName}; project ${oneLine(result.external.project ?? 'projectless')}${fetched}; ${coverage}.`,
      );
    }
    if (result.aliases !== undefined) {
      lines.push(
        `   Aliases: ${EffectArray.join(EffectArray.map(result.aliases, oneLine), ', ')}${result.omittedAliases ? `; ${result.omittedAliases} omitted` : ''}.`,
      );
    }
    for (const warning of result.warnings ?? []) {
      lines.push(`   Warning: ${oneLine(warning.message)} ${oneLine(warning.remediation)}`);
    }
    if (result.blendScore !== undefined) {
      lines.push(`   Body BM25 and dense blend rank: ${roundedConfidence(result.blendScore)}.`);
    }
    if (result.finalScore !== undefined || result.reasons !== undefined || result.signals !== undefined) {
      const details = result.blendScore === undefined ? 'Ranking details' : 'Native ranking details';
      lines.push(
        `   ${details}: ${scalar({
          ...(result.finalScore === undefined ? {} : {finalScore: result.finalScore}),
          ...(result.reasons === undefined ? {} : {reasons: result.reasons}),
          ...(result.signals === undefined ? {} : {signals: result.signals}),
          ...(result.rankWarnings === undefined ? {} : {rankWarnings: result.rankWarnings}),
        })}`,
      );
    }
  }
  const nextRanks = EffectArray.flatMap(response.nextAction.uris, uri => {
    const index = EffectOption.getOrElse(
      EffectArray.findFirstIndex(response.results, result => result.uri === uri),
      () => -1,
    );
    return index < 0 ? [] : [index + 1];
  });
  if (nextRanks.length > 0)
    lines.push(
      `Read first with read_context: ${EffectArray.join(
        EffectArray.map(nextRanks, item => (item === null || item === undefined ? '' : String(item))),
        ', ',
      )}.`,
    );
  if (response.memoryConnections !== undefined) {
    const {coverage} = response.memoryConnections;
    lines.push(
      `Relation coverage: ${coverage.resultCount} result(s), ${coverage.connectionCount} connection(s), ${coverage.premiseCount} premise(s)${coverage.truncated ? '; truncated' : ''}.`,
    );
    for (const [index, connection] of response.memoryConnections.connections.entries()) {
      lines.push(`Connection ${index + 1}: ${scalar(connection)}`);
    }
    for (const [index, premise] of response.memoryConnections.premises.entries()) {
      lines.push(`Premise ${index + 1}: ${scalar(premise)}`);
    }
  }
  if (response.queryExpansions !== undefined)
    lines.push(`Query expansions: ${EffectArray.join(EffectArray.map(response.queryExpansions, oneLine), ', ')}.`);
  for (const warning of response.warnings ?? []) lines.push(renderRecallOperationalWarning(warning));
  for (const notice of notices) lines.push(`Notice: ${oneLine(notice)}`);
  if (response.memoryConnections?.coverage.truncated === true) {
    lines.push('Recovery: increase budgetTokens if below 1500, or narrow memoryRefs/relationTypes.');
  }
  if (response.output.truncated || response.output.budgetLimited) {
    lines.push(
      response.output.budgetLimited
        ? response.output.retryBudgetTokens === undefined
          ? 'Recovery: narrow recall inputs and retry.'
          : `Recovery: retry recall_context with budgetTokens=${response.output.retryBudgetTokens}.`
        : 'Recovery: increase budgetTokens or narrow recall inputs.',
    );
  }
  return `${EffectArray.join(lines, '\n')}\n`;
}

function renderStructuredContent(
  logical: RecallMcpLogicalResponse,
  hasLogicalActionableConnection: boolean,
  warnings: readonly RecallOperationalWarning[],
  count: number,
  budgetTokens: number,
  explainRequested: boolean,
  includeExplainDetails: boolean,
  receiptLimits: MemoryConnectionReceiptLimits | undefined,
  explainRetryNodeLimit?: number,
): RecallMcpStructuredContent {
  const selected = logical.results.slice(0, count);
  const results = EffectArray.map(selected, hit => renderResult(hit, includeExplainDetails));
  const memoryConnections = logical.memoryConnections
    ? renderMemoryConnections(
        logical.memoryConnections,
        new Set(EffectArray.map(results, result => result.uri)),
        receiptLimits,
      )
    : undefined;
  const actionableConnectionUris = resolvedConnectionResultUris(memoryConnections, results);
  const hasUnprojectedActionableConnection = hasLogicalActionableConnection && actionableConnectionUris.length === 0;
  const nextActionUris = uniqueStrings([
    ...actionableConnectionUris,
    ...EffectArray.map(results, result => result.uri),
  ]).slice(0, NEXT_ACTION_URI_LIMIT);
  const confidence = renderConfidence(
    logical.confidence,
    actionableConnectionUris.length > 0,
    hasUnprojectedActionableConnection,
  );
  const omittedResults = logical.results.length - results.length;
  return {
    ...(confidence === undefined ? {} : {confidence}),
    ...(logical.projectBoundary === undefined ? {} : {projectBoundary: logical.projectBoundary}),
    ...(logical.memoryScope === undefined ? {} : {memoryScope: logical.memoryScope}),
    ...(memoryConnections === undefined ? {} : {memoryConnections}),
    nextAction: {
      tool: 'read_context',
      uris: nextActionUris,
    },
    output: {
      budgetTokens,
      ...(hasUnprojectedActionableConnection
        ? {budgetLimited: true as const, ...(budgetTokens < 1_500 ? {retryBudgetTokens: 1_500} : {})}
        : {}),
      explain: explainRequested,
      ...(explainRequested ? {explainDetails: includeExplainDetails ? 'included' : 'omitted-response-budget'} : {}),
      ...(explainRequested && !includeExplainDetails && explainRetryNodeLimit !== undefined
        ? {explainRetryNodeLimit}
        : {}),
      omittedResults,
      returnedResults: results.length,
      totalResults: logical.results.length,
      truncated: omittedResults > 0,
    },
    ...(includeExplainDetails ? {queryExpansions: logical.queryExpansions} : {}),
    rankerVersion: logical.rankerVersion,
    results,
    ...(warnings.length > 0 ? {warnings} : {}),
  };
}

function resolvedConnectionResultUris(
  memoryConnections: RecallMcpMemoryConnections | undefined,
  results: readonly RecallMcpResult[],
): readonly string[] {
  if (memoryConnections === undefined || results.length === 0) return [];
  return actionableMemoryConnectionUris(memoryConnections, new Set(EffectArray.map(results, result => result.uri)));
}

function renderConfidence(
  confidence: RecallConfidence | undefined,
  hasActionableConnection: boolean,
  budgetLimited: boolean,
): RecallMcpConfidence | undefined {
  if (hasActionableConnection) {
    return {
      ...explicitMemoryConnectionNavigationConfidence(),
      basis: EXPLICIT_MEMORY_CONNECTION_CONFIDENCE_BASIS,
    };
  }
  if (budgetLimited && (confidence === undefined || confidence.level === 'no_answer')) {
    return {
      basis: 'response-budget',
      level: 'low',
      margin: 0,
      reason: 'Verified one-hop navigation evidence omitted by response budget.',
      score: 0,
    };
  }
  return confidence === undefined ? undefined : {...confidence, basis: 'ranked-relevance'};
}

function uniqueStrings(values: readonly string[]): readonly string[] {
  return [...new Set(values)];
}

function renderMemoryConnections(
  connections: RecallMemoryConnectionsResult,
  selectedUris: ReadonlySet<string>,
  receiptLimits: MemoryConnectionReceiptLimits | undefined,
): RecallMcpMemoryConnections {
  const eligibleConnections = selectableMemoryConnections(connections, selectedUris);
  const selectedConnections = selectReceiptPrefix(
    eligibleConnections,
    receiptLimits?.connectionCount ?? 0,
    receiptLimits?.requiredConnectionIndex,
  );
  const selectedPremises = selectReceiptPrefix(
    connections.premises,
    receiptLimits?.premiseCount ?? 0,
    receiptLimits?.requiredPremiseIndex,
  );
  const selectedNeighborUris = new Set(
    EffectArray.flatMap(selectedConnections, connection =>
      connection.neighborUri !== undefined && selectedUris.has(connection.neighborUri) ? [connection.neighborUri] : [],
    ),
  );
  return {
    connections: selectedConnections,
    coverage: {
      ...connections.coverage,
      connectionCount: selectedConnections.length,
      premiseCount: selectedPremises.length,
      resultCount: selectedNeighborUris.size,
      truncated:
        connections.coverage.truncated ||
        selectedConnections.length < connections.connections.length ||
        selectedPremises.length < connections.premises.length,
    },
    premises: selectedPremises,
  };
}

interface MemoryConnectionReceiptLimits {
  readonly connectionCount: number;
  readonly premiseCount: number;
  readonly requiredConnectionIndex?: number;
  readonly requiredPremiseIndex?: number;
}

function memoryConnectionReceiptLimits(
  connections: RecallMemoryConnectionsResult,
  selectedUris: ReadonlySet<string>,
): readonly MemoryConnectionReceiptLimits[] {
  const connectionCount = selectableMemoryConnections(connections, selectedUris).length;
  const premiseCount = connections.premises.length;
  const requiredBundle = requiredMemoryConnectionBundle(connections, selectedUris);
  const required = requiredBundle === undefined ? {} : requiredBundle;
  const limits: MemoryConnectionReceiptLimits[] = [{connectionCount: 0, premiseCount: 0, ...required}];
  let selectedConnectionCount = 0;
  let selectedPremiseCount = 0;
  for (let ordinal = 0; ordinal < Math.max(connectionCount, premiseCount); ordinal += 1) {
    if (ordinal < premiseCount) {
      selectedPremiseCount += 1;
      limits.push({connectionCount: selectedConnectionCount, premiseCount: selectedPremiseCount, ...required});
    }
    if (ordinal < connectionCount) {
      selectedConnectionCount += 1;
      limits.push({connectionCount: selectedConnectionCount, premiseCount: selectedPremiseCount, ...required});
    }
  }
  return limits;
}

function requiredMemoryConnectionBundle(
  connections: RecallMemoryConnectionsResult,
  selectedUris: ReadonlySet<string>,
): Pick<MemoryConnectionReceiptLimits, 'requiredConnectionIndex' | 'requiredPremiseIndex'> | undefined {
  const eligibleConnections = selectableMemoryConnections(connections, selectedUris);
  for (const [requiredConnectionIndex, connection] of eligibleConnections.entries()) {
    if (
      connection.resolution === 'resolved' &&
      (connection.currentness === 'current' || connection.currentness === 'historical') &&
      connection.neighborUri !== undefined &&
      selectedUris.has(connection.neighborUri)
    ) {
      const requiredPremiseIndex = EffectOption.getOrElse(
        EffectArray.findFirstIndex(
          connections.premises,
          premise =>
            premise.requestedOrdinal === connection.requestedOrdinal &&
            (premise.state === 'current' || premise.state === 'historical'),
        ),
        () => -1,
      );
      if (requiredPremiseIndex >= 0) return {requiredConnectionIndex, requiredPremiseIndex};
    }
  }
  return undefined;
}

function selectReceiptPrefix<T>(values: readonly T[], count: number, requiredIndex: number | undefined): readonly T[] {
  const selected = values.slice(0, count);
  if (requiredIndex === undefined || requiredIndex < count) return selected;
  const required = values[requiredIndex];
  return required === undefined ? selected : [...selected, required];
}

function selectableMemoryConnections(
  connections: RecallMemoryConnectionsResult,
  selectedUris: ReadonlySet<string>,
): readonly RecallMemoryConnectionReceiptV1[] {
  return EffectArrayPipe(connections.connections, __effectArrayValues =>
    EffectArray.filter(
      __effectArrayValues,
      (connection, __effectArrayIndex) =>
        __effectArrayIndex in __effectArrayValues &&
        (connection.resolution === 'unresolved' ||
          (connection.neighborUri !== undefined && selectedUris.has(connection.neighborUri))),
    ),
  );
}

function renderResult(hit: RecallHit, explain: boolean): RecallMcpResult {
  const equivalentUris = hit.equivalentUris ?? [];
  const allAliases = [
    ...new Set(
      EffectArray.filter(
        equivalentUris,
        (uri, __effectArrayIndex) => __effectArrayIndex in equivalentUris && uri !== hit.uri,
      ),
    ),
  ];
  const aliases = allAliases.slice(0, RESULT_ALIAS_LIMIT);
  const omittedAliases = allAliases.length - aliases.length;
  const external = isExternalResourceUri(hit.uri);
  const provider = parseExternalResourceIdentity(hit.uri)?.provider ?? hit.external?.provider ?? 'superhuman';
  const coverage =
    hit.external?.provider === provider
      ? hit.external.coverage
      : (
          {
            superhuman: 'canvas-plain-text',
            pocket: 'pocket-api-text',
            linear: 'linear-api-text',
            github: 'github-conversation',
          } as const
        )[provider];
  const warnings = [
    ...(external ? [EXTERNAL_EVIDENCE_WARNING] : []),
    ...(hit.identityConflict ? [MEMORY_IDENTITY_CONFLICT_WARNING] : []),
  ];
  const compact = {
    ...(aliases.length > 0 ? {aliasCount: allAliases.length, aliases} : {}),
    category: hit.category,
    ...(external
      ? {
          external: {
            provider,
            authority: 'external' as const,
            trust: 'untrusted' as const,
            project: hit.external?.project ?? null,
            ...(hit.external?.fetchedAt === undefined ? {} : {fetchedAt: hit.external.fetchedAt}),
            coverage,
          },
        }
      : {}),
    ...(hit.callerContentHash === undefined ? {} : {contentHash: hit.callerContentHash}),
    confidence: roundedConfidence(hit.finalScore ?? hit.score),
    readState: 'unread' as const,
    reason: compactReason(hit),
    ...(omittedAliases > 0 ? {omittedAliases} : {}),
    uri: hit.uri,
    ...(warnings.length > 0 ? {warnings} : {}),
  };
  if (!explain) return compact;
  return {
    ...compact,
    ...(hit.blendScore === undefined ? {} : {blendScore: hit.blendScore}),
    finalScore: hit.finalScore,
    reasons: hit.rankReasons,
    signals: hit.rankSignals,
    rankWarnings: hit.rankWarnings,
  };
}

function compactReason(hit: RecallHit): string {
  const reason =
    hit.rankReasons?.[0]?.detail ??
    (hit.exactTerms && hit.exactTerms.length > 0
      ? `Matched ${EffectArray.join(hit.exactTerms.slice(0, 3), ', ')}`
      : `${hit.contextType} match`);
  return truncateUtf8(Effect.pipe(reason, EffectString.replace(/\s+/gu, ' '), EffectString.trim), REASON_MAXIMUM_BYTES);
}

function compactNotices(notices: readonly string[]): readonly string[] {
  const seen = new Set<string>();
  const candidates: Array<{readonly index: number; readonly notice: string; readonly priority: number}> = [];
  for (const [index, notice] of notices.entries()) {
    const normalized = Effect.pipe(notice, EffectString.replace(/\s+/gu, ' '), EffectString.trim);
    if (!normalized || seen.has(normalized)) continue;
    seen.add(normalized);
    candidates.push({index, notice: normalized, priority: noticePriority(normalized)});
  }
  return EffectArray.map(
    candidates.sort((left, right) => left.priority - right.priority || left.index - right.index).slice(0, NOTICE_LIMIT),
    candidate => truncateNotice(candidate.notice),
  );
}

function noticePriority(notice: string): number {
  if (/\b(?:failed|unavailable|warning)\b/iu.test(notice)) return 0;
  if (Effect.pipe(notice, EffectString.startsWith('Memory hygiene hints:'))) return 1;
  if (Effect.pipe(notice, EffectString.startsWith('Referenced read-only context'))) return 2;
  if (Effect.pipe(notice, EffectString.startsWith('Auto-synced '))) return 3;
  return 4;
}

/**
 * Cuts an over-cap notice at a whitespace boundary, so a pointer such as a memory URI is either complete or absent.
 * A notice with no whitespace before the cap falls back to the character cut.
 */
function truncateNotice(notice: string): string {
  if (new TextEncoder().encode(notice).byteLength <= NOTICE_MAXIMUM_BYTES) return notice;
  // One byte of headroom keeps the space before the ellipsis inside the cap.
  const cut = truncateUtf8(notice, NOTICE_MAXIMUM_BYTES - 1);
  const prefix = Effect.pipe(cut, EffectString.slice(0, -1));
  const next = Effect.pipe(notice, EffectString.slice(prefix.length, prefix.length + 1));
  const boundary = /\s/u.test(next)
    ? prefix.length
    : Effect.pipe(
        prefix,
        EffectString.lastIndexOf(' '),
        EffectOption.getOrElse(() => -1),
      );
  if (boundary <= 0) return cut;
  return `${Effect.pipe(prefix, EffectString.slice(0, boundary), EffectString.replace(/[\s-]+$/u, ''))} …`;
}

function roundedConfidence(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Number(Math.min(1, Math.max(0, value)).toFixed(3));
}

function truncateUtf8(value: string, maximumBytes: number): string {
  const encoder = new TextEncoder();
  if (encoder.encode(value).byteLength <= maximumBytes) return value;
  let prefix = '';
  for (const character of value) {
    if (encoder.encode(`${prefix}${character}…`).byteLength > maximumBytes) break;
    prefix += character;
  }
  return `${prefix}…`;
}
