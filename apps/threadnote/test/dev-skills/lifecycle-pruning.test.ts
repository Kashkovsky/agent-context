import {it as effectIt} from '@effect/vitest';
import {Effect, FileSystem, PlatformError} from 'effect';
import {TestClock} from 'effect/testing';
import {describe, expect} from 'vitest';
import {applyDevSkills, statusDevSkills} from '../../src/dev_skills/index.js';
import {DEV_SKILLS_RETAINED_PREVIOUS_GENERATIONS, generationRoot} from '../../src/dev_skills/inspection.js';
import {journalPath, receiptPath} from '../../src/dev_skills/registry.js';
import {devSkillsTestLayer, fixture} from './service-fixture.js';
import {provideTestLayer} from '../helpers/effect-layer.js';
import * as EffectRecord from 'effect/Record';
import * as EffectString from 'effect/String';

const selector = {agent: 'codex'};
const retained = DEV_SKILLS_RETAINED_PREVIOUS_GENERATIONS + 1;
const provide = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(TestClock.withLive, provideTestLayer(devSkillsTestLayer));

/** Installs and then updates through `count` distinct bundles, returning digests in install order. */
const installGenerations = Effect.fn(function* (count: number) {
  const f = yield* fixture();
  const installed = yield* f.run(applyDevSkills(f.config, 'install', selector));
  const digests = [installed.bundleDigest];
  const skillRoot = installed.target.skillRoot;
  const release = (index: number) =>
    f.fs.writeFileString(
      f.path.join(f.source, 'config/agent-skills/dev-spec/scripts/helper.py'),
      `print("release ${index}")\n`,
    );
  for (let index = 1; index < count; index++) {
    yield* release(index);
    digests.push((yield* f.run(applyDevSkills(f.config, 'update', selector))).bundleDigest);
  }
  const receiptKeys = Effect.map(f.fs.readFileString(receiptPath(f.path, skillRoot)), content =>
    EffectRecord.keys(JSON.parse(content).generations),
  );
  return {...f, skillRoot, digests, release, receiptKeys};
});

describe('retained development skills generations', () => {
  effectIt.effect('keeps the current and most recent previous generations and deletes the rest', () =>
    Effect.gen(function* () {
      const f = yield* installGenerations(retained + 2);
      expect(new Set(f.digests).size).toBe(retained + 2);
      expect(yield* f.receiptKeys).toEqual(f.digests.slice(-retained));
      for (const digest of f.digests.slice(0, 2))
        expect(yield* f.fs.exists(generationRoot(f.path, f.skillRoot, digest))).toBe(false);
      for (const digest of f.digests.slice(-retained))
        expect(yield* f.fs.exists(generationRoot(f.path, f.skillRoot, digest))).toBe(true);
      expect((yield* f.run(statusDevSkills(f.config, selector))).targets[0].installationState).toBe('current');
      expect((yield* f.run(applyDevSkills(f.config, 'update', selector))).applied).toBe(false);

      // Reinstalling a retained digest makes it the most recent one instead of the oldest.
      const reverted = f.digests[f.digests.length - retained];
      yield* f.release(f.digests.length - retained);
      expect((yield* f.run(applyDevSkills(f.config, 'update', selector))).bundleDigest).toBe(reverted);
      expect(yield* f.receiptKeys).toEqual([...f.digests.slice(-retained + 1), reverted]);
    }).pipe(provide),
  );
  effectIt.effect('recovers interrupted pruning and preserves edited or unknown files', () =>
    Effect.gen(function* () {
      const f = yield* installGenerations(retained);
      const oldest = generationRoot(f.path, f.skillRoot, f.digests[0]);
      let interrupted = false;
      const failing = FileSystem.FileSystem.of({
        ...f.fs,
        remove: (file, options) => {
          if (!interrupted && EffectString.startsWith(oldest)(file)) {
            interrupted = true;
            return Effect.fail(PlatformError.badArgument({module: 'FileSystem', method: 'remove'}));
          }
          return f.fs.remove(file, options);
        },
      });
      yield* f.release(retained);
      expect(
        yield* f
          .run(applyDevSkills(f.config, 'update', selector))
          .pipe(Effect.provideService(FileSystem.FileSystem, failing), Effect.result),
      ).toMatchObject({_tag: 'Failure'});
      expect(interrupted).toBe(true);
      expect((yield* f.run(statusDevSkills(f.config, selector))).targets[0].installationState).toBe('recovery-needed');

      const edited = f.path.join(oldest, 'dev-spec/references/notes.md');
      const unknown = f.path.join(oldest, 'dev-plan/keep.txt');
      yield* f.fs.writeFileString(edited, 'user edit');
      yield* f.fs.writeFileString(unknown, 'unowned bytes');
      expect((yield* f.run(applyDevSkills(f.config, 'update', selector))).recovered).toBe(true);
      expect(yield* f.fs.exists(journalPath(f.path, f.skillRoot))).toBe(false);
      expect((yield* f.receiptKeys).length).toBe(retained);
      expect(yield* f.receiptKeys).not.toContain(f.digests[0]);
      expect(yield* f.fs.readFileString(edited)).toBe('user edit');
      expect(yield* f.fs.readFileString(unknown)).toBe('unowned bytes');
      expect(yield* f.fs.exists(f.path.join(oldest, 'dev-spec/SKILL.md'))).toBe(false);
      expect(yield* f.fs.exists(f.path.join(oldest, 'dev-cycle'))).toBe(false);
      expect((yield* f.run(statusDevSkills(f.config, selector))).targets[0].installationState).toBe('current');
    }).pipe(provide),
  );
});
