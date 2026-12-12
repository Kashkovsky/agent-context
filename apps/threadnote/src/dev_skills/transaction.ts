import * as EffectString from 'effect/String';
import {Array as EffectArray} from 'effect';
import {Effect, FileSystem, Path} from 'effect';
import {runtimeNativeDescriptorOperations} from '@threadnote/platform/system';
import type {DevSkillsBundle, DevSkillsConsumer, DevSkillsManifest} from './contract.js';
import {
  assertSafePath,
  compareWrite,
  decode,
  fail,
  hash,
  isRecord,
  json,
  readOptional,
  requireValue,
  statOptional,
  stableJson,
} from './files.js';
import {
  generationRoot,
  isOwnedRendering,
  ownedRenderings,
  retainGenerations,
  verifyGeneration,
  verifyHistoricalProjection,
} from './inspection.js';
import {DEV_SKILLS_MAX_HISTORICAL_SUPPORT_MEMBERS, parseHistoricalDevSkillsManifest} from './manifest.js';
import {digest} from './refresh_state.js';
import {
  consumerId,
  homeIndexPath,
  journalPath,
  parseHomeIndex,
  parseReceipt,
  parseRuntimeIndex,
  parseTarget,
  receiptPath,
  runtimeIndexPath,
} from './registry.js';
import type {FileChange, PlannedMutation} from './plan.js';
import * as EffectRecord from 'effect/Record';
import * as Effect2 from 'effect';
import {Option as EffectOption} from 'effect';

interface Journal {
  readonly schemaVersion: 1;
  readonly consumer: DevSkillsConsumer;
  readonly previewDigest: string;
  readonly generation: DevSkillsBundle | null;
  readonly changes: readonly FileChange[];
  readonly enabled: boolean;
  readonly createdBy?: string;
  /**
   * Generations the receipt stops owning. Undefined only in a journal written before pruning existed: that journal
   * keeps every generation and prunes nothing.
   */
  readonly pruned: readonly string[] | undefined;
}
function parseBundle(value: unknown): DevSkillsBundle | null {
  if (value === null) return null;
  requireValue(isRecord(value) && isRecord(value.files), 'Invalid transaction generation.');
  const manifest = parseHistoricalDevSkillsManifest(value.manifest);
  const files: Record<string, string> = {};
  requireValue(
    EffectRecord.keys(value.files).length === EffectRecord.keys(manifest.hashes).length,
    'Invalid transaction inventory.',
  );
  let size = 0;
  for (const [file, digest] of EffectRecord.toEntries(manifest.hashes)) {
    const encoded = value.files[file];
    requireValue(typeof encoded === 'string', 'Missing transaction payload.');
    const bytes = Buffer.from(encoded, 'base64');
    size += bytes.length;
    requireValue(
      size <= 2_000_000 && bytes.toString('base64') === encoded && hash(bytes) === digest,
      'Transaction payload differs from its immutable manifest.',
    );
    files[file] = encoded;
  }
  return {manifest, files};
}
function assertTransition(journal: Journal, path: Path.Path) {
  const {consumer, changes, generation} = journal;
  const target = consumer.target;
  const id = consumerId(consumer);
  const receiptChange = EffectOption.getOrUndefined(
    EffectArray.findFirst(changes, change => change.path === receiptPath(path, target.skillRoot)),
  );
  requireValue(
    receiptChange?.after !== null && receiptChange?.after !== undefined,
    'A transaction requires its physical ownership transition.',
  );
  const before = receiptChange.before === null ? undefined : parseReceipt(JSON.parse(receiptChange.before));
  const after = parseReceipt(JSON.parse(receiptChange.after));
  const others = (values: Readonly<Record<string, unknown>>) =>
    EffectRecord.fromEntries(EffectArray.filter(EffectRecord.toEntries(values), ([key]) => key !== id));
  requireValue(
    stableJson(others(before?.consumers ?? {})) === stableJson(others(after.consumers)),
    'A transaction cannot change another consumer.',
  );
  if (generation) {
    // Receipt key order is install order, so retention compares ordered keys, not only sorted content.
    const retained =
      journal.pruned === undefined
        ? {generations: {...before?.generations, [generation.manifest.digest]: generation.manifest}, pruned: undefined}
        : retainGenerations(before?.generations, before?.manifest.digest, generation.manifest);
    requireValue(
      stableJson(after.consumers[id]) === stableJson(consumer) &&
        stableJson(after.manifest) === stableJson(generation.manifest) &&
        isOwnedRendering(path, target, generation, after.entrypoints) &&
        stableJson(after.generations) === stableJson(retained.generations) &&
        (journal.pruned === undefined ||
          (stableJson(EffectRecord.keys(after.generations)) === stableJson(EffectRecord.keys(retained.generations)) &&
            stableJson(journal.pruned) === stableJson(retained.pruned))),
      'Installed postimage differs from its captured generation, consumer or retained generations.',
    );
  } else {
    requireValue(
      !journal.pruned?.length &&
        before?.consumers[id] &&
        !(id in after.consumers) &&
        stableJson(before.manifest) === stableJson(after.manifest) &&
        stableJson(before.generations) === stableJson(after.generations) &&
        stableJson(after.entrypoints) ===
          stableJson(EffectRecord.keys(after.consumers).length ? before.entrypoints : {}),
      'Removal lacks prior ownership or changes retained resources.',
    );
  }
  for (const change of changes) {
    const relative = EffectArray.join(
      Effect2.pipe(path.relative(target.skillRoot, change.path), EffectString.split(path.sep)),
      '/',
    );
    if (relative in (before?.entrypoints ?? {}) || relative in after.entrypoints)
      requireValue(
        change.before === (before?.entrypoints[relative] ?? null) &&
          change.after === (after.entrypoints[relative] ?? null),
        'A discovery write lacks its exact owned preimage/postimage.',
      );
    for (const kind of ['home', 'runtime'] as const) {
      const file =
        kind === 'home' ? homeIndexPath(path, consumer.home) : runtimeIndexPath(path, consumer.installationRoot);
      if (change.path !== file) continue;
      requireValue(change.after !== null, 'Enrollment indexes are retained, not deleted.');
      const entries = (content: string | null) =>
        content === null
          ? {}
          : kind === 'home'
            ? parseHomeIndex(JSON.parse(content)).targets
            : parseRuntimeIndex(JSON.parse(content)).enrollments;
      const oldEntries = entries(change.before);
      const newEntries = entries(change.after);
      // The installation registry may drop entries of deleted homes; no transaction adds or rewrites one.
      const kept = others(newEntries);
      const foreign =
        kind === 'runtime'
          ? EffectArray.every(
              EffectRecord.toEntries(kept),
              ([key, entry]) => stableJson(oldEntries[key]) === stableJson(entry),
            )
          : stableJson(others(oldEntries)) === stableJson(kept);
      requireValue(
        foreign &&
          stableJson(newEntries[id]) ===
            stableJson({
              ...consumer,
              state: generation ? 'enrolled' : 'removed',
              enabled: journal.enabled,
              ...(journal.createdBy ? {createdBy: journal.createdBy} : {}),
            }),
        'A transaction cannot rewrite foreign enrollment or omit its own tombstone.',
      );
    }
  }
}

function parseJournal(value: unknown, path: Path.Path): Journal {
  requireValue(
    isRecord(value) &&
      value.schemaVersion === 1 &&
      isRecord(value.consumer) &&
      typeof value.consumer.home === 'string' &&
      path.isAbsolute(value.consumer.home) &&
      typeof value.consumer.installationRoot === 'string' &&
      path.isAbsolute(value.consumer.installationRoot) &&
      typeof value.previewDigest === 'string' &&
      /^[a-f0-9]{64}$/u.test(value.previewDigest) &&
      EffectArray.isArray(value.changes) &&
      value.changes.length <= DEV_SKILLS_MAX_HISTORICAL_SUPPORT_MEMBERS + 4 + 3,
    'Invalid development skills transaction.',
  );
  const consumer = {
    home: value.consumer.home,
    installationRoot: value.consumer.installationRoot,
    target: parseTarget(value.consumer.target),
  };
  const target = consumer.target;
  const generation = parseBundle(value.generation);
  const metadata = new Map([
    [homeIndexPath(path, consumer.home), 'home'],
    [runtimeIndexPath(path, consumer.installationRoot), 'runtime'],
    [receiptPath(path, target.skillRoot), 'receipt'],
  ]);
  const ownershipChange = EffectOption.getOrUndefined(
    EffectArray.findFirst(
      value.changes,
      __effectArrayValue =>
        !!(item => isRecord(item) && item.path === receiptPath(path, target.skillRoot))(__effectArrayValue),
    ),
  );
  requireValue(isRecord(ownershipChange), 'A transaction requires its physical ownership transition.');
  const entrypoints = new Set<string>();
  for (const content of [ownershipChange.before, ownershipChange.after]) {
    if (content === null) continue;
    requireValue(typeof content === 'string', 'Invalid ownership transition content.');
    const receipt = parseReceipt(JSON.parse(content));
    for (const relative of EffectRecord.keys(receipt.entrypoints))
      entrypoints.add(path.join(target.skillRoot, relative));
  }
  const projected = generation ? ownedRenderings(path, target, generation) : [];
  const changes: FileChange[] = [];
  for (const item of value.changes) {
    requireValue(
      isRecord(item) &&
        typeof item.path === 'string' &&
        (item.before === null || typeof item.before === 'string') &&
        (item.after === null || typeof item.after === 'string') &&
        (metadata.has(item.path) || entrypoints.has(item.path)),
      'Invalid transaction destination.',
    );
    if (metadata.has(item.path))
      for (const content of [item.before, item.after]) {
        if (content === null) continue;
        const decoded: unknown = JSON.parse(content);
        if (metadata.get(item.path) === 'home') {
          const index = parseHomeIndex(decoded);
          requireValue(
            index.home === consumer.home && index.installationRoot === consumer.installationRoot,
            'Transaction home differs.',
          );
        } else if (metadata.get(item.path) === 'runtime') {
          requireValue(
            parseRuntimeIndex(decoded).installationRoot === consumer.installationRoot,
            'Transaction runtime differs.',
          );
        } else {
          const receipt = parseReceipt(decoded);
          requireValue(
            receipt.skillRoot === target.skillRoot && receipt.layout === target.layout,
            'Transaction receipt differs.',
          );
        }
      }
    else if (item.after !== null) {
      const relative = EffectArray.join(
        Effect2.pipe(path.relative(target.skillRoot, item.path), EffectString.split(path.sep)),
        '/',
      );
      const after = item.after;
      requireValue(
        EffectArray.some(projected, rendered => rendered[relative] === after),
        'Transaction entrypoint differs from the immutable generation.',
      );
    }
    changes.push({path: item.path, before: item.before, after: item.after});
  }
  requireValue(
    new Set(EffectArray.map(changes, change => change.path)).size === changes.length,
    'Duplicate transaction destination.',
  );
  requireValue(value.enabled === undefined || typeof value.enabled === 'boolean', 'Invalid transaction enablement.');
  const pruned = value.pruned;
  requireValue(
    pruned === undefined ||
      (EffectArray.isArray(pruned) &&
        pruned.length <= 1024 &&
        EffectArray.every(pruned, digest) &&
        new Set(pruned).size === pruned.length),
    'Invalid pruned generations.',
  );
  const enabled = value.enabled === undefined ? generation !== null : value.enabled;
  requireValue(generation !== null || !enabled, 'Removed ownership cannot be enabled.');
  requireValue(
    value.createdBy === undefined ||
      (generation !== null && typeof value.createdBy === 'string' && /^[a-f0-9]{64}$/u.test(value.createdBy)),
    'Invalid setup ownership marker.',
  );
  const journal: Journal = {
    schemaVersion: 1,
    consumer,
    previewDigest: value.previewDigest,
    generation,
    changes,
    enabled,
    ...(value.createdBy ? {createdBy: value.createdBy} : {}),
    pruned: pruned === undefined ? undefined : EffectArray.map(pruned, String),
  };
  assertTransition(journal, path);
  return journal;
}
/** Compact journals may omit unchanged files, but never an unfulfilled transition. */
const assertJournalCoverage = Effect.fn('devSkills.assertJournalCoverage')(function* (journal: Journal) {
  const path = yield* Path.Path;
  const {consumer, changes, generation} = journal;
  const id = consumerId(consumer);
  const expected = {
    ...consumer,
    state: generation ? 'enrolled' : 'removed',
    enabled: journal.enabled,
    ...(journal.createdBy ? {createdBy: journal.createdBy} : {}),
  };
  for (const kind of ['home', 'runtime'] as const) {
    const file =
      kind === 'home' ? homeIndexPath(path, consumer.home) : runtimeIndexPath(path, consumer.installationRoot);
    if (EffectArray.some(changes, change => change.path === file)) continue;
    const content = yield* readOptional(file);
    const present =
      content === null
        ? undefined
        : yield* decode(content, value =>
            kind === 'home' ? parseHomeIndex(value).targets[id] : parseRuntimeIndex(value).enrollments[id],
          );
    if (stableJson(present) !== stableJson(expected))
      return yield* fail('invalid-state', `Transaction omits its required enrollment transition: ${file}`);
  }
  const transition = EffectOption.getOrUndefined(
    EffectArray.findFirst(changes, change => change.path === receiptPath(path, consumer.target.skillRoot)),
  )!;
  const before = transition.before === null ? undefined : yield* decode(transition.before, parseReceipt);
  const after = yield* decode(transition.after!, parseReceipt);
  if (before) yield* verifyHistoricalProjection(consumer.target, before);
  for (const relative of new Set([
    ...EffectRecord.keys(before?.entrypoints ?? {}),
    ...EffectRecord.keys(after.entrypoints),
  ])) {
    const file = path.join(consumer.target.skillRoot, relative);
    if (EffectArray.some(changes, change => change.path === file)) continue;
    const actual = yield* readOptional(file);
    const desired = after.entrypoints[relative] ?? null;
    // Final removal deliberately preserves edited files; unchanged owned bytes must be removed.
    if (actual !== desired && !(desired === null && actual !== before?.entrypoints[relative]))
      return yield* fail('invalid-state', `Transaction omits its required discovery transition: ${file}`);
  }
});
const stageGeneration = Effect.fn('devSkills.stageGeneration')(function* (journal: Journal) {
  if (!journal.generation) return;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const {manifest, files} = journal.generation;
  const root = generationRoot(path, journal.consumer.target.skillRoot, manifest.digest);
  if (yield* statOptional(root)) {
    yield* verifyGeneration(root, manifest);
    return;
  }
  const staging = `${root}.staging-${journal.previewDigest}`;
  yield* verifyGeneration(staging, manifest, true);
  for (const [relative, content] of EffectRecord.toEntries(files)) {
    const file = path.join(staging, relative);
    if (yield* statOptional(file)) continue; // Existing staged bytes were verified above.
    yield* assertSafePath(file);
    yield* fs.makeDirectory(path.dirname(file), {recursive: true});
    yield* fs.writeFile(file, Buffer.from(content, 'base64'), {flag: 'wx', mode: 0o600});
  }
  yield* verifyGeneration(staging, manifest);
  yield* assertSafePath(root);
  if (yield* statOptional(root)) return yield* fail('generation-conflict', 'Generation appeared while staging.');
  yield* fs.rename(staging, root);
  yield* verifyGeneration(root, manifest);
});
/**
 * Best effort: deletes a no-longer-owned generation's files only when their bytes still match its manifest, then
 * removes directories with a non-recursive rmdir, which fails and keeps any directory that is not empty. Edited,
 * unknown, linked or unreadable entries stay, and no failure here can block the committed transaction.
 */
const removePrunedGeneration = Effect.fn('devSkills.removePrunedGeneration')(function* (
  root: string,
  manifest: DevSkillsManifest,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const kept = <A, E, R>(effect: Effect.Effect<A, E, R>) => effect.pipe(Effect.orElseSucceed(() => undefined));
  const isDirectory = (file: string) => Effect.map(kept(fs.lstat(file)), info => info?.type === 'Directory');
  if ((yield* kept(assertSafePath(root).pipe(Effect.as(true)))) !== true || !(yield* isDirectory(root))) return;
  const directories = new Map<string, boolean>([[root, true]]);
  const ownedDirectory = Effect.fn('devSkills.prunedDirectory')(function* (
    directory: string,
  ): Effect.fn.Return<boolean> {
    const known = directories.get(directory);
    if (known !== undefined) return known;
    const result = (yield* ownedDirectory(path.dirname(directory))) && (yield* isDirectory(directory));
    directories.set(directory, result);
    return result;
  });
  for (const [relative, expected] of EffectRecord.toEntries(manifest.hashes)) {
    const file = path.join(root, relative);
    if (!(yield* ownedDirectory(path.dirname(file))) || (yield* kept(fs.lstat(file)))?.type !== 'File') continue;
    const bytes = yield* kept(fs.readFile(file));
    if (bytes !== undefined && hash(bytes) === expected) yield* kept(fs.remove(file));
  }
  const native = runtimeNativeDescriptorOperations();
  for (const [directory, owned] of [...directories].sort(([a], [b]) => b.length - a.length))
    if (owned) yield* kept(Effect.try({try: () => native.rmdirSync(directory), catch: () => undefined}));
});
const removePrunedGenerations = Effect.fn('devSkills.removePrunedGenerations')(function* (journal: Journal) {
  if (!journal.pruned?.length) return;
  const path = yield* Path.Path;
  const target = journal.consumer.target;
  const transition = EffectOption.getOrUndefined(
    EffectArray.findFirst(journal.changes, change => change.path === receiptPath(path, target.skillRoot)),
  )!;
  // Pruned identities come from the journal's own captured preimage, never from current disk state.
  const before = yield* decode(transition.before!, parseReceipt);
  for (const generation of journal.pruned)
    yield* removePrunedGeneration(generationRoot(path, target.skillRoot, generation), before.generations[generation]);
});
const executeJournal = Effect.fn('devSkills.executeJournal')(function* (journal: Journal, content: string) {
  const path = yield* Path.Path;
  // Validate the entire recovery image before progressing any one file.
  yield* assertJournalCoverage(journal);
  for (const change of journal.changes) {
    const actual = yield* readOptional(change.path);
    if (actual !== change.before && actual !== change.after)
      return yield* fail(
        'recovery-conflict',
        `Interrupted transaction found third-party content; preserved ${change.path}`,
      );
  }
  yield* stageGeneration(journal);
  for (const change of journal.changes) yield* compareWrite(change.path, change.before, change.after);
  for (const change of journal.changes)
    if ((yield* readOptional(change.path)) !== change.after)
      return yield* fail('readback-conflict', `Transaction readback differs: ${change.path}`);
  yield* assertJournalCoverage(journal);
  yield* removePrunedGenerations(journal);
  yield* compareWrite(journalPath(path, journal.consumer.target.skillRoot), content, null);
  // Keep empty native directories: FileSystem.remove may recursively erase a racing
  // unowned file. Only the exact owned entrypoint is removed.
});
export const recoverTransaction = Effect.fn('devSkills.recoverTransaction')(function* (consumer: DevSkillsConsumer) {
  const path = yield* Path.Path;
  const content = yield* readOptional(journalPath(path, consumer.target.skillRoot));
  if (content === null) return false;
  const journal = yield* decode(content, value => parseJournal(value, path));
  if (
    journal.consumer.home !== consumer.home ||
    journal.consumer.installationRoot !== consumer.installationRoot ||
    journal.consumer.target.skillRoot !== consumer.target.skillRoot
  )
    return yield* fail(
      'recovery-needed',
      'Resume the interrupted development skills command from its original Threadnote home and runtime enrollment.',
    );
  yield* executeJournal(journal, content);
  return true;
});
export const commitMutation = Effect.fn('devSkills.commitMutation')(function* (mutation: PlannedMutation) {
  if (!mutation.changes.length) return false;
  const path = yield* Path.Path;
  const journal: Journal = {
    schemaVersion: 1,
    consumer: mutation.consumer,
    previewDigest: mutation.plan.previewDigest,
    generation: mutation.generation,
    changes: mutation.changes,
    enabled: mutation.enabled ?? mutation.generation !== null,
    ...(mutation.createdBy ? {createdBy: mutation.createdBy} : {}),
    pruned: mutation.pruned,
  };
  const content = json(journal);
  if (Buffer.byteLength(content) > 8_000_000)
    return yield* fail('state-capacity', 'Development skills transaction exceeds its bounded capacity.');
  yield* decode(content, value => parseJournal(value, path));
  if (consumerId(journal.consumer) !== mutation.plan.consumerId)
    return yield* fail('invalid-state', 'Transaction consumer differs from its plan.');
  yield* assertJournalCoverage(journal);
  yield* compareWrite(journalPath(path, journal.consumer.target.skillRoot), null, content);
  yield* executeJournal(journal, content);
  return true;
});

/** Read-only original-owner routing; validation is identical to actual recovery. */
export const readTransactionConsumer = Effect.fn('devSkills.transactionConsumer')(function* (root: string) {
  const path = yield* Path.Path;
  const content = yield* readOptional(journalPath(path, root));
  return content === null ? undefined : (yield* decode(content, value => parseJournal(value, path))).consumer;
});
