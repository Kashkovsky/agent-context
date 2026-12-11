import {Effect, Option} from 'effect';
import {serializeBoundedCodeGraphFact, type BoundedCodeGraphFact} from '../fact/budget.js';
import type {CodeGraphInventoryFile} from '../types.js';
import type {CodeGraphLanguagePackRegistryShape} from '../languages/registry.js';
import {budgetParserWorkerFacts, type CodeGraphParserPoolShape, type CodeGraphParserResult} from '../parser_worker.js';
import {
  isNativeTypeScriptAdmissionRefusal,
  isTransientParserWorkerStartFailure,
} from '../parser_worker_start_failure.js';
import {TreeSitterRuntime, type TreeSitterRuntimeShape} from '../tree_sitter/runtime.js';
import {CodeGraphIndexOperationError} from './shared.js';

export interface CodeGraphParserExtractionOptions {
  readonly languagePacks: CodeGraphLanguagePackRegistryShape;
  readonly parserPool: CodeGraphParserPoolShape;
  readonly threadnoteHome: string;
  readonly treeSitter: TreeSitterRuntimeShape;
}

export type CodeGraphSerializedParserResult = CodeGraphParserResult & {readonly cacheFact: BoundedCodeGraphFact};

export function extractParserFacts(
  file: CodeGraphInventoryFile,
  options: CodeGraphParserExtractionOptions,
  parserExtract: CodeGraphParserPoolShape['extract'] = options.parserPool.extract,
): Effect.Effect<CodeGraphParserResult, unknown> {
  const match = options.languagePacks.match(file.path);
  const boundedManifestExtraction =
    file.size <= 1_048_576 && Option.isSome(match) && match.value.pack.id === 'manifests';
  if (file.bytes === undefined && !boundedManifestExtraction) return parserExtract(file, options.threadnoteHome);
  return Effect.gen(function* () {
    const startedAt = performance.now();
    const facts = yield* options.languagePacks
      .extractRawFile(file)
      .pipe(Effect.provideService(TreeSitterRuntime, options.treeSitter));
    const bounded = budgetParserWorkerFacts(file, facts);
    return {
      degraded: bounded.degraded,
      facts: bounded.facts,
      parseMilliseconds: Math.max(0, performance.now() - startedAt),
    };
  });
}

/**
 * A worker crash that a fresh worker clears does not come from the file. More than this many in one build point at
 * unstable parser infrastructure, not at the files.
 */
export const CODE_GRAPH_PARSER_EXIT_DEGRADATION_LIMIT = 16;

/**
 * A few files can crash a fresh parser worker on their own and stay per-file degradations. More than this many in one
 * build mean that every worker crashes, so the build must not publish a graph of degraded files.
 */
export const CODE_GRAPH_PARSER_REPEATED_EXIT_LIMIT = 256;

/**
 * Waits before each further start attempt after a worker could not start: a loaded host can refuse or delay one
 * start without a lasting fault. An unproven earlier worker blocks every start, so it gets no further attempts.
 */
export const CODE_GRAPH_PARSER_START_BACKOFF_MILLISECONDS: readonly number[] = [1_000, 4_000, 16_000];

const RETRY_HINT =
  'The build stopped so that it does not publish a degraded graph. Retry the index; if this repeats, run threadnote doctor.';

/** Serializes fresh parser facts into the bounded cache form that materialization stores. */
export function serializeParserResult(parsed: CodeGraphParserResult): CodeGraphSerializedParserResult {
  const cacheFact = serializeBoundedCodeGraphFact(parsed.facts);
  return {...parsed, cacheFact, facts: cacheFact.facts};
}

/**
 * Retries the build's worker-failure degradations once each, after the parser slots of their window are free.
 * A file whose worker crashes again on a fresh worker keeps its recorded per-file degradation; the build continues.
 * A worker that could not start gets further attempts after a backoff. A worker that still cannot start, or more
 * distinct crashing files than either bound, fail the build (a host that refuses the native TypeScript compiler only
 * degrades TypeScript files):
 * a ready snapshot must not hold files that only the parser infrastructure degraded. Progress events keep the first
 * attempt; the caller corrects its degraded count through `onRecovered`.
 */
export function parserInfrastructureRetry(options: CodeGraphParserExtractionOptions, onRecovered: () => void) {
  // Distinct content (or path), so a sparse attempt that falls back, or one blob at many paths, counts once.
  const clearedExits = new Set<string>();
  const repeatedExits = new Set<string>();
  return <
    Observed extends {
      readonly file: CodeGraphInventoryFile;
      readonly requestMilliseconds: number;
      readonly result: CodeGraphSerializedParserResult;
    },
  >(
    observed: Observed,
  ): Effect.Effect<Observed, unknown> => {
    const reason = observed.result.degraded ? observed.result.degradationReason : undefined;
    if (reason !== 'spawn' && reason !== 'exit') return Effect.succeed(observed);
    // A refused native compiler degrades only TypeScript files, on every attempt; the build continues without it.
    if (reason === 'spawn' && isNativeTypeScriptAdmissionRefusal(observed.result.startFailure))
      return Effect.succeed(observed);
    return Effect.gen(function* () {
      const startedAt = performance.now();
      let result = serializeParserResult(yield* extractParserFacts(observed.file, options));
      for (const delay of CODE_GRAPH_PARSER_START_BACKOFF_MILLISECONDS) {
        if (!isRetryableStartFailure(result)) break;
        yield* Effect.sleep(delay);
        result = serializeParserResult(yield* extractParserFacts(observed.file, options));
      }
      const retried = {
        ...observed,
        requestMilliseconds: observed.requestMilliseconds + performance.now() - startedAt,
        result,
      };
      const key = observed.file.contentHash || observed.file.path;
      if (result.degraded) {
        if (result.degradationReason === 'spawn')
          return yield* CodeGraphIndexOperationError.make({
            message: `Code graph parser workers could not start for ${observed.file.path} (${result.startFailure ?? 'unknown cause'}). ${RETRY_HINT}`,
          });
        if (result.degradationReason !== 'exit') return retried;
        repeatedExits.add(key);
        if (repeatedExits.size <= CODE_GRAPH_PARSER_REPEATED_EXIT_LIMIT) return retried;
        return yield* CodeGraphIndexOperationError.make({
          message: `Code graph parser workers exited unexpectedly for ${repeatedExits.size} distinct files, also on a fresh worker (latest: ${observed.file.path}). ${RETRY_HINT}`,
        });
      }
      onRecovered();
      if (reason !== 'exit') return retried;
      clearedExits.add(key);
      if (clearedExits.size <= CODE_GRAPH_PARSER_EXIT_DEGRADATION_LIMIT) return retried;
      return yield* CodeGraphIndexOperationError.make({
        message: `Code graph parser workers exited unexpectedly for ${clearedExits.size} distinct files that a fresh worker then parsed (latest: ${observed.file.path}). ${RETRY_HINT}`,
      });
    });
  };
}

function isRetryableStartFailure(result: CodeGraphParserResult): boolean {
  return (
    result.degraded &&
    result.degradationReason === 'spawn' &&
    isTransientParserWorkerStartFailure(result.startFailure ?? 'launch-error')
  );
}
