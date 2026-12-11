import {Console, Effect} from 'effect';
import {Command} from 'effect/cli';
import {applicationError} from '@threadnote/platform/errors';
import {runRepair} from '../lifecycle.js';
import {RECALL_CATCHING_UP_EXIT_CODE} from '../repair_status.js';
import {codexOwnerRefreshInputError, runCodexOwnerRefresh} from '../mcp/codex_broker_reload.js';
import {maybeNotifyUpdate} from '../release/index.js';
import {boolean, defaultString, negatedBoolean, optionalString} from './cli/flags.js';
import type {CliRuntimeRunner} from './cli_runtime_contract.js';
import {ensureLocalAiStarted, readLocalAiSettings, runLocalAiStart} from './local-ai.js';

/** Prints the catching-up repair status and sets the temporary-failure exit status of this CLI process. */
export const reportRecallCatchingUp = Effect.gen(function* () {
  yield* Console.log('Repair status: recall index catching up (exit 75). Run `threadnote doctor` later to confirm.');
  yield* Effect.sync(() => {
    process.exitCode = RECALL_CATCHING_UP_EXIT_CODE;
  });
});

export function makeRepairCommand(withRuntimeEffect: CliRuntimeRunner) {
  return Command.make(
    'repair',
    {
      codexReloadSocket: optionalString(
        'codex-reload-socket',
        'Request a reload on the physical Codex Unix socket in its private owner directory. Applies all pending MCP edits for that owner. Requires --mcp codex and --codex-reload-thread.',
      ),
      codexReloadThread: optionalString('codex-reload-thread', 'A chat ID already loaded by the selected Codex owner'),
      coreOnly: boolean('core-only', 'Repair core state and indexes without host instructions, hooks, or MCP settings'),
      deep: boolean('deep', 'Run explicit full SQLite integrity, foreign-key, and derived-state cleanup checks'),
      dryRun: boolean('dry-run', 'Print the repair actions without making changes'),
      mcp: defaultString(
        'mcp',
        'MCP clients: available, all, none, codex, claude, cursor, copilot, omp, or comma-separated list',
        'available',
      ),
      postUpdate: negatedBoolean('post-update', 'Skip post-update migration prompts after repair'),
    },
    options => {
      const socket = options.codexReloadSocket;
      const threadId = options.codexReloadThread;
      if (socket !== undefined || threadId !== undefined) {
        const operation = 'request Codex MCP owner refresh';
        if (
          socket === undefined ||
          threadId === undefined ||
          options.mcp !== 'codex' ||
          options.coreOnly ||
          options.deep
        ) {
          return Effect.fail(
            applicationError(
              operation,
              new Error(
                'Use --mcp codex, --codex-reload-socket and --codex-reload-thread together. Run core or deep repair separately.',
              ),
            ),
          );
        }
        const opts = {socket, threadId, dryRun: options.dryRun};
        const invalid = codexOwnerRefreshInputError(opts);
        if (invalid !== undefined) return Effect.fail(applicationError(operation, new Error(invalid)));
        return withRuntimeEffect(config => runCodexOwnerRefresh(config, opts).pipe(Effect.asVoid));
      }
      return withRuntimeEffect(config =>
        Effect.gen(function* () {
          const result = yield* runRepair(config, options);
          const localAi =
            (yield* readLocalAiSettings(config))?.enabled !== true
              ? undefined
              : options.dryRun
                ? yield* runLocalAiStart(config, {dryRun: true}).pipe(Effect.asVoid, Effect.result)
                : yield* ensureLocalAiStarted(config).pipe(Effect.asVoid, Effect.result);
          yield* maybeNotifyUpdate(config, {dryRun: options.dryRun});
          // Report the remaining repair state last, so the exit status covers the whole repair.
          if (localAi?._tag === 'Failure') return yield* applicationError('repair local AI health', localAi.failure);
          if (result.recall === 'catching-up') yield* reportRecallCatchingUp;
        }),
      );
    },
  ).pipe(Command.withDescription('Repair Threadnote storage, derived indexes, hooks, and MCP configuration'));
}
