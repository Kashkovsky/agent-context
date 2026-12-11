import {describe, expect, it as effectIt} from '@effect/vitest';
import {Array as EffectArray, Console, Effect, Exit, Fiber} from 'effect';
import {
  codeGraphIndexInterruptionMessage,
  withCodeGraphIndexInterruptionReport,
} from '../../src/code_graph/index_interruption.js';

const recordingConsole = (lines: string[]) =>
  Effect.gen(function* () {
    const parent = yield* Console.Console;
    const record = (...args: readonly unknown[]) =>
      void lines.push(EffectArray.join(EffectArray.map(args, String), ' '));
    return {...parent, error: record, log: record};
  });

const withRecordedConsole =
  (lines: string[]) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    recordingConsole(lines).pipe(Effect.flatMap(console => Effect.provideService(effect, Console.Console, console)));

describe('graph index interruption report', () => {
  effectIt.effect('writes one line with the reason and the rerun command, and stays interrupted', () =>
    Effect.gen(function* () {
      const lines: string[] = [];
      const fiber = yield* Effect.never.pipe(
        withCodeGraphIndexInterruptionReport({cwd: 'my repo', noVectors: true}, Effect.succeed(true)),
        withRecordedConsole(lines),
        Effect.forkChild,
      );
      yield* Effect.yieldNow;
      yield* Fiber.interrupt(fiber);
      const exit = yield* Fiber.await(fiber);
      expect(Exit.hasInterrupts(exit)).toBe(true);
      expect(lines).toEqual([
        "Code graph index interrupted (stopped by runtime replacement). Rerun: threadnote graph index --cwd 'my repo' --no-vectors",
      ]);
    }),
  );

  effectIt.effect('writes nothing when the index completes', () =>
    Effect.gen(function* () {
      const lines: string[] = [];
      const result = yield* Effect.succeed('ready').pipe(
        withCodeGraphIndexInterruptionReport({}, Effect.succeed(false)),
        withRecordedConsole(lines),
      );
      expect(result).toBe('ready');
      expect(lines).toEqual([]);
    }),
  );

  effectIt('omits the reason when the runtime was not replaced and repeats every flag', () => {
    expect(
      codeGraphIndexInterruptionMessage({full: true, json: true, backgroundVectors: true, project: 'web'}, false),
    ).toBe(
      'Code graph index interrupted. Rerun: threadnote graph index --project web --full --background-vectors --json',
    );
  });
});
