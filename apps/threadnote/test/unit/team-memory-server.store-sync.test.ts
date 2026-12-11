import {it as effectIt} from '@effect/vitest';
import {Array as EffectArray, Deferred, Effect, Fiber, FileSystem, Path, String as EffectString} from 'effect';
import {describe, expect} from 'vitest';
import {ApplicationLayer} from '@threadnote/threadnote/effect/runtime';
import {
  TEAM_MEMORY_STORE_SYNC_PATH,
  TEAM_MEMORY_UNRESOLVED_REMOTE_PATH,
} from '@threadnote/threadnote/team_memory_server/reconcile';
import {provideTestLayer} from '../helpers/effect-layer.js';
import {
  gitResult,
  makeScriptedShareGit,
  scriptedSha,
  startScriptedWriter,
  untilTrue as until,
} from '../helpers/team-memory-server.js';

describe('team memory share store sync at start', () => {
  effectIt.effect('a share is not served until its lane read its store sync state', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const hold = yield* Deferred.make<void>();
      const git = makeScriptedShareGit(
        () => Effect.succeed(gitResult()),
        call =>
          call.args[0] === 'rev-parse' &&
          call.args[1] === '--abbrev-ref' &&
          EffectString.endsWith('mobile')(call.worktree)
            ? Effect.andThen(Deferred.await(hold), Effect.succeed(gitResult('main\n')))
            : undefined,
      );
      const writer = yield* startScriptedWriter(git);
      const worktree = path.join(yield* fs.makeTempDirectoryScoped({prefix: 'team-memory-lane-'}), 'mobile');
      yield* fs.makeDirectory(worktree, {recursive: true});
      const adding = yield* Effect.forkChild(writer.addShare({id: 'mobile', worktree}));
      yield* until('the lane preparation', () =>
        EffectArray.some(git.calls, call => EffectString.endsWith('mobile')(call.worktree)),
      );
      expect(writer.hasShare('mobile')).toBe(false);
      expect(writer.lockFor('mobile')).toBeUndefined();
      expect(yield* writer.requestRefresh('mobile')).toBe(false);
      yield* Deferred.succeed(hold, undefined);
      yield* Fiber.join(adding);
      expect(writer.hasShare('mobile')).toBe(true);
    }).pipe(provideTestLayer(ApplicationLayer)),
  );

  effectIt.effect(
    'a corrupt unresolved remote file makes the store follow all of HEAD over a marker with a start, once',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const git = makeScriptedShareGit(() => Effect.succeed(gitResult()));
        let listFile = '';
        yield* startScriptedWriter(git, home =>
          Effect.gen(function* () {
            const markers = path.join(home, ...TEAM_MEMORY_STORE_SYNC_PATH);
            const unresolved = path.join(home, ...TEAM_MEMORY_UNRESOLVED_REMOTE_PATH);
            yield* fs.makeDirectory(markers, {recursive: true});
            yield* fs.makeDirectory(unresolved, {recursive: true});
            yield* fs.writeFileString(
              path.join(markers, 'docs.json'),
              JSON.stringify({from: scriptedSha(9), since: 1}),
            );
            listFile = path.join(unresolved, 'docs.json');
            yield* fs.writeFileString(listFile, '{not json');
          }),
        );
        // A full follow lists every owned memory path instead of the changes since the marker start.
        expect(
          EffectArray.some(git.calls, call => call.args[0] === 'ls-files' && call.args.includes('durable/projects')),
        ).toBe(true);
        expect(EffectArray.some(git.calls, call => call.args[0] === 'diff' && call.args.includes(scriptedSha(9)))).toBe(
          false,
        );
        // The full follow found no refused file, so the list leaves the volume and the next start follows nothing.
        expect(yield* fs.exists(listFile)).toBe(false);
        expect(yield* fs.exists(`${listFile}.corrupt`)).toBe(true);
      }).pipe(provideTestLayer(ApplicationLayer)),
  );
});
