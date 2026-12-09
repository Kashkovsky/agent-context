import {validateBodyDiscovery} from '../languages/body_discovery.js';
import {parseNavigationFacts} from '../navigation_facts.js';
import {Array as EffectArray, Option as EffectOption} from 'effect';
import {Predicate, Schema} from 'effect';
import {parseCodeGraphMonikerV1} from '../cross_repository/monikers.js';
import type {
  CodeGraphEdge,
  CodeGraphDerivationInputs,
  CodeGraphFileFacts,
  CodeGraphProvenance,
  CodeGraphReference,
  CodeGraphRelation,
  CodeGraphSpan,
  CodeGraphSymbol,
} from '../types.js';
import * as EffectRecord from 'effect/Record';
import * as EffectString from 'effect/String';
import * as Effect from 'effect';

const ARRAY_ENTRIES_MAXIMUM = 1_000_000;
const PATH_LENGTH_MAXIMUM = 4_096;
const SHORT_TEXT_LENGTH_MAXIMUM = 16_384;
const TEXT_LENGTH_MAXIMUM = 8 * 1_048_576;
const SHA256 = /^[0-9a-f]{64}$/u;
const PROVENANCE = [
  'declared',
  'heuristic',
  'model',
  'resolved',
  'syntactic',
] as const satisfies readonly CodeGraphProvenance[];
const RELATIONS = [
  'calls',
  'configures',
  'constructs',
  'contains',
  'declares',
  'depends_on',
  'documents',
  'exports',
  'extends',
  'implements',
  'imports',
  'overrides',
  'reads_or_writes',
  'references',
  'reexports',
  'semantic_association',
  'tests',
] as const satisfies readonly CodeGraphRelation[];
/** Every stored relation type, for request validation at public boundaries. */
export const CODE_GRAPH_RELATIONS = RELATIONS;

/** Parse a comma-separated relation list in canonical order; undefined when it is empty or names an unknown type. */
export function parseCodeGraphRelationList(value: string): readonly CodeGraphRelation[] | undefined {
  const requested = EffectArray.filter(
    EffectArray.map(EffectString.split(value, ','), item => EffectString.trim(item)),
    EffectString.isNonEmpty,
  );
  if (requested.length === 0 || !EffectArray.every(requested, item => EffectArray.contains(RELATIONS, item)))
    return undefined;
  return EffectArray.filter(RELATIONS, relation => EffectArray.contains(requested, relation));
}

export class CodeGraphFactValidationError extends Schema.TaggedError<
  CodeGraphFactValidationError,
  {readonly brand: unique symbol}
>()('CodeGraphFactValidationError', {
  cause: Schema.optionalKey(Schema.Defect()),
  message: Schema.String,
}) {}

interface FactShape {
  /** Every allowed key, mapped to whether it is required. */
  readonly keys: ReadonlyMap<string, boolean>;
  readonly required: readonly string[];
}

// Shapes are built once: replaying stored facts validates millions of objects.
function factShape(required: readonly string[], optional: readonly string[]): FactShape {
  return {
    keys: new Map([
      ...EffectArray.map(required, key => [key, true] as const),
      ...EffectArray.map(optional, key => [key, false] as const),
    ]),
    required,
  };
}

const FILE_FACTS_SHAPE = factShape(
  ['diagnostics', 'edges', 'path', 'symbols'],
  ['derivationInputs', 'monikers', 'references', 'navigationFacts'],
);
const SYMBOL_SHAPE = factShape(
  ['contentHash', 'exported', 'id', 'kind', 'language', 'name', 'path', 'qualifiedName', 'span'],
  ['arity', 'documentation', 'lookupKeys', 'packageName', 'resolutionDomain', 'resolutionScopeId', 'signature'],
);
const EDGE_SHAPE = factShape(
  ['confidence', 'evidencePath', 'evidenceSpan', 'id', 'provenance', 'relation', 'sourceName', 'targetName'],
  ['sourceId', 'targetId'],
);
const REFERENCE_SHAPE = factShape(
  [
    'edgeId',
    'evidencePath',
    'evidenceSpan',
    'lookupTiers',
    'provenance',
    'relation',
    'resolutionDomain',
    'sourceName',
    'targetName',
  ],
  ['aliasLookupKeys', 'arity', 'exportedOnly', 'sourceId'],
);
const DERIVATION_INPUTS_SHAPE = factShape([], ['rationale', 'bodyDiscovery']);
const RATIONALE_SHAPE = factShape(['documentation', 'line', 'marker', 'name'], []);
const SPAN_SHAPE = factShape(['column', 'endColumn', 'endLine', 'line'], []);

/** Exact recursive validator for parser facts crossing a durable or portable boundary. */
export function parseCodeGraphFileFacts(value: unknown): CodeGraphFileFacts {
  const input = object(value, 'Code graph file facts');
  exactKeys(input, FILE_FACTS_SHAPE);
  const path = repositoryPath(input.path, 'File-fact path');
  // Nearly every nested path repeats the file path; validate each distinct string once.
  const paths = new Set([path]);
  const diagnostics = stringArray(input.diagnostics, 'File-fact diagnostics', TEXT_LENGTH_MAXIMUM);
  const symbols = EffectArray.map(array(input.symbols, 'File-fact symbols'), (symbol, index) =>
    parseSymbol(symbol, index, paths),
  );
  const edges = EffectArray.map(array(input.edges, 'File-fact edges'), (edge, index) => parseEdge(edge, index, paths));
  const references =
    input.references === undefined
      ? undefined
      : EffectArray.map(array(input.references, 'File-fact references'), (reference, index) =>
          parseReference(reference, index, paths),
        );
  const monikers =
    input.monikers === undefined
      ? undefined
      : EffectArray.map(array(input.monikers, 'File-fact monikers'), (moniker, index) => {
          try {
            return parseCodeGraphMonikerV1(moniker);
          } catch (cause) {
            throw CodeGraphFactValidationError.make({cause, message: `File-fact moniker ${index} is invalid.`});
          }
        });
  const derivationInputs =
    input.derivationInputs === undefined ? undefined : parseDerivationInputs(input.derivationInputs, path, symbols);
  const navigationFacts =
    input.navigationFacts === undefined ? undefined : parseFileNavigationFacts(input.navigationFacts, symbols, edges);
  return {
    ...(navigationFacts === undefined ? {} : {navigationFacts}),
    ...(derivationInputs === undefined ? {} : {derivationInputs}),
    diagnostics,
    edges,
    ...(monikers === undefined ? {} : {monikers}),
    path,
    ...(references === undefined ? {} : {references}),
    symbols,
  };
}

function parseSymbol(value: unknown, index: number, paths: Set<string>): CodeGraphSymbol {
  const input = object(value, `File-fact symbol ${index}`);
  exactKeys(input, SYMBOL_SHAPE);
  return {
    ...(input.arity === undefined ? {} : {arity: nonnegativeInteger(input.arity, 'Symbol arity')}),
    contentHash: digest(input.contentHash, 'Symbol content hash'),
    ...(input.documentation === undefined ? {} : {documentation: text(input.documentation, 'Symbol documentation')}),
    exported: bool(input.exported, 'Symbol exported'),
    id: shortText(input.id, 'Symbol ID'),
    kind: shortText(input.kind, 'Symbol kind'),
    language: shortText(input.language, 'Symbol language'),
    ...(input.lookupKeys === undefined
      ? {}
      : {lookupKeys: nonEmptyStringArray(input.lookupKeys, 'Symbol lookup keys', false)}),
    name: boundedNonEmptyText(input.name, 'Symbol name'),
    ...(input.packageName === undefined
      ? {}
      : {packageName: boundedNonEmptyText(input.packageName, 'Symbol package name')}),
    path: knownRepositoryPath(paths, input.path, 'Symbol path'),
    qualifiedName: boundedNonEmptyText(input.qualifiedName, 'Symbol qualified name'),
    ...(input.resolutionDomain === undefined
      ? {}
      : {resolutionDomain: shortText(input.resolutionDomain, 'Symbol resolution domain')}),
    ...(input.resolutionScopeId === undefined
      ? {}
      : {resolutionScopeId: shortText(input.resolutionScopeId, 'Symbol resolution scope')}),
    ...(input.signature === undefined ? {} : {signature: text(input.signature, 'Symbol signature')}),
    span: parseSpan(input.span, 'Symbol span'),
  };
}

function parseEdge(value: unknown, index: number, paths: Set<string>): CodeGraphEdge {
  const input = object(value, `File-fact edge ${index}`);
  exactKeys(input, EDGE_SHAPE);
  return {
    confidence: finiteRange(input.confidence, 'Edge confidence', 0, 1),
    evidencePath: knownRepositoryPath(paths, input.evidencePath, 'Edge evidence path'),
    evidenceSpan: parseSpan(input.evidenceSpan, 'Edge evidence span'),
    id: shortText(input.id, 'Edge ID'),
    provenance: provenance(input.provenance, 'Edge provenance'),
    relation: relation(input.relation, 'Edge relation'),
    ...(input.sourceId === undefined ? {} : {sourceId: shortText(input.sourceId, 'Edge source ID')}),
    sourceName: boundedNonEmptyText(input.sourceName, 'Edge source name'),
    ...(input.targetId === undefined ? {} : {targetId: shortText(input.targetId, 'Edge target ID')}),
    targetName: boundedNonEmptyText(input.targetName, 'Edge target name'),
  };
}

function parseReference(value: unknown, index: number, paths: Set<string>): CodeGraphReference {
  const input = object(value, `File-fact reference ${index}`);
  exactKeys(input, REFERENCE_SHAPE);
  return {
    ...(input.aliasLookupKeys === undefined
      ? {}
      : {aliasLookupKeys: nonEmptyStringArray(input.aliasLookupKeys, 'Reference alias lookup keys', false)}),
    ...(input.arity === undefined ? {} : {arity: nonnegativeInteger(input.arity, 'Reference arity')}),
    edgeId: shortText(input.edgeId, 'Reference edge ID'),
    evidencePath: knownRepositoryPath(paths, input.evidencePath, 'Reference evidence path'),
    evidenceSpan: parseSpan(input.evidenceSpan, 'Reference evidence span'),
    ...(input.exportedOnly === undefined
      ? {}
      : {exportedOnly: bool(input.exportedOnly, 'Reference exported-only state')}),
    lookupTiers: EffectArray.map(array(input.lookupTiers, 'Reference lookup tiers'), (tier, tierIndex) =>
      nonEmptyStringArray(tier, `Reference lookup tier ${tierIndex}`, false),
    ),
    provenance: provenance(input.provenance, 'Reference provenance'),
    relation: relation(input.relation, 'Reference relation'),
    resolutionDomain: shortText(input.resolutionDomain, 'Reference resolution domain'),
    ...(input.sourceId === undefined ? {} : {sourceId: shortText(input.sourceId, 'Reference source ID')}),
    sourceName: boundedNonEmptyText(input.sourceName, 'Reference source name'),
    targetName: boundedNonEmptyText(input.targetName, 'Reference target name'),
  };
}

function parseDerivationInputs(
  value: unknown,
  path: string,
  symbols: readonly CodeGraphSymbol[],
): CodeGraphDerivationInputs {
  const input = object(value, 'File-fact derivation inputs');
  exactKeys(input, DERIVATION_INPUTS_SHAPE);
  const bodyDiscovery =
    input.bodyDiscovery === undefined ? undefined : validateBodyDiscovery(input.bodyDiscovery, path, symbols);
  if (input.rationale === undefined) return bodyDiscovery === undefined ? {} : {bodyDiscovery};
  const rationale = EffectArray.map(array(input.rationale, 'File-fact rationale inputs'), (value, index) => {
    const rationale = object(value, `File-fact rationale ${index}`);
    exactKeys(rationale, RATIONALE_SHAPE);
    return {
      documentation: text(rationale.documentation, 'Rationale documentation'),
      line: positiveInteger(rationale.line, 'Rationale line'),
      marker: shortText(rationale.marker, 'Rationale marker'),
      name: boundedNonEmptyText(rationale.name, 'Rationale name'),
    };
  });
  return {rationale, ...(bodyDiscovery === undefined ? {} : {bodyDiscovery})};
}

function parseSpan(value: unknown, label: string): CodeGraphSpan {
  const input = object(value, label);
  exactKeys(input, SPAN_SHAPE);
  const column = positiveInteger(input.column, `${label} column`);
  const endColumn = positiveInteger(input.endColumn, `${label} end column`);
  const endLine = positiveInteger(input.endLine, `${label} end line`);
  const line = positiveInteger(input.line, `${label} line`);
  if (endLine < line || (endLine === line && endColumn < column)) {
    throw CodeGraphFactValidationError.make({message: `${label} ends before it starts.`});
  }
  return {column, endColumn, endLine, line};
}

function object(value: unknown, label: string): Record<string, unknown> {
  if (!Predicate.isObject(value)) {
    throw CodeGraphFactValidationError.make({message: `${label} must be an object.`});
  }
  return value;
}

function array(value: unknown, label: string): readonly unknown[] {
  if (!EffectArray.isArray(value) || value.length > ARRAY_ENTRIES_MAXIMUM) {
    throw CodeGraphFactValidationError.make({message: `${label} must be a bounded array.`});
  }
  return value;
}

/** One pass over the input's keys; a missing required key is reported before an unknown one. */
function exactKeys(input: Record<string, unknown>, shape: FactShape): void {
  let required = 0;
  let unknown: string | undefined;
  for (const key of EffectRecord.keys(input)) {
    const isRequired = shape.keys.get(key);
    if (isRequired === true) required += 1;
    else if (isRequired === undefined) unknown ??= key;
  }
  if (required < shape.required.length) {
    for (const key of shape.required) {
      if (!EffectRecord.has(input, key))
        throw CodeGraphFactValidationError.make({message: `Code graph facts are missing ${key}.`});
    }
  }
  if (unknown !== undefined)
    throw CodeGraphFactValidationError.make({message: `Code graph facts contain unknown field ${unknown}.`});
}

function text(value: unknown, label: string, maximum = TEXT_LENGTH_MAXIMUM): string {
  if (typeof value !== 'string' || value.length > maximum) {
    throw CodeGraphFactValidationError.make({message: `${label} must be a bounded string.`});
  }
  return value;
}

function shortText(value: unknown, label: string): string {
  const result = boundedNonEmptyText(value, label);
  if (containsControlCharacter(result)) {
    throw CodeGraphFactValidationError.make({message: `${label} must be non-empty and control-free.`});
  }
  return result;
}

/**
 * Repository-controlled semantic text may contain terminal controls. It is
 * persisted verbatim for graph fidelity and sanitized only at presentation
 * boundaries; structural IDs and paths remain control-free.
 */
function boundedNonEmptyText(value: unknown, label: string): string {
  const result = text(value, label, SHORT_TEXT_LENGTH_MAXIMUM);
  if (result.length === 0) throw CodeGraphFactValidationError.make({message: `${label} must be non-empty.`});
  return result;
}

function stringArray(value: unknown, label: string, maximum = SHORT_TEXT_LENGTH_MAXIMUM): readonly string[] {
  return EffectArray.map(array(value, label), entry => text(entry, `${label} entry`, maximum));
}

function nonEmptyStringArray(value: unknown, label: string, controlFree: boolean): readonly string[] {
  return EffectArray.map(array(value, label), entry =>
    controlFree ? shortText(entry, `${label} entry`) : boundedNonEmptyText(entry, `${label} entry`),
  );
}

function knownRepositoryPath(validated: Set<string>, value: unknown, label: string): string {
  if (typeof value === 'string' && validated.has(value)) return value;
  const path = repositoryPath(value, label);
  validated.add(path);
  return path;
}

function repositoryPath(value: unknown, label: string): string {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.length > PATH_LENGTH_MAXIMUM ||
    Effect.pipe(value, EffectString.startsWith('/')) ||
    Effect.pipe(value, EffectString.startsWith('\\')) ||
    /^[A-Za-z]:/u.test(value) ||
    Effect.pipe(value, EffectString.includes('\\')) ||
    containsControlCharacter(value) ||
    EffectArray.some(
      Effect.pipe(value, EffectString.split('/')),
      segment => segment.length === 0 || segment === '.' || segment === '..',
    )
  ) {
    throw CodeGraphFactValidationError.make({message: `${label} must be a safe repository-relative POSIX path.`});
  }
  return value;
}

function containsControlCharacter(value: string): boolean {
  // C0/C1 controls are outside printable ASCII and the U+00A0-and-up range.
  return /[^\u0020-\u007e\u00a0-\u{10ffff}]/u.test(value);
}

function digest(value: unknown, label: string): string {
  if (typeof value !== 'string' || !SHA256.test(value)) {
    throw CodeGraphFactValidationError.make({message: `${label} must be a lowercase SHA-256 digest.`});
  }
  return value;
}

function bool(value: unknown, label: string): boolean {
  if (typeof value !== 'boolean') throw CodeGraphFactValidationError.make({message: `${label} must be boolean.`});
  return value;
}

function positiveInteger(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) {
    throw CodeGraphFactValidationError.make({message: `${label} must be a positive safe integer.`});
  }
  return value;
}

function nonnegativeInteger(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw CodeGraphFactValidationError.make({message: `${label} must be a non-negative safe integer.`});
  }
  return value;
}

function finiteRange(value: unknown, label: string, minimum: number, maximum: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < minimum || value > maximum) {
    throw CodeGraphFactValidationError.make({
      message: `${label} must be a finite number between ${minimum} and ${maximum}.`,
    });
  }
  return value;
}

function provenance(value: unknown, label: string): CodeGraphProvenance {
  const matched =
    typeof value === 'string'
      ? EffectOption.getOrUndefined(EffectArray.findFirst(PROVENANCE, candidate => candidate === value))
      : undefined;
  if (matched === undefined) {
    throw CodeGraphFactValidationError.make({message: `${label} is invalid.`});
  }
  return matched;
}

function relation(value: unknown, label: string): CodeGraphRelation {
  const matched =
    typeof value === 'string'
      ? EffectOption.getOrUndefined(EffectArray.findFirst(RELATIONS, candidate => candidate === value))
      : undefined;
  if (matched === undefined) {
    throw CodeGraphFactValidationError.make({message: `${label} is invalid.`});
  }
  return matched;
}

function parseFileNavigationFacts(
  value: unknown,
  symbols: readonly CodeGraphSymbol[],
  edges: readonly CodeGraphEdge[],
) {
  try {
    return parseNavigationFacts(value, symbols, edges);
  } catch (cause) {
    throw CodeGraphFactValidationError.make({cause, message: 'File-fact navigation proof is invalid.'});
  }
}
