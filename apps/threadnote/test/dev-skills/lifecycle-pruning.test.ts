import {it as effectIt} from '@effect/vitest';
import {Effect, FileSystem} from 'effect';
import {TestClock} from 'effect/testing';
import {describe, expect} from 'vitest';
import {applyDevSkills, statusDevSkills} from '../../src/dev_skills/index.js';
import {DEV_SKILLS_RETAINED_PREVIOUS_GENERATIONS, generationRoot} from '../../src/dev_skills/inspection.js';
import {journalPath, receiptPath} from '../../src/dev_skills/registry.js';
import {readTransactionConsumer, recoverTransaction} from '../../src/dev_skills/transaction.js';
import {devSkillsTestLayer, fixture, snapshot} from './service-fixture.js';
import {provideTestLayer} from '../helpers/effect-layer.js';
import {Array as EffectArray, Option as EffectOption} from 'effect';
import * as EffectRecord from 'effect/Record';

const selector = {agent: 'codex'};
const retained = DEV_SKILLS_RETAINED_PREVIOUS_GENERATIONS + 1;
const provide = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(TestClock.withLive, provideTestLayer(devSkillsTestLayer));
const json = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`;

interface JournalChange {
  path: string;
  before: string | null;
  after: string | null;
}
interface PrunedJournal {
  changes: JournalChange[];
  pruned?: string[];
}
function parsePrunedJournal(value: unknown): PrunedJournal {
  if (typeof value !== 'object' || value === null || !('changes' in value) || !EffectArray.isArray(value.changes))
    throw new Error('Expected a development skills journal');
  const pruned = 'pruned' in value ? value.pruned : undefined;
  if (
    pruned !== undefined &&
    !(EffectArray.isArray(pruned) && EffectArray.every(pruned, item => typeof item === 'string'))
  )
    throw new Error('Expected pruned digests');
  const changes = EffectArray.map(value.changes, change => {
    if (
      typeof change !== 'object' ||
      change === null ||
      !('path' in change) ||
      typeof change.path !== 'string' ||
      !('before' in change) ||
      !(change.before === null || typeof change.before === 'string') ||
      !('after' in change) ||
      !(change.after === null || typeof change.after === 'string')
    )
      throw new Error('Expected a journal change with path and before/after images');
    return {path: change.path, before: change.before, after: change.after};
  });
  return {...value, changes, ...(pruned === undefined ? {} : {pruned: EffectArray.map(pruned, String)})};
}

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
  const receiptFile = receiptPath(f.path, skillRoot);
  const receiptKeys = Effect.map(f.fs.readFileString(receiptFile), content =>
    EffectRecord.keys(JSON.parse(content).generations),
  );
  const journalFile = journalPath(f.path, skillRoot);
  /** Updates to the next release but loses the response after the receipt write, leaving the journal. */
  const interruptedUpdate = Effect.gen(function* () {
    yield* release(digests.length);
    let interrupted = false;
    const losing = FileSystem.FileSystem.of({
      ...f.fs,
      rename: (from, to) => {
        if (!interrupted && to === receiptFile) {
          interrupted = true;
          return f.fs.rename(from, to).pipe(Effect.andThen(f.fs.rename(f.path.join(f.root, 'missing'), to)));
        }
        return f.fs.rename(from, to);
      },
    });
    expect(
      yield* f
        .run(applyDevSkills(f.config, 'update', selector))
        .pipe(Effect.provideService(FileSystem.FileSystem, losing), Effect.result),
    ).toMatchObject({_tag: 'Failure'});
    expect(interrupted).toBe(true);
    return parsePrunedJournal(JSON.parse(yield* f.fs.readFileString(journalFile)));
  });
  const receiptChange = (journal: PrunedJournal) =>
    EffectOption.getOrThrow(EffectArray.findFirst(journal.changes, change => change.path === receiptFile));
  const recover = Effect.gen(function* () {
    const consumer = yield* f.run(readTransactionConsumer(skillRoot));
    return yield* f.run(recoverTransaction(consumer!));
  });
  return {
    ...f,
    skillRoot,
    digests,
    release,
    receiptFile,
    receiptKeys,
    journalFile,
    interruptedUpdate,
    receiptChange,
    recover,
  };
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
      const receipt = yield* f.fs.readFileString(f.receiptFile);
      expect((yield* f.run(applyDevSkills(f.config, 'update', selector))).applied).toBe(false);
      expect(yield* f.fs.readFileString(f.receiptFile)).toBe(receipt);

      // Reinstalling a retained digest makes it the most recent one instead of the oldest.
      const reverted = f.digests[f.digests.length - retained];
      yield* f.release(f.digests.length - retained);
      expect((yield* f.run(applyDevSkills(f.config, 'update', selector))).bundleDigest).toBe(reverted);
      expect(yield* f.receiptKeys).toEqual([...f.digests.slice(-retained + 1), reverted]);
    }).pipe(provide),
  );
  effectIt.effect('keeps the previous current generation when an older receipt holds it early', () =>
    Effect.gen(function* () {
      const f = yield* installGenerations(retained);
      const current = f.digests.at(-1)!;
      // Receipts written before pruning kept a reinstalled digest at its first key position.
      const receipt = JSON.parse(yield* f.fs.readFileString(f.receiptFile));
      receipt.generations = EffectRecord.fromEntries(
        EffectArray.map([current, ...f.digests.slice(0, -1)], key => [key, receipt.generations[key]] as const),
      );
      yield* f.fs.writeFileString(f.receiptFile, json(receipt));
      yield* f.release(retained);
      const next = (yield* f.run(applyDevSkills(f.config, 'update', selector))).bundleDigest;
      expect(yield* f.receiptKeys).toEqual([...f.digests.slice(1, -1), current, next]);
      expect(yield* f.fs.exists(generationRoot(f.path, f.skillRoot, current))).toBe(true);
      expect(yield* f.fs.exists(generationRoot(f.path, f.skillRoot, f.digests[0]))).toBe(false);
    }).pipe(provide),
  );
  effectIt.effect('recovers interrupted pruning and preserves edited or unknown files', () =>
    Effect.gen(function* () {
      const f = yield* installGenerations(retained);
      const oldest = generationRoot(f.path, f.skillRoot, f.digests[0]);
      expect((yield* f.interruptedUpdate).pruned).toEqual([f.digests[0]]);
      expect((yield* f.run(statusDevSkills(f.config, selector))).targets[0].installationState).toBe('recovery-needed');
      expect(yield* f.fs.exists(f.path.join(oldest, 'dev-spec/SKILL.md'))).toBe(true);

      const edited = f.path.join(oldest, 'dev-spec/references/notes.md');
      const unknown = f.path.join(oldest, 'dev-plan/keep.txt');
      yield* f.fs.writeFileString(edited, 'user edit');
      yield* f.fs.writeFileString(unknown, 'unowned bytes');
      expect((yield* f.run(applyDevSkills(f.config, 'update', selector))).recovered).toBe(true);
      expect(yield* f.fs.exists(f.journalFile)).toBe(false);
      expect((yield* f.receiptKeys).length).toBe(retained);
      expect(yield* f.receiptKeys).not.toContain(f.digests[0]);
      expect(yield* f.fs.readFileString(edited)).toBe('user edit');
      expect(yield* f.fs.readFileString(unknown)).toBe('unowned bytes');
      expect(yield* f.fs.exists(f.path.join(oldest, 'dev-spec/SKILL.md'))).toBe(false);
      expect(yield* f.fs.exists(f.path.join(oldest, 'dev-cycle'))).toBe(false);
      expect((yield* f.run(statusDevSkills(f.config, selector))).targets[0].installationState).toBe('current');
    }).pipe(provide),
  );
  effectIt.effect('recovers a journal from before pruning with its full retained ownership', () =>
    Effect.gen(function* () {
      const f = yield* installGenerations(retained);
      const journal = yield* f.interruptedUpdate;
      // The previous runtime wrote no pruned field and kept every generation in the receipt postimage.
      const change = f.receiptChange(journal);
      const before = JSON.parse(change.before!);
      const after = JSON.parse(change.after!);
      const next = after.manifest.digest;
      after.generations = {...before.generations, [next]: after.manifest};
      change.after = json(after);
      delete journal.pruned;
      yield* f.fs.writeFileString(f.journalFile, JSON.stringify(journal));
      yield* f.fs.writeFileString(f.receiptFile, change.after);
      expect(yield* f.recover).toBe(true);
      expect(yield* f.fs.exists(f.journalFile)).toBe(false);
      expect(yield* f.receiptKeys).toEqual([...f.digests, next]);
      for (const digest of [...f.digests, next])
        expect(yield* f.fs.exists(generationRoot(f.path, f.skillRoot, digest))).toBe(true);
    }).pipe(provide),
  );
  for (const tamper of ['pruned set', 'generation order'] as const)
    effectIt.effect(`rejects a journal with a tampered ${tamper} and deletes nothing`, () =>
      Effect.gen(function* () {
        const f = yield* installGenerations(retained);
        const journal = yield* f.interruptedUpdate;
        if (tamper === 'pruned set') journal.pruned = [];
        else {
          const change = f.receiptChange(journal);
          const after = JSON.parse(change.after!);
          const keys = EffectRecord.keys(after.generations);
          after.generations = EffectRecord.fromEntries(
            EffectArray.map([...keys.slice(1), keys[0]], key => [key, after.generations[key]] as const),
          );
          change.after = json(after);
        }
        yield* f.fs.writeFileString(f.journalFile, JSON.stringify(journal));
        const before = yield* snapshot(f.root);
        expect(yield* f.recover.pipe(Effect.result)).toMatchObject({_tag: 'Failure'});
        expect(yield* snapshot(f.root)).toEqual(before);
      }).pipe(provide),
    );
});
