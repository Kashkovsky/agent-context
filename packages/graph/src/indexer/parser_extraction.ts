import {Effect, Option} from 'effect';
import {serializeBoundedCodeGraphFact, type BoundedCodeGraphFact} from '../fact/budget.js';
import type {CodeGraphInventoryFile} from '../types.js';
import type {CodeGraphLanguagePackRegistryShape} from '../languages/registry.js';
import {budgetParserWorkerFacts, type CodeGraphParserPoolShape, type CodeGraphParserResult} from '../parser_worker.js';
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
 * A few files can crash a parser worker on their own; more than this many in one build point at the parser
 * infrastructure, not at the files.
 */
export const CODE_GRAPH_PARSER_EXIT_DEGRADATION_LIMIT = 16;

const NEXT_STEP =
  'The build stopped so that it does not publish a degraded graph. Retry the index; if this repeats, run threadnote doctor.';

/**
 * Retries the build's worker-failure degradations once each, after the parser slots of their window are free.
 * A worker failure ('spawn' or 'exit') does not come from the file content, so a fresh worker can succeed. A worker
 * that still cannot start, or more crashed workers than the bound, fail the build: a ready snapshot must not hold
 * files that only the parser infrastructure degraded.
 */
export function parserInfrastructureRetry(options: CodeGraphParserExtractionOptions, onRecovered: () => void) {
  let exitDegradedFiles = 0;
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
    return Effect.gen(function* () {
      const startedAt = performance.now();
      const parsed = yield* extractParserFacts(observed.file, options);
      const cacheFact = serializeBoundedCodeGraphFact(parsed.facts);
      const result = {...parsed, cacheFact, facts: cacheFact.facts};
      if (!result.degraded) onRecovered();
      else if (result.degradationReason === 'spawn')
        return yield* CodeGraphIndexOperationError.make({
          message: `Code graph parser workers could not start for ${observed.file.path}. ${NEXT_STEP}`,
        });
      else if (result.degradationReason === 'exit' && ++exitDegradedFiles > CODE_GRAPH_PARSER_EXIT_DEGRADATION_LIMIT)
        return yield* CodeGraphIndexOperationError.make({
          message: `Code graph parser workers exited unexpectedly for ${exitDegradedFiles} files, also after a retry. ${NEXT_STEP}`,
        });
      return {...observed, requestMilliseconds: observed.requestMilliseconds + performance.now() - startedAt, result};
    });
  };
}
