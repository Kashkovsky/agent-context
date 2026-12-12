import {it as effectIt} from '@effect/vitest';
import {Array as Arr, Effect, Option, Record as Rec} from 'effect';
import {TestClock} from 'effect/testing';
import {describe, expect} from 'vitest';
import {applyDevSkills, previewDevSkills} from '../../src/dev_skills/index.js';
import {
  consumerId,
  enablementJournalPath,
  homeIndexPath,
  parseRuntimeIndex,
  pruneDeletedHomeEnrollments,
  runtimeIndexPath,
} from '../../src/dev_skills/registry.js';
import {devSkillsTestLayer, fixture} from './service-fixture.js';
import {provideTestLayer} from '../helpers/effect-layer.js';

const selector = {agent: 'claude-code'};
const provide = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(TestClock.withLive, provideTestLayer(devSkillsTestLayer));
const enrollments = Effect.fn(function* (f: Effect.Success<ReturnType<typeof fixture>>) {
  return parseRuntimeIndex(JSON.parse(yield* f.fs.readFileString(runtimeIndexPath(f.path, f.runtime)))).enrollments;
});

describe('dev skills in a re-created home', () => {
  effectIt.effect('installs again after the home was deleted and re-created', () =>
    provide(
      Effect.gen(function* () {
        const f = yield* fixture();
        const first = yield* f.run(applyDevSkills(f.config, 'install', selector));
        yield* f.fs.remove(f.home, {recursive: true});
        yield* f.fs.makeDirectory(f.home, {mode: 0o700});
        const preview = yield* f.run(previewDevSkills(f.config, 'install', selector));
        expect(preview.issues).toEqual([]);
        const second = yield* f.run(applyDevSkills(f.config, 'install', selector));
        expect(second.consumerId).toBe(first.consumerId);
        expect(Rec.keys(yield* enrollments(f))).toEqual([first.consumerId]);
        expect(yield* f.fs.exists(homeIndexPath(f.path, f.home))).toBe(true);
      }),
    ),
  );

  effectIt.effect('recovers every target of a re-created home', () =>
    provide(
      Effect.gen(function* () {
        const f = yield* fixture();
        const targets = [selector, {agent: 'codex'}];
        const ids = [];
        for (const target of targets) ids.push((yield* f.run(applyDevSkills(f.config, 'install', target))).consumerId);
        yield* f.fs.remove(f.home, {recursive: true});
        yield* f.fs.makeDirectory(f.home, {mode: 0o700});
        for (const target of targets) yield* f.run(applyDevSkills(f.config, 'install', target));
        expect(Rec.keys(yield* enrollments(f)).sort()).toEqual(ids.sort());
      }),
    ),
  );

  effectIt.effect('drops the registry entry of another deleted home on the next write', () =>
    provide(
      Effect.gen(function* () {
        const f = yield* fixture();
        const other = f.path.join(f.path.dirname(f.home), 'deleted-home');
        yield* f.run(applyDevSkills({...f.config, agentContextHome: other}, 'install', selector));
        yield* f.fs.remove(other, {recursive: true});
        yield* f.run(applyDevSkills(f.config, 'install', selector));
        const homes = Arr.map(Rec.values(yield* enrollments(f)), entry => entry.home);
        expect(homes).toEqual([f.home]);
      }),
    ),
  );

  // Each case registers a second, absent home next to the installed one, then runs a prune-only write.
  const pruneWithAbsentHome = Effect.fn(function* (
    f: Effect.Success<ReturnType<typeof fixture>>,
    home: (scratch: string) => string,
    prepare: (scratch: string) => Effect.Effect<void, unknown> = () => Effect.void,
  ) {
    yield* f.run(applyDevSkills(f.config, 'install', selector));
    const scratch = f.path.join(f.path.dirname(f.home), 'scratch');
    yield* f.fs.makeDirectory(scratch, {recursive: true});
    yield* f.fs.writeFileString(f.path.join(scratch, 'keep'), '');
    yield* prepare(scratch);
    const file = runtimeIndexPath(f.path, f.runtime);
    const index = JSON.parse(yield* f.fs.readFileString(file));
    const [entry] = Rec.values(parseRuntimeIndex(index).enrollments);
    const absent = {...entry, home: home(scratch)};
    const id = consumerId(absent);
    index.enrollments[id] = absent;
    yield* f.fs.writeFileString(file, JSON.stringify(index));
    const removed = yield* f.run(pruneDeletedHomeEnrollments(f.runtime));
    return {id, removed, kept: Rec.keys(yield* enrollments(f)).includes(id)};
  });

  effectIt.effect('prunes an absent home below an ordinary directory', () =>
    provide(
      Effect.gen(function* () {
        const f = yield* fixture();
        const result = yield* pruneWithAbsentHome(f, scratch => f.path.join(scratch, 'gone', 'home'));
        expect(result).toMatchObject({removed: 1, kept: false});
      }),
    ),
  );

  effectIt.effect('keeps an absent home on an unmounted volume, a mount point or behind a dangling link', () =>
    provide(
      Effect.gen(function* () {
        const f = yield* fixture();
        const container = process.platform === 'darwin' ? '/Volumes' : '/mnt';
        const cases = [
          {home: () => `${container}/threadnote-absent-volume-fixture/home`},
          {
            home: (scratch: string) => f.path.join(scratch, 'mount', 'home'),
            prepare: (scratch: string) => f.fs.makeDirectory(f.path.join(scratch, 'mount')),
          },
          {
            home: (scratch: string) => f.path.join(scratch, 'link', 'home'),
            prepare: (scratch: string) =>
              f.fs.symlink(f.path.join(scratch, 'unmounted-target'), f.path.join(scratch, 'link')),
          },
        ];
        for (const item of cases) {
          yield* f.fs.remove(f.path.join(f.path.dirname(f.home), 'scratch'), {recursive: true, force: true});
          const result = yield* pruneWithAbsentHome(f, item.home, item.prepare);
          expect(result).toMatchObject({removed: 0, kept: true});
        }
      }),
    ),
  );

  effectIt.effect('keeps every entry while an enrolled target has a pending journal', () =>
    provide(
      Effect.gen(function* () {
        const f = yield* fixture();
        const result = yield* pruneWithAbsentHome(
          f,
          scratch => f.path.join(scratch, 'gone', 'home'),
          () => f.fs.writeFileString(enablementJournalPath(f.path, f.home), '{}'),
        );
        expect(result).toMatchObject({removed: 0, kept: true});
      }),
    ),
  );

  effectIt.effect('skips the prune when a kept entry has an unreadable journal path', () =>
    provide(
      Effect.gen(function* () {
        const f = yield* fixture();
        const result = yield* pruneWithAbsentHome(
          f,
          scratch => f.path.join(scratch, 'gone', 'home'),
          scratch =>
            Effect.gen(function* () {
              // A second absent home behind a dangling link: kept, and its journal path is unsafe to read.
              yield* f.fs.symlink(f.path.join(scratch, 'unmounted-target'), f.path.join(scratch, 'link'));
              const file = runtimeIndexPath(f.path, f.runtime);
              const index = JSON.parse(yield* f.fs.readFileString(file));
              const [entry] = Rec.values(parseRuntimeIndex(index).enrollments);
              const linked = {...entry, home: f.path.join(scratch, 'link', 'home')};
              index.enrollments[consumerId(linked)] = linked;
              yield* f.fs.writeFileString(file, JSON.stringify(index));
            }),
        );
        expect(result).toMatchObject({removed: 0, kept: true});
      }),
    ),
  );

  effectIt.effect('names the registry, the home and a recovery step for a real disagreement', () =>
    provide(
      Effect.gen(function* () {
        const f = yield* fixture();
        const installed = yield* f.run(applyDevSkills(f.config, 'install', selector));
        const file = homeIndexPath(f.path, f.home);
        const index = JSON.parse(yield* f.fs.readFileString(file));
        delete index.targets[installed.consumerId];
        yield* f.fs.writeFileString(file, JSON.stringify(index));
        const preview = yield* f.run(previewDevSkills(f.config, 'install', selector));
        const message = Option.match(
          Arr.findFirst(preview.issues, issue => issue.code === 'incomplete'),
          {onNone: () => '', onSome: issue => issue.message},
        );
        expect(message).toContain(runtimeIndexPath(f.path, f.runtime));
        expect(message).toContain(f.home);
        expect(message).toContain('threadnote dev-skills status --agent claude-code');
      }),
    ),
  );
});
