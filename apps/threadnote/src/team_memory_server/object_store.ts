import {Array as EffectArray, Effect, FileSystem, Option, Path, Schema, String as EffectString} from 'effect';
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
  /** A key prefix inside the bucket, for example the deployment name. */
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

/**
 * The S3 object store with the Bun built-in client. Bun reads the credentials from `S3_ACCESS_KEY_ID` and
 * `S3_SECRET_ACCESS_KEY` or the `AWS_` names, so no secret is in the config file.
 */
export function makeS3ObjectStore(config: TeamMemoryS3Config): TeamMemoryObjectStore {
  const client = new Bun.S3Client({
    bucket: config.bucket,
    ...(config.region === undefined ? {} : {region: config.region}),
    ...(config.endpoint === undefined ? {} : {endpoint: config.endpoint}),
  });
  const base = config.prefix === undefined ? '' : `${EffectString.replace(/\/+$/u, '')(config.prefix)}/`;
  const full = (key: string) => `${base}${key}`;
  return {
    put: (key, bytes) =>
      Effect.andThen(
        checkKey('put', key),
        Effect.tryPromise({catch: failure('put', key), try: () => client.write(full(key), bytes)}),
      ),
    get: key =>
      Effect.andThen(
        checkKey('get', key),
        Effect.tryPromise({
          catch: failure('get', key),
          try: async () => {
            const file = client.file(full(key));
            if (!(await file.exists())) return undefined;
            return new Uint8Array(await file.arrayBuffer());
          },
        }),
      ),
    list: prefix =>
      Effect.tryPromise({
        catch: failure('list', prefix),
        try: async () => {
          const keys: string[] = [];
          let continuationToken: string | undefined;
          do {
            const page = await client.list({
              prefix: full(prefix),
              ...(continuationToken === undefined ? {} : {continuationToken}),
            });
            for (const entry of page.contents ?? [])
              if (EffectString.startsWith(base)(entry.key)) keys.push(EffectString.slice(base.length)(entry.key));
            continuationToken = page.isTruncated === true ? page.nextContinuationToken : undefined;
          } while (continuationToken !== undefined);
          return keys.sort();
        },
      }),
    delete: key =>
      Effect.andThen(
        checkKey('delete', key),
        Effect.tryPromise({catch: failure('delete', key), try: () => client.delete(full(key))}),
      ),
  };
}

/**
 * An object store in a local directory, for tests and local runs. A put writes a temporary file, fsyncs it and
 * renames it over the key, so a reader sees a whole object or none.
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
        const temporary = `${file}.tmp-put`;
        yield* fs.writeFile(temporary, bytes).pipe(mapped('put', key));
        yield* syncWritableFile(fs, temporary).pipe(mapped('put', key));
        yield* fs.rename(temporary, file).pipe(mapped('put', key));
        yield* syncDirectoryBestEffort(fs, path.dirname(file));
      }),
    get: key =>
      Effect.gen(function* () {
        yield* checkKey('get', key);
        const read = yield* fs.readFile(fileOf(key)).pipe(Effect.option);
        return Option.getOrUndefined(read);
      }),
    list: prefix =>
      Effect.gen(function* () {
        const entries = yield* fs
          .readDirectory(root, {recursive: true})
          .pipe(Effect.orElseSucceed(() => [] as string[]));
        const keys = EffectArray.map(entries, entry => EffectArray.join(EffectString.split(path.sep)(entry), '/'));
        const files: string[] = [];
        for (const key of keys) {
          if (!EffectString.startsWith(prefix)(key) || EffectString.endsWith('.tmp-put')(key)) continue;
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
