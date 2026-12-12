import {Array as EffectArray, Duration, Effect, FileSystem, Option, Path, Schema, String as EffectString} from 'effect';
import {fromPromiseInterruptible} from '@threadnote/platform/errors';
import {syncDirectoryBestEffort, syncWritableFile} from '@threadnote/platform/file/durability';

export class TeamMemoryObjectStoreError extends Schema.TaggedError<
  TeamMemoryObjectStoreError,
  {readonly brand: unique symbol}
>()('TeamMemoryObjectStoreError', {operation: Schema.String, key: Schema.String, message: Schema.String}) {}

/**
 * The object store of the change feed and the snapshots: put, get, list and delete of whole objects by key. Keys
 * use `/` as a separator and never start with one. See decision D-OBJECT-STORE.
 */
export interface TeamMemoryObjectStore {
  readonly put: (key: string, bytes: Uint8Array) => Effect.Effect<void, TeamMemoryObjectStoreError>;
  /** The object, or `undefined` when the store has no such key. */
  readonly get: (key: string) => Effect.Effect<Uint8Array | undefined, TeamMemoryObjectStoreError>;
  /** Every key that starts with `prefix`, sorted. */
  readonly list: (prefix: string) => Effect.Effect<readonly string[], TeamMemoryObjectStoreError>;
  /** Deletes a key; a missing key is no error. */
  readonly delete: (key: string) => Effect.Effect<void, TeamMemoryObjectStoreError>;
}

/** The S3 settings of the writer role; credentials come from the environment that Bun reads. */
export interface TeamMemoryS3Config {
  readonly bucket: string;
  /** A key prefix inside the bucket, for example the deployment name; an empty prefix is no prefix. */
  readonly prefix?: string;
  readonly region?: string;
  readonly endpoint?: string;
}

const KEY = /^(?!\/)(?!.*\/\/)(?!.*(?:^|\/)\.\.?(?:\/|$))[\w./-]+$/u;

const checkKey = (operation: string, key: string) =>
  KEY.test(key)
    ? Effect.void
    : Effect.fail(TeamMemoryObjectStoreError.make({key, message: 'The key is not a safe object key.', operation}));

const failure = (operation: string, key: string) => (cause: unknown) =>
  TeamMemoryObjectStoreError.make({
    key,
    message: cause instanceof Error ? cause.message : String(cause),
    operation,
  });

/** One S3 call fails after this time, so a hung connection never stops the change feed or a snapshot for good. */
const S3_CALL_TIMEOUT = Duration.seconds(60);

/**
 * The S3 object store with the Bun built-in client. Bun's `S3Client` takes credentials only from static options or
 * from the environment (`S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY`, `S3_SESSION_TOKEN`, or the `AWS_` names); it
 * does not read AWS profile files, instance metadata or web identity tokens. No secret is in the config file.
 */
export function makeS3ObjectStore(config: TeamMemoryS3Config): TeamMemoryObjectStore {
  const client = new Bun.S3Client({
    bucket: config.bucket,
    ...(config.region === undefined ? {} : {region: config.region}),
    ...(config.endpoint === undefined ? {} : {endpoint: config.endpoint}),
  });
  const prefix = EffectString.replace(/\/+$/u, '')(config.prefix ?? '');
  const base = prefix === '' ? '' : `${prefix}/`;
  const full = (key: string) => `${base}${key}`;
  const call = <A>(operation: string, key: string, run: () => Promise<A>) =>
    fromPromiseInterruptible(run, failure(operation, key)).pipe(
      Effect.timeoutOrElse({
        duration: S3_CALL_TIMEOUT,
        orElse: () => Effect.fail(failure(operation, key)(new Error('The S3 call timed out.'))),
      }),
    );
  return {
    put: (key, bytes) =>
      Effect.andThen(
        checkKey('put', key),
        call('put', key, () => client.write(full(key), bytes)),
      ),
    get: key =>
      Effect.andThen(
        checkKey('get', key),
        call('get', key, async () => {
          const file = client.file(full(key));
          if (!(await file.exists())) return undefined;
          return new Uint8Array(await file.arrayBuffer());
        }),
      ),
    list: listPrefix =>
      call('list', listPrefix, async () => {
        const keys: string[] = [];
        let continuationToken: string | undefined;
        do {
          const page = await client.list({
            prefix: full(listPrefix),
            ...(continuationToken === undefined ? {} : {continuationToken}),
          });
          for (const entry of page.contents ?? [])
            if (EffectString.startsWith(base)(entry.key)) keys.push(EffectString.slice(base.length)(entry.key));
          continuationToken = page.isTruncated === true ? page.nextContinuationToken : undefined;
        } while (continuationToken !== undefined);
        return keys.sort();
      }),
    delete: key =>
      Effect.andThen(
        checkKey('delete', key),
        call('delete', key, () => client.delete(full(key))),
      ),
  };
}

/** `bytes` random bytes as lowercase hex digits. */
export const randomHex = (bytes: number) =>
  EffectArray.join(
    EffectArray.map([...globalThis.crypto.getRandomValues(new Uint8Array(bytes))], byte =>
      EffectString.padStart(2, '0')(byte.toString(16)),
    ),
    '',
  );

/** The temporary file of a local put: the key, then a unique suffix, so concurrent puts never share one. */
const LOCAL_TEMPORARY = /\.tmp-[0-9a-f]{16}$/u;

/**
 * An object store in a local directory, for tests and local runs. A put writes a temporary file with a unique name,
 * fsyncs it and renames it over the key, so a reader sees a whole object or none.
 */
export const makeLocalDirectoryObjectStore = Effect.fnUntraced(function* (root: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  yield* fs.makeDirectory(root, {recursive: true});
  const fileOf = (key: string) => path.join(root, ...EffectString.split('/')(key));
  const mapped =
    (operation: string, key: string) =>
    <A, E>(effect: Effect.Effect<A, E>) =>
      Effect.mapError(effect, failure(operation, key));
  const store: TeamMemoryObjectStore = {
    put: (key, bytes) =>
      Effect.gen(function* () {
        yield* checkKey('put', key);
        const file = fileOf(key);
        yield* fs.makeDirectory(path.dirname(file), {recursive: true}).pipe(mapped('put', key));
        const temporary = `${file}.tmp-${randomHex(8)}`;
        yield* fs.writeFile(temporary, bytes).pipe(mapped('put', key));
        yield* syncWritableFile(fs, temporary).pipe(mapped('put', key));
        yield* fs.rename(temporary, file).pipe(
          mapped('put', key),
          Effect.onError(() => Effect.ignore(fs.remove(temporary, {force: true}))),
        );
        yield* syncDirectoryBestEffort(fs, path.dirname(file));
      }),
    get: key =>
      Effect.gen(function* () {
        yield* checkKey('get', key);
        // Only a missing file is a missing key; any other read failure is an error.
        return yield* fs.readFile(fileOf(key)).pipe(
          Effect.catchIf(
            error => error.reason._tag === 'NotFound',
            () => Effect.void,
          ),
          Effect.map(bytes => bytes ?? undefined),
          mapped('get', key),
        );
      }),
    list: prefix =>
      Effect.gen(function* () {
        const entries = yield* fs
          .readDirectory(root, {recursive: true})
          .pipe(Effect.orElseSucceed(() => [] as string[]));
        const keys = EffectArray.map(entries, entry => EffectArray.join(EffectString.split(path.sep)(entry), '/'));
        const files: string[] = [];
        for (const key of keys) {
          if (!EffectString.startsWith(prefix)(key) || LOCAL_TEMPORARY.test(key)) continue;
          const info = yield* fs.stat(fileOf(key)).pipe(Effect.option);
          if (Option.isSome(info) && info.value.type === 'File') files.push(key);
        }
        return files.sort();
      }),
    delete: key =>
      Effect.andThen(checkKey('delete', key), fs.remove(fileOf(key), {force: true}).pipe(mapped('delete', key))),
  };
  return store;
});
