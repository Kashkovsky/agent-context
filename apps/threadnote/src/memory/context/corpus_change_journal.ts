import {Array as EffectArray} from 'effect';
import {Effect, FileSystem, Schema} from 'effect';
import {withMemoryUriLocks} from '@threadnote/memory/lock';
import {memoryIdentityLockKey} from '@threadnote/memory/identity-alias';
import {recordMemoryRelocation, readMemoryWithRelocations} from '@threadnote/memory/relocation';
import {parseMemoryDocument} from '@threadnote/memory/document';
import {sha256HexSync} from '@threadnote/platform/sha256';
import {ResourceStore, type ResourceStoreMutation} from '@threadnote/store/resource-store';
import {uriSegment} from '@threadnote/store/resource-segment';
import type {RuntimeConfig} from '@threadnote/workspace/config';
import {resourceStoreLocation} from '../migrations.js';

const MAX_RECEIPT_BYTES = 2 * 1024 * 1024;
const encoder = new TextEncoder();
const Digest = Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/u));
const Subject = Schema.Struct({uri: Schema.String, hash: Digest, memoryId: Schema.optionalKey(Schema.String)});
const Write = Schema.Struct({
  uri: Schema.String,
  before: Schema.NullOr(Digest),
  content: Schema.String,
});
const ChangePlanSchema = Schema.Struct({
  version: Schema.Literal(1),
  id: Digest,
  inputs: Schema.Array(Subject).check(Schema.isMaxLength(16)),
  writes: Schema.Array(Write).check(Schema.isMaxLength(16)),
  removes: Schema.Array(Subject).check(Schema.isMaxLength(16)),
  provenanceHash: Schema.optionalKey(Digest),
  relocation: Schema.optionalKey(Schema.Struct({fromUri: Schema.String, toUri: Schema.String})),
});
export type CorpusChangePlan = typeof ChangePlanSchema.Type;

export class CorpusChangeError extends Schema.TaggedError<CorpusChangeError, {readonly brand: unique symbol}>()(
  'CorpusChangeError',
  {message: Schema.String, staleBeforeWrite: Schema.Boolean},
) {}
export const corpusChangeError = (message: string, staleBeforeWrite = false) =>
  CorpusChangeError.make({message, staleBeforeWrite});

export function corpusPrivateUri(config: RuntimeConfig, name: string): string {
  return `threadnote://user/${uriSegment(config.user)}/private/corpus-maintenance/${name}.json`;
}

export const readCorpusResource = Effect.fn('corpusChange.readResource')(function* (
  config: RuntimeConfig,
  uri: string,
  maximumBytes = MAX_RECEIPT_BYTES,
) {
  const store = yield* ResourceStore;
  const result = yield* store
    .readBounded(resourceStoreLocation(config), uri, maximumBytes)
    .pipe(Effect.catchTag('ResourceNotFound', () => Effect.void));
  if (result?.truncated) return yield* corpusChangeError('Corpus resource exceeds its read bound.');
  return result?.content;
});

export const persistCorpusResource = Effect.fn('corpusChange.persistPrivate')(function* (
  config: RuntimeConfig,
  name: string,
  content: string,
) {
  if (encoder.encode(content).byteLength > MAX_RECEIPT_BYTES)
    return yield* corpusChangeError('Corpus receipt exceeds its size bound.');
  const uri = corpusPrivateUri(config, name);
  const store = yield* ResourceStore;
  const existing = yield* readCorpusResource(config, uri);
  if (existing === undefined) {
    yield* store.write(resourceStoreLocation(config), uri, content, {mode: 'create'});
  }
  if ((yield* readCorpusResource(config, uri)) !== content)
    return yield* corpusChangeError('The private receipt is missing or changed.');
});

export const readCorpusChangePlan = Effect.fn('corpusChange.readPlan')(function* (
  config: RuntimeConfig,
  operationId: string,
) {
  const content = yield* readCorpusResource(config, corpusPrivateUri(config, `operation-${operationId}`));
  if (content === undefined) return;
  const plan = yield* Schema.decodeEffect(Schema.fromJsonString(ChangePlanSchema), {onExcessProperty: 'error'})(
    content,
  ).pipe(Effect.mapError(() => corpusChangeError('The corpus operation receipt is malformed.')));
  if (plan.id !== operationId) return yield* corpusChangeError('The corpus operation receipt changed identity.');
  return plan;
});

const verifyPrivateProvenance = Effect.fn('corpusChange.verifyPrivateProvenance')(function* (
  config: RuntimeConfig,
  plan: CorpusChangePlan,
) {
  if (!plan.provenanceHash) return;
  const bytes = yield* readCorpusResource(config, corpusPrivateUri(config, `provenance-${plan.provenanceHash}`));
  if (bytes === undefined || sha256HexSync(bytes) !== plan.provenanceHash)
    return yield* corpusChangeError('The private provenance receipt is missing or changed.');
  const record = parseMemoryDocument(plan.writes[0]?.uri ?? '', plan.writes[0]?.content ?? '');
  if (record?.metadata.corpusProvenance?.receiptHash !== plan.provenanceHash)
    return yield* corpusChangeError('The canonical record does not bind the verified receipt.');
});

export const verifyCorpusRecordProvenance = Effect.fn('corpusChange.verifyRecordProvenance')(function* (
  config: RuntimeConfig,
  record: NonNullable<ReturnType<typeof parseMemoryDocument>>,
) {
  if (!record.metadata.corpusProvenance) return;
  const digest = record.metadata.corpusProvenance.receiptHash;
  const bytes = yield* readCorpusResource(config, corpusPrivateUri(config, `provenance-${digest}`));
  if (bytes === undefined || sha256HexSync(bytes) !== digest)
    return yield* corpusChangeError('A selected memory has missing or changed corpus provenance.');
});

export function replayCorpusChange<E, R>(
  config: RuntimeConfig,
  plan: CorpusChangePlan,
  validate: (subjects: readonly {readonly uri: string; readonly raw: string}[]) => Effect.Effect<void, E, R>,
) {
  return Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const store = yield* ResourceStore;
    const location = resourceStoreLocation(config);
    const lockKeys = new Set([
      ...EffectArray.map(plan.inputs, item => item.uri),
      ...EffectArray.map(plan.writes, item => item.uri),
    ]);
    for (const entry of plan.inputs) {
      const identity = memoryIdentityLockKey(entry.memoryId);
      if (identity) lockKeys.add(identity);
    }
    yield* withMemoryUriLocks(
      fs,
      config.agentContextHome,
      [...lockKeys],
      Effect.gen(function* () {
        const expectedWrites = new Map(EffectArray.map(plan.writes, write => [write.uri, write]));
        const removing = new Set(EffectArray.map(plan.removes, entry => entry.uri));
        const read = (uri: string) => readCorpusResource(config, uri);
        const validateCurrent = Effect.gen(function* () {
          yield* verifyPrivateProvenance(config, plan);
          const subjects = [];
          for (const input of plan.inputs) {
            const current = yield* read(input.uri);
            if (current === undefined && removing.has(input.uri)) continue;
            if (current === undefined) return yield* corpusChangeError('A selected memory is missing.');
            if (sha256HexSync(current) !== input.hash && current !== expectedWrites.get(input.uri)?.content)
              return yield* corpusChangeError('A selected memory has changed since review.');
            subjects.push({uri: input.uri, raw: current});
          }
          yield* validate(subjects);
        });

        // An interrupted copy is safe to resume only when it has the exact planned bytes.
        const pendingWrites: ResourceStoreMutation[] = [];
        for (const write of plan.writes) {
          const current = yield* read(write.uri);
          if (current === write.content) continue;
          if ((current === undefined ? null : sha256HexSync(current)) !== write.before)
            return yield* corpusChangeError('The destination contains different content.');
          pendingWrites.push({
            type: 'write',
            uri: write.uri,
            content: write.content,
            options: write.before === null ? {mode: 'create'} : {mode: 'replace', expectedFingerprint: write.before},
          });
        }
        // A missing source is evidence of replay only when every destination already exists.
        if (pendingWrites.length > 0) {
          for (const entry of plan.removes) {
            if ((yield* read(entry.uri)) === undefined)
              return yield* corpusChangeError('A selected source is missing before its destination was verified.');
          }
        }
        yield* store.mutateChecked(location, pendingWrites, validateCurrent);
        const verifyOutputs = Effect.gen(function* () {
          for (const write of plan.writes) {
            if ((yield* read(write.uri)) !== write.content)
              return yield* corpusChangeError('The exact canonical destination could not be verified.');
          }
        });
        yield* verifyOutputs;

        const pendingRemoves: ResourceStoreMutation[] = [];
        for (const source of plan.removes) {
          if ((yield* read(source.uri)) === undefined) continue;
          pendingRemoves.push({type: 'remove', uri: source.uri, options: {expectedFingerprint: source.hash}});
        }
        yield* store.mutateChecked(
          location,
          pendingRemoves,
          Effect.gen(function* () {
            yield* validateCurrent;
            yield* verifyOutputs;
            if (!plan.relocation) return;
            const {fromUri, toUri} = plan.relocation;
            const before = yield* read(fromUri);
            const after = yield* read(toUri);
            if (before === undefined) return;
            if (
              after === undefined ||
              !(yield* recordMemoryRelocation(config, {
                fromUri,
                fromContent: before,
                toUri,
                toContent: after,
              }))
            )
              return yield* corpusChangeError('The move could not preserve its stable identity and old URI.');
          }),
        );
        yield* verifyOutputs;
        for (const entry of plan.removes) {
          if ((yield* read(entry.uri)) !== undefined)
            return yield* corpusChangeError('The selected source remains during final verification.');
        }
        if (plan.relocation) {
          const moved = yield* readMemoryWithRelocations(config, plan.relocation.fromUri);
          if (moved.canonicalUri !== plan.relocation.toUri)
            return yield* corpusChangeError('The old memory URI did not resolve to its verified destination.');
        }
      }),
    );
  });
}
