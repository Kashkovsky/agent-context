import {it as effectIt} from '@effect/vitest';
import {Effect, FileSystem, Path, String as EffectString} from 'effect';
import {TestClock} from 'effect/testing';
import {describe, expect} from 'vitest';
import {runCommandEffect} from '@threadnote/platform/command';
import {provideTestLayer} from '../helpers/effect-layer.js';
import {StandaloneBrokerLayer} from '../../src/effect/runtime-bootstrap.js';
import {fetchMissingNativeMergeCommits} from '../../src/workflow_automation/cycle_delivery.js';

describe('fetchMissingNativeMergeCommits', () => {
  effectIt.effect('fetches only the named missing commit and moves no ref', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({prefix: 'threadnote-merge-fetch-'});
      const git = (repo: string, args: readonly string[]) =>
        runCommandEffect(
          'git',
          ['-C', path.join(root, repo), '-c', 'user.name=Fixture', '-c', 'user.email=f@example.invalid', ...args],
          {allowFailure: true},
        ).pipe(Effect.map(result => ({code: result.exitCode, out: EffectString.trim(result.stdout)})));
      yield* git('.', ['init', '--initial-branch=main', 'remote']);
      yield* git('remote', ['commit', '--allow-empty', '-m', 'Base']);
      yield* git('.', ['clone', 'remote', 'checkout']);
      yield* git('remote', ['commit', '--allow-empty', '-m', 'Merge']);
      const merge = (yield* git('remote', ['rev-parse', 'HEAD'])).out;
      const before = (yield* git('checkout', ['show-ref'])).out;
      expect((yield* git('checkout', ['cat-file', '-e', merge])).code).not.toBe(0);
      yield* fetchMissingNativeMergeCommits(path.join(root, 'checkout'), 'origin', [merge, merge]);
      expect((yield* git('checkout', ['cat-file', '-e', merge])).code).toBe(0);
      expect((yield* git('checkout', ['show-ref'])).out).toBe(before);
      // An unavailable commit is left to the caller's proof.
      yield* fetchMissingNativeMergeCommits(path.join(root, 'checkout'), 'origin', [EffectString.repeat(40)('f')]);
    }).pipe(provideTestLayer(StandaloneBrokerLayer), TestClock.withLive),
  );
});
