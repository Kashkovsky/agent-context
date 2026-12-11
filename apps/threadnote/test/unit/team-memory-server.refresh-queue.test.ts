import {it as effectIt} from '@effect/vitest';
import {Array as EffectArray, Deferred, Duration, Effect} from 'effect';
import {TestClock} from 'effect/testing';
import {describe, expect} from 'vitest';
import {ApplicationLayer} from '@threadnote/threadnote/effect/runtime';
import {
  DEFAULT_RECONCILE_INTERVAL_MILLISECONDS,
  DEFAULT_REFRESH_DEBOUNCE_MILLISECONDS,
  MIN_SIGNAL_REFRESH_INTERVAL_MILLISECONDS,
} from '@threadnote/threadnote/team_memory_server/refresh_queue';
import {provideTestLayer} from '../helpers/effect-layer.js';
import {
  gitResult,
  makeScriptedShareGit,
  scriptedSha,
  settleFibers as settle,
  startScriptedWriter,
  untilTrue,
} from '../helpers/team-memory-server.js';

const fetchesOf = (git: ReturnType<typeof makeScriptedShareGit>) =>
  EffectArray.filter(git.calls, call => call.args[0] === 'fetch').length;

const until = (what: string, check: () => boolean) => untilTrue(what, check);

describe('team memory share refresh queue', () => {
  effectIt.effect(
    'ten notifications in one second cause one fetch, and notifications during a refresh leave one pending refresh',
    () =>
      Effect.gen(function* () {
        // The first fetch waits until the test releases it.
        const hold = yield* Deferred.make<void>();
        const git = makeScriptedShareGit(
          () => Effect.succeed(gitResult()),
          call =>
            call.args[0] === 'fetch' ? Effect.andThen(Deferred.await(hold), Effect.succeed(gitResult())) : undefined,
        );
        const writer = yield* startScriptedWriter(git);

        for (let index = 0; index < 10; index += 1) {
          expect(yield* writer.requestRefresh('docs')).toBe(true);
          yield* TestClock.adjust(Duration.millis(100));
        }
        yield* TestClock.adjust(Duration.millis(DEFAULT_REFRESH_DEBOUNCE_MILLISECONDS));
        yield* until('the first fetch', () => fetchesOf(git) === 1);

        // The fetch waits; notifications meanwhile become one pending refresh.
        for (let index = 0; index < 5; index += 1) yield* writer.requestRefresh('docs');
        yield* settle;
        expect(fetchesOf(git)).toBe(1);
        yield* Deferred.succeed(hold, undefined);
        yield* settle;
        // The notification route needs no token, so a flood refreshes a share at most once per minimum interval.
        yield* TestClock.adjust(Duration.millis(DEFAULT_REFRESH_DEBOUNCE_MILLISECONDS));
        yield* settle;
        expect(fetchesOf(git)).toBe(1);
        yield* TestClock.adjust(Duration.millis(MIN_SIGNAL_REFRESH_INTERVAL_MILLISECONDS));
        yield* until('the pending fetch', () => fetchesOf(git) === 2);
        for (let index = 0; index < 50; index += 1) {
          yield* writer.requestRefresh('docs');
          yield* TestClock.adjust(Duration.millis(500));
        }
        yield* settle;
        expect(fetchesOf(git)).toBe(2);
        yield* TestClock.adjust(Duration.millis(MIN_SIGNAL_REFRESH_INTERVAL_MILLISECONDS));
        yield* until('the third fetch', () => fetchesOf(git) === 3);
        yield* TestClock.adjust(Duration.millis(MIN_SIGNAL_REFRESH_INTERVAL_MILLISECONDS));
        yield* settle;
        expect(fetchesOf(git)).toBe(3);
        // A share that the writer does not serve is not queued.
        expect(yield* writer.requestRefresh('unknown')).toBe(false);
      }).pipe(provideTestLayer(ApplicationLayer)),
  );

  effectIt.effect('without a notification, the reconcile check refreshes a share whose remote head changed', () =>
    Effect.gen(function* () {
      let remote = scriptedSha(7);
      let tracked = scriptedSha(7);
      const git = makeScriptedShareGit(
        () => Effect.succeed(gitResult()),
        call => {
          if (call.args[0] === 'ls-remote') return Effect.succeed(gitResult(`${remote}\trefs/heads/main\n`));
          if (call.args[0] === 'rev-parse' && call.args.includes('refs/remotes/origin/main'))
            return Effect.succeed(gitResult(`${tracked}\n`));
          if (call.args[0] === 'fetch')
            return Effect.sync(() => {
              tracked = remote;
              return gitResult();
            });
          return undefined;
        },
      );
      yield* startScriptedWriter(git);
      const checks = () => EffectArray.filter(git.calls, call => call.args[0] === 'ls-remote').length;

      // An unchanged remote head fetches nothing.
      yield* TestClock.adjust(Duration.millis(DEFAULT_RECONCILE_INTERVAL_MILLISECONDS));
      yield* until('the first reconcile check', () => checks() === 1);
      yield* settle;
      expect(fetchesOf(git)).toBe(0);

      // A laptop pushed, and no notification reached the writer.
      remote = scriptedSha(8);
      yield* TestClock.adjust(Duration.millis(DEFAULT_RECONCILE_INTERVAL_MILLISECONDS));
      yield* until('the second reconcile check', () => checks() === 2);
      yield* settle;
      yield* TestClock.adjust(Duration.millis(DEFAULT_REFRESH_DEBOUNCE_MILLISECONDS));
      yield* until('the refresh fetch', () => fetchesOf(git) === 1);
    }).pipe(provideTestLayer(ApplicationLayer)),
  );

  effectIt.effect('an operator retry does not wait for the minimum signal interval', () =>
    Effect.gen(function* () {
      const git = makeScriptedShareGit(() => Effect.succeed(gitResult()));
      const writer = yield* startScriptedWriter(git);
      yield* writer.requestRefresh('docs');
      yield* TestClock.adjust(Duration.millis(DEFAULT_REFRESH_DEBOUNCE_MILLISECONDS));
      yield* until('the first fetch', () => fetchesOf(git) === 1);
      yield* writer.requestRefresh('docs');
      yield* settle;
      yield* writer.retryShare('docs');
      yield* TestClock.adjust(Duration.millis(DEFAULT_REFRESH_DEBOUNCE_MILLISECONDS));
      yield* until('the retry fetch', () => fetchesOf(git) === 2);
    }).pipe(provideTestLayer(ApplicationLayer)),
  );

  effectIt.effect('a share that left the config takes no signal and runs no reconcile check', () =>
    Effect.gen(function* () {
      const git = makeScriptedShareGit(() => Effect.succeed(gitResult()));
      const writer = yield* startScriptedWriter(git);
      const checks = () => EffectArray.filter(git.calls, call => call.args[0] === 'ls-remote').length;
      yield* writer.retainRefreshes(new Set());
      expect(yield* writer.requestRefresh('docs')).toBe(false);
      yield* TestClock.adjust(Duration.millis(2 * DEFAULT_RECONCILE_INTERVAL_MILLISECONDS));
      yield* settle;
      expect(checks()).toBe(0);
      expect(fetchesOf(git)).toBe(0);
      // Back in the config, the share refreshes again.
      yield* writer.retainRefreshes(new Set(['docs']));
      expect(yield* writer.requestRefresh('docs')).toBe(true);
      yield* TestClock.adjust(Duration.millis(DEFAULT_REFRESH_DEBOUNCE_MILLISECONDS));
      yield* until('the fetch', () => fetchesOf(git) === 1);
    }).pipe(provideTestLayer(ApplicationLayer)),
  );
});
