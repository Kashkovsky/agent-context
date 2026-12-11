/**
 * Builds the Linux release archive of the committed HEAD for the local team memory replica.
 *
 * It runs the release build of CI (`bun run build:release`, then `bun run archive:release`) in the same pinned
 * manylinux2014 container and with the same bootstrap as `scripts/assemble-native-inference.ts --gnu-container`. That
 * command refuses a non-Linux host, so this script starts the container itself. The source is a clean clone of HEAD
 * in the work directory, never the checkout, so uncommitted edits do not reach the archive.
 *
 *   bun deploy/team-memory/local/build-release.ts
 *
 * The archive and its `.sha256` go to `$THREADNOTE_REPLICA_WORK/release` (default
 * `$TMPDIR/threadnote-team-memory-replica/release`). The Docker build then takes that directory as the
 * `local-release` build context instead of the GitHub release download.
 */
import {copyFileSync, existsSync, mkdirSync, realpathSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {GNU_PINS, gnuBuildContainerBootstrap} from '../../../scripts/assemble-native-inference.ts';

const root = resolve(import.meta.dir, '../../..');
const work = resolve(process.env.THREADNOTE_REPLICA_WORK ?? join(tmpdir(), 'threadnote-team-memory-replica'));
const release = join(work, 'release');

const run = (command: string, args: readonly string[], cwd = root) => {
  const result = Bun.spawnSync([command, ...args], {cwd, stdout: 'pipe', stderr: 'inherit'});
  if (result.exitCode !== 0) throw new Error(`${command} ${args.join(' ')} failed with ${result.exitCode}`);
  return result.stdout.toString().trim();
};

const head = run('git', ['rev-parse', 'HEAD']);
const architecture = run('docker', ['info', '--format', '{{.Architecture}}']);
const arch = architecture === 'aarch64' || architecture === 'arm64' ? 'arm64' : 'x64';
const pins = GNU_PINS[arch];

mkdirSync(work, {recursive: true});
// The container mounts the clone at the same path, and Git compares safe.directory literally: use the real path.
// One clone per commit: the container returns the checkout to the host user on exit, which fails on a Docker
// Desktop bind mount for files that a later fetch adds, so a clone is never reused for another commit.
const source = join(realpathSync(work), `source-${head.slice(0, 12)}`);
if (!existsSync(join(source, '.git'))) {
  run('git', ['clone', '--quiet', '--no-checkout', '--no-hardlinks', root, source], work);
  run('git', ['checkout', '--quiet', '--detach', head], source);
}

const driver = join(source, '.context', 'native-inference-container', 'run-gnu.mjs');
mkdirSync(join(source, '.context', 'native-inference-container'), {recursive: true});
const command = [
  'bash',
  '-ec',
  `bun run build:release && THREADNOTE_RELEASE_TARGET=linux-${arch} bun run archive:release`,
];
writeFileSync(
  driver,
  `const child=Bun.spawn(${JSON.stringify(command)},{cwd:${JSON.stringify(source)},stdin:'inherit',stdout:'inherit',stderr:'inherit'});process.exitCode=await child.exited;`,
);
const owner = `${process.getuid?.() ?? 0}:${process.getgid?.() ?? 0}`;
const started = Date.now();
const build = Bun.spawnSync(
  [
    'docker',
    'run',
    '--rm',
    '--init',
    '--volume',
    `${source}:${source}`,
    '--workdir',
    source,
    '--env',
    `THREADNOTE_BUILD_TARGET=${arch === 'x64' ? 'bun-linux-x64-baseline' : 'bun-linux-arm64'}`,
    '--env',
    `THREADNOTE_NATIVE_BUILD_IMAGE=${pins.image}`,
    '--env',
    'THREADNOTE_NATIVE_SYSROOT_IDENTITY=manylinux2014-glibc2.17',
    pins.image,
    'bash',
    '-ec',
    gnuBuildContainerBootstrap(pins, source, driver, owner),
  ],
  {stdout: 'inherit', stderr: 'inherit'},
);
if (build.exitCode !== 0) throw new Error(`The release build container failed with ${build.exitCode}.`);

mkdirSync(release, {recursive: true});
const artifact = `threadnote-linux-${arch}.tar.gz`;
copyFileSync(join(source, 'artifacts', artifact), join(release, artifact));
copyFileSync(join(source, 'artifacts', `${artifact}.sha256`), join(release, `${artifact}.sha256`));
console.log(
  `Built ${artifact} of ${head} in ${Math.round((Date.now() - started) / 1000)} s: ${join(release, artifact)}`,
);
