import {describe, expect} from 'vitest';
import {it as effectIt} from '@effect/vitest';
import {Effect, FileSystem, Layer, Path} from 'effect';
import {BunFileSystem, BunPath} from '@effect/platform-bun';
import {ensurePrivateHome} from '../../src/home_privacy.js';
import {TestSystemInfoLayer} from '../helpers/system-layer.js';
import {provideTestLayer} from '../helpers/effect-layer.js';

const layer = Layer.mergeAll(BunFileSystem.layer, BunPath.layer, TestSystemInfoLayer);

describe.skipIf(process.platform === 'win32')('private data home', () => {
  effectIt.effect('restricts an owned home left at the umask default and creates missing roots privately', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const home = path.join(yield* fs.makeTempDirectoryScoped({prefix: 'home-privacy-'}), 'home');
      yield* fs.makeDirectory(home, {mode: 0o700});
      yield* fs.chmod(home, 0o755);
      const config = {agentContextHome: home, account: 'local', user: 'test'};
      const mode = (target: string) => fs.stat(target).pipe(Effect.map(info => info.mode & 0o777));

      expect(yield* ensurePrivateHome(config, {dryRun: true})).toEqual([home]);
      expect(yield* mode(home)).toBe(0o755);

      expect(yield* ensurePrivateHome(config, {dryRun: false})).toEqual([home]);
      expect(yield* mode(home)).toBe(0o700);
      expect(yield* mode(path.join(home, 'data'))).toBe(0o700);
      expect(yield* ensurePrivateHome(config, {dryRun: false})).toEqual([]);
    }).pipe(provideTestLayer(layer)),
  );
});
