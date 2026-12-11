import * as BunServices from '@effect/platform-bun/BunServices';
import {expect, it as effectIt} from '@effect/vitest';
import {Effect, FileSystem, Path} from 'effect';
import {TestClock} from 'effect/testing';
import {resolutionCandidateSpill} from '../../src/indexer/resolution_candidate_closure.js';

const PREFIX = 'resolution-candidate-spill-';
const HOUR = 60 * 60 * 1_000;

const temporaryDatabase = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directory = yield* fs.makeTempDirectoryScoped({prefix: 'threadnote-spill-test-'});
  return {fs, path, directory, databasePath: path.join(directory, 'graph.sqlite')};
});

effectIt.layer(BunServices.layer)('resolution candidate spill', it => {
  it.effect('reads appended bytes at their offsets and removes the scratch directory with its scope', () =>
    Effect.gen(function* () {
      const {fs, directory, databasePath} = yield* temporaryDatabase;
      yield* Effect.scoped(
        Effect.gen(function* () {
          const spill = yield* resolutionCandidateSpill(databasePath);
          if (spill === undefined) return yield* Effect.die('spill unavailable');
          const readBack = (position: number, length: number) => {
            const buffer = new Uint8Array(length);
            return spill.read(buffer, position).pipe(Effect.map(() => [...buffer]));
          };
          const first = yield* spill.append(new Uint8Array([1, 2, 3]));
          const second = yield* spill.append(new Uint8Array([4, 5]));
          expect([first, second]).toEqual([0, 3]);
          expect(yield* readBack(first, 3)).toEqual([1, 2, 3]);
          // A read must not move where the next append lands.
          const third = yield* spill.append(new Uint8Array([6]));
          expect(third).toBe(5);
          expect(yield* readBack(second, 2)).toEqual([4, 5]);
          expect(yield* readBack(third, 1)).toEqual([6]);
          expect(yield* fs.readDirectory(directory)).toEqual([expect.stringMatching(`^${PREFIX}`)]);
        }),
      );
      expect(yield* fs.readDirectory(directory)).toEqual([]);
    }),
  );

  it.effect('sweeps only prefixed directories older than 24 hours', () =>
    Effect.gen(function* () {
      const {fs, path, directory, databasePath} = yield* temporaryDatabase;
      const now = 1_000 * HOUR;
      yield* TestClock.setTime(now);
      const age = (name: string, hours: number) => {
        const modified = new Date(now - hours * HOUR);
        return fs.utimes(path.join(directory, name), modified, modified);
      };
      const abandoned = `${PREFIX}abandoned`;
      const fresh = `${PREFIX}fresh`;
      const unrelated = 'unrelated-old';
      const regularFile = `${PREFIX}regular-file`;
      yield* Effect.forEach([abandoned, fresh, unrelated], name => fs.makeDirectory(path.join(directory, name)));
      // A crashed scan leaves its scratch file behind, so removal must be recursive.
      yield* fs.writeFileString(path.join(directory, abandoned, 'scratch'), 'left behind');
      yield* fs.writeFileString(path.join(directory, regularFile), 'not a directory');
      yield* Effect.forEach([abandoned, unrelated, regularFile], name => age(name, 25));
      yield* age(fresh, 23);

      yield* Effect.scoped(resolutionCandidateSpill(databasePath));

      expect([...(yield* fs.readDirectory(directory))].sort()).toEqual([fresh, regularFile, unrelated].sort());
    }),
  );
});
