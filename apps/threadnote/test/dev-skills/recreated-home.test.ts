import {it as effectIt} from '@effect/vitest';
import {Array as Arr, Effect, Option, Record as Rec} from 'effect';
import {TestClock} from 'effect/testing';
import {describe, expect} from 'vitest';
import {applyDevSkills, previewDevSkills} from '../../src/dev_skills/index.js';
import {
  consumerId,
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

  effectIt.effect('keeps the entry of a home on an absent volume', () =>
    provide(
      Effect.gen(function* () {
        const f = yield* fixture();
        yield* f.run(applyDevSkills(f.config, 'install', selector));
        const file = runtimeIndexPath(f.path, f.runtime);
        const index = JSON.parse(yield* f.fs.readFileString(file));
        const [entry] = Rec.values(parseRuntimeIndex(index).enrollments);
        const container = process.platform === 'darwin' ? '/Volumes' : '/mnt';
        const unmounted = {...entry, home: `${container}/threadnote-absent-volume-fixture/home`};
        const id = consumerId(unmounted);
        index.enrollments[id] = unmounted;
        yield* f.fs.writeFileString(file, JSON.stringify(index));
        expect(yield* f.run(pruneDeletedHomeEnrollments(f.runtime))).toBe(0);
        expect(Rec.keys(yield* enrollments(f))).toContain(id);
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
