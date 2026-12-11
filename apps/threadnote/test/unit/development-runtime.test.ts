import {Array as EffectArray} from 'effect';
import {Database} from 'bun:sqlite';
import {it as effectIt} from '@effect/vitest';
import {TestError} from '@threadnote/testing/test-error';
import {provideTestLayer} from '../helpers/effect-layer.js';
import {writeCodexActivationFixture} from '../fixtures/codex-activation.js';
import fc from 'fast-check';
import {Effect, FileSystem, Option, Path, Schema} from 'effect';
import {TestClock} from 'effect/testing';
import {describe, expect, it} from 'vitest';
const activeReleasePointerSchema = Schema.StructWithRest(Schema.Struct({version: Schema.String}), [
  Schema.Record(Schema.String, Schema.Unknown),
]);

import {
  DEVELOPMENT_INSTALL_RECEIPT_VERSION,
  collectDevelopmentPayloadManifest,
  developmentBuildVersion,
  developmentPayloadManifestSha256,
  developmentVersionSourceCommit,
  isDevelopmentBuildVersion,
  parseDevelopmentInstallReceipt,
  prepareCanonicalDevelopmentInstallRoots,
  readDevelopmentReleaseEvidence,
  readManagedDevelopmentRuntimeEvidence,
  stageAndValidateDevelopmentRelease,
  verifyManagedDevelopmentRuntimeForSource,
  type DevelopmentInstallReceiptV1,
} from '../../../../scripts/development-runtime.js';
import {
  activateLocalStandaloneRelease,
  developmentDoctorHasOnlyConcurrentRecallProjectionFailures,
  developmentDoctorHasOnlySupersededRecallWorkerBlock,
  LegacyRecallWorkerBlockError,
  developmentRepairFailureMessage,
  developmentVerificationError,
  runDevelopmentDoctorVerification,
  developmentRuntimeOwnershipConflict,
  developmentRuntimeTakeoverAuthorizationMatches,
  parseLocalStandaloneInstallArguments,
  prepareDevelopmentRuntimeOwnershipAuthorization,
  refreshDevelopmentWorkflowTargets,
} from '../../../../scripts/install-local-standalone.js';
import {ScriptError} from '../../../../scripts/effect/errors.js';
import {commandLauncherPath, renderCommandShim} from '@threadnote/threadnote/command-shim';
import {CommandExecutor, runCommandEffect} from '@threadnote/platform/command';
import {sha256FileHex} from '@threadnote/platform/digest';
import {ApplicationLayer} from '@threadnote/threadnote/effect/runtime';
import {SystemInfo} from '@threadnote/platform/system';
import {codeGraphRepositoryRoot} from '@threadnote/graph/layout';
import {SCHEMA_METADATA_TABLE_SQL} from '@threadnote/graph/store/schema/metadata';
import {CODE_GRAPH_PERSISTENT_SCHEMA_CURRENT_REVISION} from '@threadnote/graph/store/schema/revision';
import {CODE_GRAPH_SCHEMA_VERSION} from '@threadnote/graph/types';
import * as EffectRecord from 'effect/Record';
import * as EffectString from 'effect/String';
import * as Effect2 from 'effect';

const sourceCommitArbitrary = fc
  .constantFrom(40, 64)
  .chain(length =>
    fc
      .array(fc.constantFrom(...'0123456789abcdef'), {maxLength: length, minLength: length})
      .map(characters => EffectArray.join(characters, '')),
  );
const doctorFieldArbitrary = fc
  .array(fc.constantFrom(...'abcdefghijklmnopqrstuvwxyz '), {maxLength: 40, minLength: 1})
  .map(characters => Effect2.pipe(EffectArray.join(characters, ''), EffectString.trim))
  .filter(value => value.length > 0);
const lexicalInvalidationDetail = 'canonical documents changed; run `threadnote repair`';
const vectorUnavailableDetail = 'unavailable until the lexical recall index is ready';
const vectorStaleSuffix = '; stale; canonical documents changed; run `threadnote repair`';
const doctorFailureArbitrary = fc.oneof(
  fc.constant({allowed: true, detail: lexicalInvalidationDetail, name: 'lexical recall index'}),
  fc.constant({allowed: true, detail: vectorUnavailableDetail, name: 'vector recall index'}),
  doctorFieldArbitrary.map(model => ({
    allowed: true,
    detail: `${model}${vectorStaleSuffix}`,
    name: 'vector recall index',
  })),
  doctorFieldArbitrary
    .filter(detail => detail !== lexicalInvalidationDetail)
    .map(detail => ({allowed: false, detail, name: 'lexical recall index'})),
  doctorFieldArbitrary
    .filter(
      detail => detail !== vectorUnavailableDetail && !Effect2.pipe(detail, EffectString.endsWith(vectorStaleSuffix)),
    )
    .map(detail => ({allowed: false, detail, name: 'vector recall index'})),
  fc
    .tuple(
      doctorFieldArbitrary.filter(name => name !== 'lexical recall index' && name !== 'vector recall index'),
      doctorFieldArbitrary,
    )
    .map(([name, detail]) => ({allowed: false, detail, name})),
);
const TEST_TARGET = `bun-${process.platform === 'win32' ? 'windows' : process.platform}-${process.arch}`;

describe('exact-head development runtime', () => {
  it('matches the fail-closed recall invalidation allowlist for arbitrary doctor reports', () => {
    fc.assert(
      fc.property(
        fc.array(doctorFailureArbitrary, {maxLength: 6, minLength: 1}),
        fc.integer({max: 7, min: 0}),
        fc.constantFrom('\n', '\r\n'),
        (failures, declaredFailureCount, lineEnding) => {
          const output = EffectArray.join(
            [
              ...EffectArray.map(failures, ({detail, name}) => `FAIL ${name}: ${detail}`),
              `Summary: ${declaredFailureCount} failure(s), 0 warning(s)`,
              '',
            ],
            lineEnding,
          );
          const expected =
            declaredFailureCount === failures.length && EffectArray.every(failures, ({allowed}) => allowed === true);
          expect(developmentDoctorHasOnlyConcurrentRecallProjectionFailures(output, declaredFailureCount)).toBe(
            expected,
          );
        },
      ),
      {numRuns: 200},
    );
  });

  it.each(['\n', '\r\n'])('recognizes bounded recall invalidation with %j line endings', lineEnding => {
    const output = EffectArray.join(
      [
        'FAIL lexical recall index: canonical documents changed; run `threadnote repair`',
        'FAIL vector recall index: unavailable until the lexical recall index is ready',
        'Summary: 2 failure(s), 0 warning(s)',
        '',
      ],
      lineEnding,
    );
    expect(developmentDoctorHasOnlyConcurrentRecallProjectionFailures(output, 2)).toBe(true);
    expect(developmentDoctorHasOnlyConcurrentRecallProjectionFailures(output, 1)).toBe(false);
  });

  describe('superseded recall worker block classifier', () => {
    const legacy =
      'FAIL vector recall index: model-id; blocked by a legacy or unverified worker; wait for its owner to release it and restart the compatible runtime; lexical recall available';
    const lexical = 'FAIL lexical recall index: canonical documents changed; run `threadnote repair`';
    const report = (lines: readonly string[]) =>
      EffectArray.join([...lines, `Summary: ${lines.length} failure(s), 0 warning(s)`, ''], '\n');

    const pass = {exitCode: 0, stdout: 'Summary: 0 failure(s), 0 warning(s)\n'};
    const blocked = {exitCode: 1, stdout: report([legacy])};
    const projection = {exitCode: 1, stdout: report([lexical])};
    const hidden = {
      exitCode: 1,
      stdout: report(['FAIL vector recall index: unavailable until the lexical recall index is ready']),
    };
    const unrelated = {exitCode: 1, stdout: report(['FAIL storage: unwritable'])};
    const scripted = (results: readonly {exitCode: number; stdout: string}[]) => {
      const counts = {doctor: 0, repair: 0, retire: 0, repairsBeforeRetire: 0};
      return {
        counts,
        input: {
          repair: () => Effect.sync(() => void (counts.repair += 1)),
          retireSuperseded: Effect.sync(() => {
            counts.retire += 1;
            counts.repairsBeforeRetire = counts.repair;
            return [] as readonly number[];
          }),
          runDoctor: () => Effect.sync(() => results[Math.min(counts.doctor++, results.length - 1)]),
        },
      };
    };

    effectIt.effect.each([
      {name: 'legacy block only', results: [blocked, pass]},
      {name: 'unrelated initial failure', results: [unrelated, pass]},
      {name: 'block hidden until the stabilize repair', results: [blocked, hidden, pass]},
      {name: 'retire then concurrent projection then stabilize', results: [blocked, projection, pass]},
    ])('retires once before the first repair and succeeds: $name', ({results}) =>
      Effect.gen(function* () {
        const run = scripted(results);
        yield* runDevelopmentDoctorVerification(run.input);
        expect(run.counts.retire).toBe(1);
        expect(run.counts.repairsBeforeRetire).toBe(0);
      }),
    );

    effectIt.effect.each([
      {name: 'no retirement effect', results: [blocked, blocked], retire: false},
      {name: 'unrelated failure', results: [unrelated], retire: true},
    ])('fails with the existing error: $name', ({results, retire}) =>
      Effect.gen(function* () {
        const run = scripted(results);
        const error = yield* runDevelopmentDoctorVerification({
          ...run.input,
          retireSuperseded: retire ? run.input.retireSuperseded : undefined,
        }).pipe(Effect.flip);
        expect(error.message).toContain('still has doctor failures after repair');
        expect(run.counts.retire).toBe(retire ? 1 : 0);
      }),
    );

    effectIt.effect.each([
      {name: 'immediately', results: [blocked]},
      {name: 'after concurrent projection and stabilize', results: [blocked, projection, blocked]},
    ])('reports a typed error when the block persists after retirement: $name', ({results}) =>
      Effect.gen(function* () {
        const run = scripted(results);
        const error = yield* runDevelopmentDoctorVerification(run.input).pipe(Effect.flip);
        expect(error).toBeInstanceOf(LegacyRecallWorkerBlockError);
        expect(run.counts.retire).toBe(1);
      }),
    );

    effectIt.effect.each([
      {name: 'catch-up never finishes', results: [projection], expected: 'catching-up', doctorRuns: 6},
      {
        name: 'catch-up finishes during the wait',
        results: [projection, projection, projection, pass],
        expected: 'passed',
        doctorRuns: 4,
      },
    ])('waits a bounded time for recall catch-up: $name', ({results, expected, doctorRuns}) =>
      Effect.gen(function* () {
        const run = scripted(results);
        let waits = 0;
        const outcome = yield* runDevelopmentDoctorVerification({
          ...run.input,
          catchUpWait: Effect.sync(() => void (waits += 1)),
          catchUpPolls: 3,
        });
        expect(outcome).toBe(expected);
        expect(run.counts.doctor).toBe(doctorRuns);
        expect(waits).toBe(doctorRuns - 3);
      }),
    );

    it('names the repair failure cause from stderr and keeps it in the verification error', () => {
      const message = developmentRepairFailureMessage({
        exitCode: 1,
        stderr: 'Error: vector recall worker control is held by process 11824\n',
        stdout: 'Embedding recall chunks: 20/642 (3%; 0 reused).\n',
      });
      expect(message).toContain('held by process 11824');
      expect(message).not.toContain('Embedding recall chunks');
      expect(developmentRepairFailureMessage({exitCode: 1, stderr: '', stdout: 'last line\n'})).toContain('last line');
      expect(developmentVerificationError(ScriptError.make({message})).message).toContain('held by process 11824');
    });

    effectIt.effect('fails when an unrelated failure appears during the recall catch-up wait', () =>
      Effect.gen(function* () {
        const run = scripted([projection, projection, projection, unrelated]);
        const error = yield* runDevelopmentDoctorVerification({
          ...run.input,
          catchUpWait: Effect.void,
          catchUpPolls: 3,
        }).pipe(Effect.flip);
        expect(error.message).toContain('still has doctor failures after repair');
      }),
    );

    it('accepts only the legacy worker block plus bounded recall invalidation', () => {
      expect(developmentDoctorHasOnlySupersededRecallWorkerBlock(report([legacy]), 1)).toBe(true);
      expect(developmentDoctorHasOnlySupersededRecallWorkerBlock(report([legacy, lexical]), 2)).toBe(true);
    });

    it('rejects unrelated failures, count mismatches, and worker control failures', () => {
      expect(developmentDoctorHasOnlySupersededRecallWorkerBlock(report([legacy, 'FAIL storage: unwritable']), 2)).toBe(
        false,
      );
      expect(developmentDoctorHasOnlySupersededRecallWorkerBlock(report([legacy]), 2)).toBe(false);
      expect(
        developmentDoctorHasOnlySupersededRecallWorkerBlock(
          report(['FAIL vector recall index: model-id; worker control unavailable; run `threadnote repair`']),
          1,
        ),
      ).toBe(false);
    });
  });

  it('parses only the explicit developer installer switches', () => {
    expect(parseLocalStandaloneInstallArguments(['--', '--terminate-superseded', '--json'])).toEqual({
      json: true,
      takeOverGlobalRuntime: false,
      terminateSuperseded: true,
    });
    expect(parseLocalStandaloneInstallArguments(['--take-over-global-runtime'])).toEqual({
      json: false,
      takeOverGlobalRuntime: true,
      terminateSuperseded: false,
    });
    expect(() => parseLocalStandaloneInstallArguments(['--force'])).toThrow('Unknown local standalone install option');
  });

  effectIt.effect('refreshes only enabled enrolled stale workflow targets and reports every target outcome', () =>
    Effect.gen(function* () {
      const baseSystem = yield* SystemInfo;
      const invocations: string[][] = [];
      const targets = [
        {
          target: {surfaceId: 'codex', profile: 'desktop', scope: 'user'},
          enrolled: true,
          enabled: true,
          installationState: 'update-available',
        },
        {
          target: {surfaceId: 'cursor', profile: 'desktop', scope: 'user'},
          enrolled: true,
          enabled: true,
          installationState: 'conflict',
        },
        {
          target: {surfaceId: 'amp', profile: 'desktop', scope: 'user'},
          enrolled: false,
          enabled: true,
          installationState: 'update-available',
        },
        {
          target: {surfaceId: 'broken', profile: 'desktop', scope: 'user'},
          enrolled: true,
          enabled: true,
          installationState: 'unavailable',
        },
      ];
      const testSystem = SystemInfo.of({
        ...baseSystem,
        environment: () => ({...baseSystem.environment(), THREADNOTE_INSTALL_ROOT: '/install'}),
      });
      const run = (failUpdate: boolean) => {
        const executor = CommandExecutor.of({
          execute: (_executable, arguments_) => {
            invocations.push([...arguments_]);
            return Effect.succeed(
              arguments_[0] === 'dev-skills' && arguments_[1] === 'status'
                ? {exitCode: 0, stderr: '', stdout: JSON.stringify({targets})}
                : {exitCode: failUpdate ? 1 : 0, stderr: '', stdout: ''},
            );
          },
          executeStreaming: () => Effect.die(TestError.make({message: 'Unexpected streaming command'})),
        });
        return refreshDevelopmentWorkflowTargets('/install/threadnote', '/install').pipe(
          Effect.provideService(CommandExecutor, executor),
          Effect.provideService(SystemInfo, testSystem),
        );
      };
      const succeeded = yield* run(false);
      expect(succeeded).toEqual([
        {target: 'codex', state: 'update-available', outcome: 'updated'},
        {target: 'cursor', state: 'conflict', outcome: 'unchanged'},
        {target: 'amp', state: 'update-available', outcome: 'unchanged'},
        {target: 'broken', state: 'unavailable', outcome: 'unchanged'},
      ]);
      const failed = yield* run(true);
      expect(failed).toEqual([
        {target: 'codex', state: 'update-available', outcome: 'failed', detail: 'The target update command failed.'},
        {target: 'cursor', state: 'conflict', outcome: 'unchanged'},
        {target: 'amp', state: 'update-available', outcome: 'unchanged'},
        {target: 'broken', state: 'unavailable', outcome: 'unchanged'},
      ]);
      expect(invocations).toHaveLength(4);
      expect(invocations[1]).toContain('codex');
      expect(failed).toHaveLength(4);
    }).pipe(provideTestLayer(ApplicationLayer)),
  );

  it('keeps global development runtime ownership stable across arbitrary checkout identities', () => {
    fc.assert(
      fc.property(sourceCommitArbitrary, sourceCommit => {
        const activeVersion = developmentBuildVersion('4.0.3', sourceCommit);
        const sourceCheckoutId = Effect2.pipe(sourceCommit, EffectString.padEnd(64, '0'));
        const otherSourceCheckoutId = `${sourceCheckoutId[0] === '0' ? '1' : '0'}${Effect2.pipe(sourceCheckoutId, EffectString.slice(1))}`;
        const owner = {schemaVersion: 1 as const, sourceCheckoutId, version: activeVersion};

        expect(developmentRuntimeOwnershipConflict(activeVersion, owner, sourceCheckoutId)).toBeUndefined();
        expect(developmentRuntimeOwnershipConflict(activeVersion, owner, otherSourceCheckoutId)).toBe(
          'different-source-checkout',
        );
        expect(
          developmentRuntimeOwnershipConflict(
            developmentBuildVersion('4.0.3', Effect2.pipe(otherSourceCheckoutId, EffectString.slice(0, 40))),
            owner,
            sourceCheckoutId,
          ),
        ).toBe('untracked-development-activation');
        expect(developmentRuntimeOwnershipConflict(activeVersion, 'invalid', sourceCheckoutId)).toBe(
          'invalid-ownership-record',
        );
        expect(developmentRuntimeOwnershipConflict(activeVersion, 'absent', sourceCheckoutId)).toBe(
          'untracked-development-activation',
        );
        expect(developmentRuntimeOwnershipConflict('4.0.3', owner, otherSourceCheckoutId)).toBeUndefined();
      }),
      {numRuns: 200},
    );
  });

  it('never accepts a takeover authorization after its ownership revision or state changes', () => {
    fc.assert(
      fc.property(sourceCommitArbitrary, sourceCommit => {
        const activeVersion = developmentBuildVersion('4.0.3', sourceCommit);
        const sourceCheckoutId = Effect2.pipe(sourceCommit, EffectString.padEnd(64, '0'));
        const ownershipRevision = sourceCheckoutId;
        const changedRevision = `${ownershipRevision[0] === '0' ? '1' : '0'}${Effect2.pipe(ownershipRevision, EffectString.slice(1))}`;
        const authorization = {
          activeVersion,
          owner: {schemaVersion: 2 as const, sourceCheckoutId, ownershipRevision, version: activeVersion},
          requestedSourceCheckoutId: Effect2.pipe('f', EffectString.repeat(64)),
        };

        expect(
          developmentRuntimeTakeoverAuthorizationMatches(authorization, {
            activeVersion,
            owner: {...authorization.owner, ownershipRevision: changedRevision},
          }),
        ).toBe(false);
        expect(developmentRuntimeTakeoverAuthorizationMatches(authorization, {activeVersion, owner: 'absent'})).toBe(
          false,
        );
      }),
      {numRuns: 200},
    );
  });

  effectIt.effect(
    'requires an explicit takeover before another checkout can replace an active development runtime',
    () =>
      Effect.gen(function* () {
        const result = yield* Effect.scoped(
          Effect.gen(function* () {
            const fs = yield* FileSystem.FileSystem;
            const path = yield* Path.Path;
            const baseSystem = yield* SystemInfo;
            const root = yield* fs.makeTempDirectoryScoped({prefix: 'threadnote-development-owner-'});
            const installRoot = path.join(root, 'install');
            const binRoot = path.join(root, 'bin');
            const sourceCommit = Effect2.pipe('9', EffectString.repeat(40));
            const version = developmentBuildVersion('4.0.3', sourceCommit);
            const releaseRoot = path.join(installRoot, 'versions', version);
            const executableName = baseSystem.platform === 'win32' ? 'threadnote.exe' : 'threadnote';
            const firstCheckoutId = Effect2.pipe('1', EffectString.repeat(64));
            const secondCheckoutId = Effect2.pipe('2', EffectString.repeat(64));
            yield* writeDevelopmentReleaseFixture(
              fs,
              path,
              releaseRoot,
              version,
              sourceCommit,
              executableName,
              'owned-development-release',
            );
            yield* fs.writeFileString(
              path.join(installRoot, 'active-release.json'),
              `${JSON.stringify({releaseRoot, version})}\n`,
              {mode: 0o600},
            );
            const ownerFile = path.join(installRoot, 'development-runtime-owner.json');
            yield* fs.writeFileString(
              ownerFile,
              `${JSON.stringify({schemaVersion: 1, sourceCheckoutId: firstCheckoutId, version})}\n`,
              {mode: 0o600},
            );
            const testSystem = SystemInfo.of({
              ...baseSystem,
              environment: () => ({
                ...baseSystem.environment(),
                THREADNOTE_BIN_DIR: binRoot,
                THREADNOTE_INSTALL_ROOT: installRoot,
              }),
            });
            const canonicalInstallRoot = yield* fs.realPath(installRoot);
            const canonicalVersionsRoot = yield* fs.realPath(path.join(installRoot, 'versions'));
            const activation = (takeOverGlobalRuntime: boolean) =>
              Effect.gen(function* () {
                const ownershipAuthorization = yield* prepareDevelopmentRuntimeOwnershipAuthorization(
                  installRoot,
                  secondCheckoutId,
                  takeOverGlobalRuntime,
                );
                return yield* activateLocalStandaloneRelease({
                  canonicalInstallRoot,
                  canonicalVersionsRoot,
                  commit: sourceCommit,
                  executableName,
                  ownershipAuthorization,
                  releaseRoot,
                  reused: true,
                  sourceCheckoutId: secondCheckoutId,
                  stagedRoot: Option.none(),
                  terminateSuperseded: false,
                  threadnoteHome: path.join(root, 'home'),
                  version,
                });
              }).pipe(
                Effect.provideService(CommandExecutor, versionCommandExecutor(version)),
                Effect.provideService(SystemInfo, testSystem),
              );

            const refusal = String(yield* activation(false).pipe(Effect.flip));
            const ownerAfterRefusal = yield* fs.readFileString(ownerFile);
            const installed = yield* activation(true);
            const ownerAfterTakeover = yield* fs.readFileString(ownerFile);
            yield* activation(false);
            const ownerAfterReinstall = yield* fs.readFileString(ownerFile);
            return {installed, ownerAfterRefusal, ownerAfterReinstall, ownerAfterTakeover, refusal, root};
          }),
        ).pipe(provideTestLayer(ApplicationLayer));

        expect(result.refusal).toContain('another source checkout owns');
        expect(JSON.parse(result.ownerAfterRefusal)).toMatchObject({
          sourceCheckoutId: Effect2.pipe('1', EffectString.repeat(64)),
        });
        expect(JSON.parse(result.ownerAfterTakeover)).toMatchObject({
          ownershipRevision: expect.any(String),
          schemaVersion: 2,
          sourceCheckoutId: Effect2.pipe('2', EffectString.repeat(64)),
        });
        expect(JSON.parse(result.ownerAfterReinstall)).toMatchObject({schemaVersion: 2});
        expect(JSON.parse(result.ownerAfterReinstall).ownershipRevision).not.toBe(
          JSON.parse(result.ownerAfterTakeover).ownershipRevision,
        );
        expect(result.ownerAfterTakeover).not.toContain(result.root);
        expect(result.installed.active).toBe(true);
      }),
  );

  effectIt.effect('rejects authorization when a legacy owner recreates the pre-migration state', () =>
    Effect.gen(function* () {
      const result = yield* Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const baseSystem = yield* SystemInfo;
          const root = yield* fs.makeTempDirectoryScoped({prefix: 'threadnote-development-v1-aba-'});
          const installRoot = path.join(root, 'install');
          const binRoot = path.join(root, 'bin');
          const versionsRoot = path.join(installRoot, 'versions');
          const executableName = baseSystem.platform === 'win32' ? 'threadnote.exe' : 'threadnote';
          const firstCommit = Effect2.pipe('4', EffectString.repeat(40));
          const waitingCommit = Effect2.pipe('5', EffectString.repeat(40));
          const firstVersion = developmentBuildVersion('4.0.1', firstCommit);
          const waitingVersion = developmentBuildVersion('4.0.2', waitingCommit);
          const firstReleaseRoot = path.join(versionsRoot, firstVersion);
          const waitingReleaseRoot = path.join(versionsRoot, waitingVersion);
          yield* writeDevelopmentReleaseFixture(
            fs,
            path,
            firstReleaseRoot,
            firstVersion,
            firstCommit,
            executableName,
            'legacy-owner',
          );
          yield* writeDevelopmentReleaseFixture(
            fs,
            path,
            waitingReleaseRoot,
            waitingVersion,
            waitingCommit,
            executableName,
            'waiting-owner',
          );
          const activePointerPath = path.join(installRoot, 'active-release.json');
          const ownerPath = path.join(installRoot, 'development-runtime-owner.json');
          const firstPointer = `${JSON.stringify({releaseRoot: firstReleaseRoot, version: firstVersion})}\n`;
          const legacyOwner = `${JSON.stringify({
            schemaVersion: 1,
            sourceCheckoutId: Effect2.pipe('1', EffectString.repeat(64)),
            version: firstVersion,
          })}\n`;
          yield* fs.writeFileString(activePointerPath, firstPointer, {mode: 0o600});
          yield* fs.writeFileString(ownerPath, legacyOwner, {mode: 0o600});
          const testSystem = SystemInfo.of({
            ...baseSystem,
            environment: () => ({
              ...baseSystem.environment(),
              THREADNOTE_BIN_DIR: binRoot,
              THREADNOTE_INSTALL_ROOT: installRoot,
            }),
          });
          const authorization = yield* prepareDevelopmentRuntimeOwnershipAuthorization(
            installRoot,
            Effect2.pipe('2', EffectString.repeat(64)),
            true,
          ).pipe(Effect.provideService(SystemInfo, testSystem));
          const upgradedOwner = yield* fs.readFileString(ownerPath);
          yield* fs.writeFileString(ownerPath, legacyOwner, {mode: 0o600});
          const [cliLauncher, mcpLauncher] = yield* Effect.all([
            commandLauncherPath('cli'),
            commandLauncherPath('mcp'),
          ]).pipe(Effect.provideService(SystemInfo, testSystem));
          yield* fs.makeDirectory(binRoot, {recursive: true});
          yield* fs.writeFileString(cliLauncher, 'legacy cli launcher\n', {mode: 0o755});
          yield* fs.writeFileString(mcpLauncher, 'legacy mcp launcher\n', {mode: 0o755});

          const failure = yield* activateLocalStandaloneRelease({
            canonicalInstallRoot: yield* fs.realPath(installRoot),
            canonicalVersionsRoot: yield* fs.realPath(versionsRoot),
            commit: waitingCommit,
            executableName,
            ownershipAuthorization: authorization,
            releaseRoot: waitingReleaseRoot,
            reused: true,
            sourceCheckoutId: Effect2.pipe('2', EffectString.repeat(64)),
            stagedRoot: Option.none(),
            terminateSuperseded: false,
            threadnoteHome: path.join(root, 'home'),
            version: waitingVersion,
          }).pipe(
            Effect.provideService(CommandExecutor, versionCommandExecutor(waitingVersion)),
            Effect.provideService(SystemInfo, testSystem),
            Effect.flip,
          );
          return {
            activePointer: yield* fs.readFileString(activePointerPath),
            cliLauncher: yield* fs.readFileString(cliLauncher),
            failure: String(failure),
            firstPointer,
            legacyOwner,
            mcpLauncher: yield* fs.readFileString(mcpLauncher),
            owner: yield* fs.readFileString(ownerPath),
            upgradedOwner,
          };
        }),
      ).pipe(provideTestLayer(ApplicationLayer));

      expect(JSON.parse(result.upgradedOwner)).toMatchObject({
        ownershipRevision: expect.any(String),
        schemaVersion: 2,
        sourceCheckoutId: Effect2.pipe('1', EffectString.repeat(64)),
      });
      expect(result.failure).toContain('ownership changed after takeover authorization');
      expect(result.activePointer).toBe(result.firstPointer);
      expect(result.owner).toBe(result.legacyOwner);
      expect(result.cliLauncher).toBe('legacy cli launcher\n');
      expect(result.mcpLauncher).toBe('legacy mcp launcher\n');
    }),
  );

  effectIt.effect('rejects stale takeover authorization without touching the newer activation', () =>
    Effect.gen(function* () {
      const result = yield* Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const baseSystem = yield* SystemInfo;
          const root = yield* fs.makeTempDirectoryScoped({prefix: 'threadnote-development-stale-takeover-'});
          const installRoot = path.join(root, 'install');
          const binRoot = path.join(root, 'bin');
          const versionsRoot = path.join(installRoot, 'versions');
          const executableName = baseSystem.platform === 'win32' ? 'threadnote.exe' : 'threadnote';
          const firstCheckoutId = Effect2.pipe('1', EffectString.repeat(64));
          const waitingCheckoutId = Effect2.pipe('2', EffectString.repeat(64));
          const winnerCheckoutId = Effect2.pipe('3', EffectString.repeat(64));
          const firstCommit = Effect2.pipe('a', EffectString.repeat(40));
          const waitingCommit = Effect2.pipe('b', EffectString.repeat(40));
          const winnerCommit = Effect2.pipe('c', EffectString.repeat(40));
          const firstVersion = developmentBuildVersion('4.0.1', firstCommit);
          const waitingVersion = developmentBuildVersion('4.0.2', waitingCommit);
          const winnerVersion = developmentBuildVersion('4.0.3', winnerCommit);
          const firstReleaseRoot = path.join(versionsRoot, firstVersion);
          const waitingReleaseRoot = path.join(versionsRoot, waitingVersion);
          const winnerReleaseRoot = path.join(versionsRoot, winnerVersion);
          for (const [releaseRoot, version, commit, marker] of [
            [firstReleaseRoot, firstVersion, firstCommit, 'first'],
            [waitingReleaseRoot, waitingVersion, waitingCommit, 'waiting'],
            [winnerReleaseRoot, winnerVersion, winnerCommit, 'winner'],
          ] as const) {
            yield* writeDevelopmentReleaseFixture(fs, path, releaseRoot, version, commit, executableName, marker);
          }
          const activePointerPath = path.join(installRoot, 'active-release.json');
          const ownerPath = path.join(installRoot, 'development-runtime-owner.json');
          yield* fs.writeFileString(
            activePointerPath,
            `${JSON.stringify({releaseRoot: firstReleaseRoot, version: firstVersion})}\n`,
            {mode: 0o600},
          );
          const testSystem = SystemInfo.of({
            ...baseSystem,
            environment: () => ({
              ...baseSystem.environment(),
              THREADNOTE_BIN_DIR: binRoot,
              THREADNOTE_INSTALL_ROOT: installRoot,
            }),
          });
          const absentRefusal = String(
            yield* prepareDevelopmentRuntimeOwnershipAuthorization(installRoot, waitingCheckoutId, false).pipe(
              Effect.provideService(SystemInfo, testSystem),
              Effect.flip,
            ),
          );
          const absentAuthorization = yield* prepareDevelopmentRuntimeOwnershipAuthorization(
            installRoot,
            waitingCheckoutId,
            true,
          ).pipe(Effect.provideService(SystemInfo, testSystem));
          yield* fs.writeFileString(
            ownerPath,
            `${JSON.stringify({
              ownershipRevision: 'first-ownership-revision',
              schemaVersion: 2,
              sourceCheckoutId: firstCheckoutId,
              version: firstVersion,
            })}\n`,
            {mode: 0o600},
          );
          const waitingAuthorization = yield* prepareDevelopmentRuntimeOwnershipAuthorization(
            installRoot,
            waitingCheckoutId,
            true,
          ).pipe(Effect.provideService(SystemInfo, testSystem));
          const winnerPointer = `${JSON.stringify({releaseRoot: winnerReleaseRoot, version: winnerVersion})}\n`;
          const winnerOwner = `${JSON.stringify({
            ownershipRevision: 'winner-ownership-revision',
            schemaVersion: 2,
            sourceCheckoutId: winnerCheckoutId,
            version: winnerVersion,
          })}\n`;
          yield* fs.writeFileString(activePointerPath, winnerPointer, {mode: 0o600});
          yield* fs.writeFileString(ownerPath, winnerOwner, {mode: 0o600});
          const [cliLauncher, mcpLauncher] = yield* Effect.all([
            commandLauncherPath('cli'),
            commandLauncherPath('mcp'),
          ]).pipe(Effect.provideService(SystemInfo, testSystem));
          yield* fs.makeDirectory(binRoot, {recursive: true});
          yield* fs.writeFileString(cliLauncher, 'winner cli launcher\n', {mode: 0o755});
          yield* fs.writeFileString(mcpLauncher, 'winner mcp launcher\n', {mode: 0o755});

          const failure = yield* activateLocalStandaloneRelease({
            canonicalInstallRoot: yield* fs.realPath(installRoot),
            canonicalVersionsRoot: yield* fs.realPath(versionsRoot),
            commit: waitingCommit,
            executableName,
            ownershipAuthorization: waitingAuthorization,
            releaseRoot: waitingReleaseRoot,
            reused: true,
            sourceCheckoutId: waitingCheckoutId,
            stagedRoot: Option.none(),
            terminateSuperseded: false,
            threadnoteHome: path.join(root, 'home'),
            version: waitingVersion,
          }).pipe(
            Effect.provideService(CommandExecutor, versionCommandExecutor(waitingVersion)),
            Effect.provideService(SystemInfo, testSystem),
            Effect.flip,
          );
          return {
            absentAuthorization,
            absentRefusal,
            activePointer: yield* fs.readFileString(activePointerPath),
            cliLauncher: yield* fs.readFileString(cliLauncher),
            failure: String(failure),
            mcpLauncher: yield* fs.readFileString(mcpLauncher),
            owner: yield* fs.readFileString(ownerPath),
            winnerOwner,
            winnerPointer,
          };
        }),
      ).pipe(provideTestLayer(ApplicationLayer));

      expect(result.absentRefusal).toContain('changed outside its owning installer');
      expect(result.absentAuthorization).toMatchObject({owner: 'absent'});
      expect(result.failure).toContain('ownership changed after takeover authorization');
      expect(result.activePointer).toBe(result.winnerPointer);
      expect(result.owner).toBe(result.winnerOwner);
      expect(result.cliLauncher).toBe('winner cli launcher\n');
      expect(result.mcpLauncher).toBe('winner mcp launcher\n');
    }),
  );

  it('derives an unambiguous SHA-bound development version for valid release versions', () => {
    fc.assert(
      fc.property(
        fc.tuple(
          fc.nat({max: 999}),
          fc.nat({max: 999}),
          fc.nat({max: 999}),
          fc.option(fc.constantFrom('alpha', 'beta.30', 'rc.1', 'preview-dev.7'), {nil: undefined}),
        ),
        sourceCommitArbitrary,
        ([major, minor, patch, prerelease], sourceCommit) => {
          const base = `${major}.${minor}.${patch}${prerelease === undefined ? '' : `-${prerelease}`}`;
          const version = developmentBuildVersion(base, sourceCommit);

          expect(isDevelopmentBuildVersion(version)).toBe(true);
          expect(Option.getOrUndefined(developmentVersionSourceCommit(version))).toBe(sourceCommit);
          expect(version).toContain(`${prerelease === undefined ? '-' : '.'}local.g${sourceCommit}`);
        },
      ),
      {numRuns: 200},
    );
  });

  it('accepts only exact 40- or 64-character Git object identities', () => {
    for (const length of [40, 64]) {
      // oxlint-disable-next-line effecttsgo/prefer-effect-string -- The runtime count is not proven nonnegative; native repeat throws RangeError for negative counts while Effect String repeat returns an empty string.
      expect(developmentBuildVersion('4.0.0-beta.30', 'a'.repeat(length))).toContain(`local.g${'a'.repeat(length)}`);
    }
    for (const length of [39, 41, 63, 65]) {
      // oxlint-disable-next-line effecttsgo/prefer-effect-string -- The runtime count is not proven nonnegative; native repeat throws RangeError for negative counts while Effect String repeat returns an empty string.
      expect(() => developmentBuildVersion('4.0.0-beta.30', 'a'.repeat(length))).toThrow('exact Git commit');
    }
  });

  it('rejects malformed or dirty provenance receipts', () => {
    const sourceCommit = Effect2.pipe('a', EffectString.repeat(40));
    const receipt = validReceipt(developmentBuildVersion('4.0.0-beta.30', sourceCommit), sourceCommit);

    expect(Option.isSome(parseDevelopmentInstallReceipt(receipt))).toBe(true);
    expect(Option.isNone(parseDevelopmentInstallReceipt({...receipt, sourceDirty: true}))).toBe(true);
    expect(Option.isNone(parseDevelopmentInstallReceipt({...receipt, executableSha256: 'not-a-digest'}))).toBe(true);
    expect(Option.isNone(parseDevelopmentInstallReceipt({...receipt, sourceCommit: 'short'}))).toBe(true);
  });

  effectIt.effect('validates a managed release without exposing local paths', () =>
    Effect.gen(function* () {
      const evidence = yield* Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const baseSystem = yield* SystemInfo;
          const root = yield* fs.makeTempDirectoryScoped({prefix: 'threadnote-development-runtime-'});
          const sourceCommit = Effect2.pipe('b', EffectString.repeat(40));
          const version = developmentBuildVersion('4.0.0-beta.30', sourceCommit);
          const installRoot = path.join(root, 'install');
          const releaseRoot = path.join(installRoot, 'versions', version);
          const executableName = baseSystem.platform === 'win32' ? 'threadnote.exe' : 'threadnote';
          yield* writeDevelopmentReleaseFixture(
            fs,
            path,
            releaseRoot,
            version,
            sourceCommit,
            executableName,
            'exact executable bytes',
          );
          yield* fs.writeFileString(
            path.join(installRoot, 'active-release.json'),
            `${JSON.stringify({releaseRoot, version})}\n`,
          );
          const testSystem = SystemInfo.of({
            ...baseSystem,
            environment: () => ({...baseSystem.environment(), THREADNOTE_INSTALL_ROOT: installRoot}),
          });
          const commandExecutor = versionCommandExecutor(version);

          return yield* verifyManagedDevelopmentRuntimeForSource(sourceCommit).pipe(
            Effect.provideService(CommandExecutor, commandExecutor),
            Effect.provideService(SystemInfo, testSystem),
          );
        }),
      ).pipe(provideTestLayer(ApplicationLayer));

      expect(evidence).toMatchObject({
        runtime: 'bun-test',
        sourceCommit: Effect2.pipe('b', EffectString.repeat(40)),
        target: TEST_TARGET,
      });
      expect(EffectRecord.keys(evidence)).not.toContain('releaseRoot');
      expect(EffectRecord.keys(evidence)).not.toContain('executable');
    }),
  );

  effectIt.effect('allows a superseded stable transport only after its executable child promotes', () =>
    Effect.gen(function* () {
      const result = yield* Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const baseSystem = yield* SystemInfo;
          const root = yield* fs.makeTempDirectoryScoped({prefix: 'threadnote-development-runtime-transport-'});
          const sourceCommit = Effect2.pipe('d', EffectString.repeat(40));
          const version = developmentBuildVersion('4.0.0-beta.30', sourceCommit);
          const supersededVersion = '4.0.0-beta.29';
          const installRoot = path.join(root, 'install');
          const releaseRoot = path.join(installRoot, 'versions', version);
          const executableName = baseSystem.platform === 'win32' ? 'threadnote.exe' : 'threadnote';
          yield* writeDevelopmentReleaseFixture(
            fs,
            path,
            releaseRoot,
            version,
            sourceCommit,
            executableName,
            'exact executable bytes',
          );
          yield* fs.writeFileString(
            path.join(installRoot, 'active-release.json'),
            `${JSON.stringify({releaseRoot, version})}\n`,
          );
          const brokerProcessId = 46_001;
          const childProcessId = 46_002;
          for (const lease of [
            {
              processId: brokerProcessId,
              processStartIdentity: 'broker-process',
              retirementPolicy: 'preserve-session',
              version: supersededVersion,
            },
            {
              parentProcessId: brokerProcessId,
              processId: childProcessId,
              processStartIdentity: 'mcp-process',
              retirementPolicy: 'terminate',
              version,
            },
          ] as const) {
            const leaseRoot = path.join(installRoot, 'leases', lease.version);
            yield* fs.makeDirectory(leaseRoot, {recursive: true});
            yield* fs.writeFileString(
              path.join(leaseRoot, `${lease.processId}.json`),
              `${JSON.stringify({...lease, token: `lease-${lease.processId}`})}\n`,
            );
          }
          const identities = new Map([
            [brokerProcessId, 'broker-process'],
            [childProcessId, 'mcp-process'],
          ]);
          const testSystem = SystemInfo.of({
            ...baseSystem,
            canonicalProcessStartIdentity: processId => Effect.succeed(identities.get(processId)),
            environment: () => ({...baseSystem.environment(), THREADNOTE_INSTALL_ROOT: installRoot}),
            isProcessRunning: processId => identities.has(processId),
            processStartIdentity: processId => Effect.succeed(identities.get(processId)),
          });
          const commandExecutor = versionCommandExecutor(version);
          const accepted = yield* verifyManagedDevelopmentRuntimeForSource(sourceCommit).pipe(
            Effect.provideService(CommandExecutor, commandExecutor),
            Effect.provideService(SystemInfo, testSystem),
          );
          const childLeasePath = path.join(installRoot, 'leases', version, `${childProcessId}.json`);
          const supersededChildLeaseRoot = path.join(installRoot, 'leases', supersededVersion);
          yield* fs.remove(childLeasePath, {force: true});
          yield* fs.writeFileString(
            path.join(supersededChildLeaseRoot, `${childProcessId}.json`),
            `${JSON.stringify({
              parentProcessId: brokerProcessId,
              processId: childProcessId,
              processStartIdentity: 'mcp-process',
              retirementPolicy: 'terminate',
              token: `lease-${childProcessId}`,
              version: supersededVersion,
            })}\n`,
          );
          const rejected = yield* verifyManagedDevelopmentRuntimeForSource(sourceCommit).pipe(
            Effect.provideService(CommandExecutor, commandExecutor),
            Effect.provideService(SystemInfo, testSystem),
            Effect.flip,
          );
          return {accepted, rejected: String(rejected)};
        }),
      ).pipe(provideTestLayer(ApplicationLayer));

      expect(result.accepted.sourceCommit).toBe(Effect2.pipe('d', EffectString.repeat(40)));
      expect(result.rejected).toContain('process pinned to a superseded release');
    }),
  );

  effectIt.effect.skipIf(process.platform === 'win32')(
    'rejects payload content, membership, mode, link, and receipt-permission changes',
    () =>
      Effect.gen(function* () {
        const result = yield* Effect.scoped(
          Effect.gen(function* () {
            const fs = yield* FileSystem.FileSystem;
            const path = yield* Path.Path;
            const baseSystem = yield* SystemInfo;
            const root = yield* fs.makeTempDirectoryScoped({prefix: 'threadnote-development-payload-'});
            const sourceCommit = Effect2.pipe('7', EffectString.repeat(40));
            const version = developmentBuildVersion('4.0.0-beta.30', sourceCommit);
            const releaseRoot = path.join(root, 'release');
            const executableName = 'threadnote';
            yield* writeDevelopmentReleaseFixture(
              fs,
              path,
              releaseRoot,
              version,
              sourceCommit,
              executableName,
              'payload-release',
            );
            const nested = path.join(releaseRoot, 'assets', 'nested.txt');
            yield* fs.makeDirectory(path.dirname(nested), {recursive: true});
            yield* fs.writeFileString(nested, 'original payload\n', {mode: 0o644});
            yield* refreshDevelopmentReceipt(fs, path, releaseRoot, version, sourceCommit, executableName);
            const commandExecutor = versionCommandExecutor(version);
            const validate = readDevelopmentReleaseEvidence(releaseRoot, sourceCommit).pipe(
              Effect.provideService(CommandExecutor, commandExecutor),
              Effect.provideService(SystemInfo, baseSystem),
            );
            yield* validate;

            yield* fs.writeFileString(nested, 'mutated payload\n');
            const contentFailure = String(yield* validate.pipe(Effect.flip));
            yield* fs.writeFileString(nested, 'original payload\n');

            const unexpected = path.join(releaseRoot, 'unexpected.txt');
            yield* fs.writeFileString(unexpected, 'unexpected\n');
            const membershipFailure = String(yield* validate.pipe(Effect.flip));
            yield* fs.remove(unexpected);

            yield* fs.chmod(nested, 0o600);
            const modeFailure = String(yield* validate.pipe(Effect.flip));
            yield* fs.chmod(nested, 0o644);

            const specialPayloadModeFileSystem = FileSystem.FileSystem.of({
              ...fs,
              stat: file =>
                fs
                  .stat(file)
                  .pipe(
                    Effect.map(info =>
                      path.basename(file) === 'nested.txt' ? {...info, mode: info.mode | 0o4000} : info,
                    ),
                  ),
            });
            const specialModeFailure = String(
              yield* validate.pipe(
                Effect.provideService(FileSystem.FileSystem, specialPayloadModeFileSystem),
                Effect.flip,
              ),
            );

            const linked = path.join(releaseRoot, 'linked.txt');
            yield* fs.symlink(nested, linked);
            const linkFailure = String(yield* validate.pipe(Effect.flip));
            yield* fs.remove(linked);

            const receiptPath = path.join(releaseRoot, 'development-install.json');
            const specialReceiptModeFileSystem = FileSystem.FileSystem.of({
              ...fs,
              stat: file =>
                fs
                  .stat(file)
                  .pipe(
                    Effect.map(info =>
                      path.basename(file) === 'development-install.json' ? {...info, mode: info.mode | 0o4000} : info,
                    ),
                  ),
            });
            const receiptSpecialModeFailure = String(
              yield* validate.pipe(
                Effect.provideService(FileSystem.FileSystem, specialReceiptModeFileSystem),
                Effect.flip,
              ),
            );
            yield* fs.chmod(receiptPath, 0o644);
            const receiptModeFailure = String(yield* validate.pipe(Effect.flip));
            return {
              contentFailure,
              linkFailure,
              membershipFailure,
              modeFailure,
              receiptModeFailure,
              receiptSpecialModeFailure,
              specialModeFailure,
            };
          }),
        ).pipe(provideTestLayer(ApplicationLayer));

        expect(result.contentFailure).toContain('payload manifest does not match');
        expect(result.membershipFailure).toContain('payload manifest does not match');
        expect(result.modeFailure).toContain('payload manifest does not match');
        expect(result.specialModeFailure).toContain('unsupported special permission bits');
        expect(result.linkFailure).toContain('must not contain symbolic links');
        expect(result.receiptModeFailure).toContain('unsafe permissions');
        expect(result.receiptSpecialModeFailure).toContain('unsafe permissions');
      }),
  );

  effectIt.effect.skipIf(process.platform === 'win32')('ignores Finder .DS_Store metadata added after install', () =>
    Effect.gen(function* () {
      const result = yield* Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const baseSystem = yield* SystemInfo;
          const root = yield* fs.makeTempDirectoryScoped({prefix: 'threadnote-development-ds-store-'});
          const sourceCommit = Effect2.pipe('8', EffectString.repeat(40));
          const version = developmentBuildVersion('4.0.0-beta.30', sourceCommit);
          const releaseRoot = path.join(root, 'release');
          const executableName = 'threadnote';
          yield* writeDevelopmentReleaseFixture(
            fs,
            path,
            releaseRoot,
            version,
            sourceCommit,
            executableName,
            'ds-store-marker',
          );
          const commandExecutor = versionCommandExecutor(version);
          const validate = readDevelopmentReleaseEvidence(releaseRoot, sourceCommit).pipe(
            Effect.provideService(CommandExecutor, commandExecutor),
            Effect.provideService(SystemInfo, baseSystem),
          );
          yield* validate;
          yield* fs.writeFileString(path.join(releaseRoot, '.DS_Store'), 'Bud1');
          yield* validate;
          yield* fs.writeFileString(path.join(releaseRoot, 'unexpected-after-install.txt'), 'extra\n');
          return String(yield* validate.pipe(Effect.flip));
        }),
      ).pipe(provideTestLayer(ApplicationLayer));
      expect(result).toContain('payload manifest does not match');
    }),
  );

  effectIt.effect('rejects an otherwise attested payload compiled for another host target', () =>
    Effect.gen(function* () {
      const failure = yield* Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const baseSystem = yield* SystemInfo;
          const root = yield* fs.makeTempDirectoryScoped({prefix: 'threadnote-development-wrong-target-'});
          const sourceCommit = Effect2.pipe('6', EffectString.repeat(40));
          const version = developmentBuildVersion('4.0.0-beta.30', sourceCommit);
          const releaseRoot = path.join(root, 'release');
          const executableName = baseSystem.platform === 'win32' ? 'threadnote.exe' : 'threadnote';
          yield* writeDevelopmentReleaseFixture(
            fs,
            path,
            releaseRoot,
            version,
            sourceCommit,
            executableName,
            'wrong-target-release',
          );
          const wrongTarget = baseSystem.platform === 'linux' ? 'bun-darwin-x64' : 'bun-linux-x64';
          yield* fs.writeFileString(
            path.join(releaseRoot, 'release.json'),
            `${JSON.stringify({executable: executableName, runtime: 'bun-test', target: wrongTarget, version})}\n`,
          );
          yield* refreshDevelopmentReceipt(fs, path, releaseRoot, version, sourceCommit, executableName, wrongTarget);
          return yield* readDevelopmentReleaseEvidence(releaseRoot, sourceCommit).pipe(
            Effect.provideService(CommandExecutor, versionCommandExecutor(version)),
            Effect.provideService(SystemInfo, baseSystem),
            Effect.flip,
          );
        }),
      ).pipe(provideTestLayer(ApplicationLayer));

      expect(String(failure)).toContain('does not match the exact source commit');
    }),
  );

  effectIt.effect.skipIf(process.platform === 'win32')('rejects a symlinked managed release directory', () =>
    Effect.gen(function* () {
      const failure = yield* Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const baseSystem = yield* SystemInfo;
          const root = yield* fs.makeTempDirectoryScoped({prefix: 'threadnote-development-release-link-'});
          const sourceCommit = Effect2.pipe('d', EffectString.repeat(40));
          const version = developmentBuildVersion('4.0.0-beta.30', sourceCommit);
          const installRoot = path.join(root, 'install');
          const logicalReleaseRoot = path.join(installRoot, 'versions', version);
          const outsideReleaseRoot = path.join(root, 'outside-release');
          yield* fs.makeDirectory(path.dirname(logicalReleaseRoot), {recursive: true});
          yield* fs.makeDirectory(outsideReleaseRoot);
          yield* fs.symlink(outsideReleaseRoot, logicalReleaseRoot);
          yield* fs.writeFileString(
            path.join(installRoot, 'active-release.json'),
            `${JSON.stringify({releaseRoot: logicalReleaseRoot, version})}\n`,
          );
          const testSystem = SystemInfo.of({
            ...baseSystem,
            environment: () => ({...baseSystem.environment(), THREADNOTE_INSTALL_ROOT: installRoot}),
          });

          return yield* readManagedDevelopmentRuntimeEvidence(sourceCommit).pipe(
            Effect.provideService(CommandExecutor, versionCommandExecutor(version)),
            Effect.provideService(SystemInfo, testSystem),
            Effect.flip,
          );
        }),
      ).pipe(provideTestLayer(ApplicationLayer));

      expect(String(failure)).toContain('escapes the versions root');
    }),
  );

  effectIt.effect.skipIf(process.platform === 'win32')('rejects a symlinked managed versions directory', () =>
    Effect.gen(function* () {
      const failure = yield* Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const baseSystem = yield* SystemInfo;
          const root = yield* fs.makeTempDirectoryScoped({prefix: 'threadnote-development-versions-link-'});
          const sourceCommit = Effect2.pipe('e', EffectString.repeat(40));
          const version = developmentBuildVersion('4.0.0-beta.30', sourceCommit);
          const installRoot = path.join(root, 'install');
          const logicalVersionsRoot = path.join(installRoot, 'versions');
          const outsideVersionsRoot = path.join(root, 'outside-versions');
          const logicalReleaseRoot = path.join(logicalVersionsRoot, version);
          yield* fs.makeDirectory(installRoot, {recursive: true});
          yield* fs.makeDirectory(path.join(outsideVersionsRoot, version), {recursive: true});
          yield* fs.symlink(outsideVersionsRoot, logicalVersionsRoot);
          yield* fs.writeFileString(
            path.join(installRoot, 'active-release.json'),
            `${JSON.stringify({releaseRoot: logicalReleaseRoot, version})}\n`,
          );
          const testSystem = SystemInfo.of({
            ...baseSystem,
            environment: () => ({...baseSystem.environment(), THREADNOTE_INSTALL_ROOT: installRoot}),
          });

          return yield* readManagedDevelopmentRuntimeEvidence(sourceCommit).pipe(
            Effect.provideService(CommandExecutor, versionCommandExecutor(version)),
            Effect.provideService(SystemInfo, testSystem),
            Effect.flip,
          );
        }),
      ).pipe(provideTestLayer(ApplicationLayer));

      expect(String(failure)).toContain('versions directory is not canonical');
    }),
  );

  effectIt.effect.skipIf(process.platform === 'win32')(
    'rejects a symlinked versions root before build or staging',
    () =>
      Effect.gen(function* () {
        const failure = yield* Effect.scoped(
          Effect.gen(function* () {
            const fs = yield* FileSystem.FileSystem;
            const path = yield* Path.Path;
            const baseSystem = yield* SystemInfo;
            const root = yield* fs.makeTempDirectoryScoped({prefix: 'threadnote-development-prestage-link-'});
            const installRoot = path.join(root, 'install');
            const outsideVersionsRoot = path.join(root, 'outside-versions');
            yield* fs.makeDirectory(installRoot, {recursive: true});
            yield* fs.makeDirectory(outsideVersionsRoot, {recursive: true});
            yield* fs.symlink(outsideVersionsRoot, path.join(installRoot, 'versions'));
            return yield* prepareCanonicalDevelopmentInstallRoots(installRoot).pipe(
              Effect.provideService(SystemInfo, baseSystem),
              Effect.flip,
            );
          }),
        ).pipe(provideTestLayer(ApplicationLayer));

        expect(String(failure)).toContain('must not be a symbolic link');
      }),
  );

  effectIt.effect.skipIf(process.platform === 'win32')(
    'supports a canonical install root reached through a parent symlink',
    () =>
      Effect.gen(function* () {
        const evidence = yield* Effect.scoped(
          Effect.gen(function* () {
            const fs = yield* FileSystem.FileSystem;
            const path = yield* Path.Path;
            const baseSystem = yield* SystemInfo;
            const root = yield* fs.makeTempDirectoryScoped({prefix: 'threadnote-development-parent-link-'});
            const realInstallRoot = path.join(root, 'physical-install');
            const logicalInstallRoot = path.join(root, 'logical-install');
            const sourceCommit = Effect2.pipe('9', EffectString.repeat(40));
            const version = developmentBuildVersion('4.0.0-beta.30', sourceCommit);
            const executableName = 'threadnote';
            const realReleaseRoot = path.join(realInstallRoot, 'versions', version);
            yield* writeDevelopmentReleaseFixture(
              fs,
              path,
              realReleaseRoot,
              version,
              sourceCommit,
              executableName,
              'parent-link-release',
            );
            yield* fs.symlink(realInstallRoot, logicalInstallRoot);
            yield* fs.writeFileString(
              path.join(logicalInstallRoot, 'active-release.json'),
              `${JSON.stringify({releaseRoot: path.join(logicalInstallRoot, 'versions', version), version})}\n`,
            );
            const testSystem = SystemInfo.of({
              ...baseSystem,
              environment: () => ({...baseSystem.environment(), THREADNOTE_INSTALL_ROOT: logicalInstallRoot}),
            });
            const roots = yield* prepareCanonicalDevelopmentInstallRoots(logicalInstallRoot).pipe(
              Effect.provideService(SystemInfo, testSystem),
            );
            const runtime = yield* readManagedDevelopmentRuntimeEvidence(sourceCommit).pipe(
              Effect.provideService(CommandExecutor, versionCommandExecutor(version)),
              Effect.provideService(SystemInfo, testSystem),
            );
            return {roots, runtime};
          }),
        ).pipe(provideTestLayer(ApplicationLayer));

        expect(evidence.roots.installRoot).toContain('physical-install');
        expect(evidence.runtime.version).toContain(`local.g${Effect2.pipe('9', EffectString.repeat(40))}`);
      }),
  );

  effectIt.effect('binds managed provenance to the active pointer version', () =>
    Effect.gen(function* () {
      const failure = yield* Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const baseSystem = yield* SystemInfo;
          const root = yield* fs.makeTempDirectoryScoped({prefix: 'threadnote-development-version-binding-'});
          const sourceCommit = Effect2.pipe('1', EffectString.repeat(40));
          const pointerVersion = developmentBuildVersion('4.0.0-beta.30', sourceCommit);
          const releaseVersion = developmentBuildVersion('4.0.1-beta.1', sourceCommit);
          const installRoot = path.join(root, 'install');
          const releaseRoot = path.join(installRoot, 'versions', pointerVersion);
          const executableName = baseSystem.platform === 'win32' ? 'threadnote.exe' : 'threadnote';
          yield* writeDevelopmentReleaseFixture(
            fs,
            path,
            releaseRoot,
            releaseVersion,
            sourceCommit,
            executableName,
            'mismatched-version',
          );
          yield* fs.writeFileString(
            path.join(installRoot, 'active-release.json'),
            `${JSON.stringify({releaseRoot, version: pointerVersion})}\n`,
          );
          const testSystem = SystemInfo.of({
            ...baseSystem,
            environment: () => ({...baseSystem.environment(), THREADNOTE_INSTALL_ROOT: installRoot}),
          });

          return yield* readManagedDevelopmentRuntimeEvidence(sourceCommit).pipe(
            Effect.provideService(CommandExecutor, versionCommandExecutor(releaseVersion)),
            Effect.provideService(SystemInfo, testSystem),
            Effect.flip,
          );
        }),
      ).pipe(provideTestLayer(ApplicationLayer));

      expect(String(failure)).toContain('pointer and release version do not match');
    }),
  );

  effectIt.effect('revalidates a reused release under the installation lock before writing launchers', () =>
    Effect.gen(function* () {
      const result = yield* Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const baseSystem = yield* SystemInfo;
          const root = yield* fs.makeTempDirectoryScoped({prefix: 'threadnote-development-reuse-race-'});
          const sourceCommit = Effect2.pipe('f', EffectString.repeat(40));
          const version = developmentBuildVersion('4.0.0-beta.30', sourceCommit);
          const installRoot = path.join(root, 'install');
          const binRoot = path.join(root, 'bin');
          const releaseRoot = path.join(installRoot, 'versions', version);
          const executableName = baseSystem.platform === 'win32' ? 'threadnote.exe' : 'threadnote';
          yield* writeDevelopmentReleaseFixture(
            fs,
            path,
            releaseRoot,
            version,
            sourceCommit,
            executableName,
            'reusable executable bytes',
          );
          const testSystem = SystemInfo.of({
            ...baseSystem,
            environment: () => ({
              ...baseSystem.environment(),
              THREADNOTE_BIN_DIR: binRoot,
              THREADNOTE_INSTALL_ROOT: installRoot,
            }),
          });
          const commandExecutor = versionCommandExecutor(version);
          yield* readDevelopmentReleaseEvidence(releaseRoot, sourceCommit).pipe(
            Effect.provideService(CommandExecutor, commandExecutor),
            Effect.provideService(SystemInfo, testSystem),
          );
          // Models a concurrent prune after the optimistic reuse decision but
          // before this installer acquires the mutation lock.
          yield* fs.remove(releaseRoot, {force: true, recursive: true});
          const failure = yield* activateLocalStandaloneRelease({
            canonicalInstallRoot: yield* fs.realPath(installRoot),
            canonicalVersionsRoot: yield* fs.realPath(path.join(installRoot, 'versions')),
            commit: sourceCommit,
            executableName,
            releaseRoot,
            reused: true,
            sourceCheckoutId: Effect2.pipe('a', EffectString.repeat(64)),
            stagedRoot: Option.none(),
            ownershipAuthorization: undefined,
            terminateSuperseded: false,
            threadnoteHome: path.join(root, 'home'),
            version,
          }).pipe(
            Effect.provideService(CommandExecutor, commandExecutor),
            Effect.provideService(SystemInfo, testSystem),
            Effect.flip,
          );
          return {
            activePointerExists: yield* fs.exists(path.join(installRoot, 'active-release.json')),
            binRootExists: yield* fs.exists(binRoot),
            failure: String(failure),
          };
        }),
      ).pipe(provideTestLayer(ApplicationLayer));

      expect(result.failure).toContain('not reusable');
      expect(result.activePointerExists).toBe(false);
      expect(result.binRootExists).toBe(false);
    }),
  );

  effectIt.effect('reuses a valid same-version release that wins while another stage waits for the lock', () =>
    Effect.gen(function* () {
      const result = yield* Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const baseSystem = yield* SystemInfo;
          const root = yield* fs.makeTempDirectoryScoped({prefix: 'threadnote-development-concurrent-stage-'});
          const sourceCommit = Effect2.pipe('2', EffectString.repeat(40));
          const version = developmentBuildVersion('4.0.0-beta.30', sourceCommit);
          const installRoot = path.join(root, 'install');
          const releaseRoot = path.join(installRoot, 'versions', version);
          const stagedRoot = path.join(installRoot, 'versions', `.${version}.fixture.staging`);
          const executableName = baseSystem.platform === 'win32' ? 'threadnote.exe' : 'threadnote';
          yield* writeDevelopmentReleaseFixture(
            fs,
            path,
            releaseRoot,
            version,
            sourceCommit,
            executableName,
            'concurrent-winner',
          );
          yield* writeDevelopmentReleaseFixture(
            fs,
            path,
            stagedRoot,
            version,
            sourceCommit,
            executableName,
            'waiting-stage',
          );
          const testSystem = SystemInfo.of({
            ...baseSystem,
            environment: () => ({
              ...baseSystem.environment(),
              THREADNOTE_BIN_DIR: path.join(root, 'bin'),
              THREADNOTE_INSTALL_ROOT: installRoot,
            }),
          });
          const installed = yield* activateLocalStandaloneRelease({
            canonicalInstallRoot: yield* fs.realPath(installRoot),
            canonicalVersionsRoot: yield* fs.realPath(path.join(installRoot, 'versions')),
            commit: sourceCommit,
            executableName,
            releaseRoot,
            reused: false,
            sourceCheckoutId: Effect2.pipe('a', EffectString.repeat(64)),
            stagedRoot: Option.some(stagedRoot),
            ownershipAuthorization: undefined,
            terminateSuperseded: false,
            threadnoteHome: path.join(root, 'home'),
            version,
          }).pipe(
            Effect.provideService(CommandExecutor, versionCommandExecutor(version)),
            Effect.provideService(SystemInfo, testSystem),
          );
          return {
            installed,
            releaseBytes: yield* fs.readFileString(path.join(releaseRoot, executableName)),
            stagedExists: yield* fs.exists(stagedRoot),
          };
        }),
      ).pipe(provideTestLayer(ApplicationLayer));

      expect(result.installed.reused).toBe(true);
      expect(result.releaseBytes).toBe('concurrent-winner\n');
      expect(result.stagedExists).toBe(false);
    }),
  );

  effectIt.effect.skipIf(process.platform === 'win32')(
    'repairs exact managed launcher modes and executes the CLI launcher before success',
    () =>
      Effect.gen(function* () {
        const result = yield* Effect.scoped(
          Effect.gen(function* () {
            const fs = yield* FileSystem.FileSystem;
            const path = yield* Path.Path;
            const baseSystem = yield* SystemInfo;
            const root = yield* fs.makeTempDirectoryScoped({prefix: 'threadnote-development-launcher-mode-'});
            const installRoot = path.join(root, 'install');
            const binRoot = path.join(root, 'bin');
            const sourceCommit = Effect2.pipe('8', EffectString.repeat(40));
            const version = developmentBuildVersion('4.0.0-beta.30', sourceCommit);
            const releaseRoot = path.join(installRoot, 'versions', version);
            yield* writeDevelopmentReleaseFixture(
              fs,
              path,
              releaseRoot,
              version,
              sourceCommit,
              'threadnote',
              'launcher-mode-release',
            );
            const testSystem = SystemInfo.of({
              ...baseSystem,
              environment: () => ({
                ...baseSystem.environment(),
                THREADNOTE_BIN_DIR: binRoot,
                THREADNOTE_INSTALL_ROOT: installRoot,
              }),
            });
            const [cliLauncher, mcpLauncher, cliBody, mcpBody] = yield* Effect.all([
              commandLauncherPath('cli'),
              commandLauncherPath('mcp'),
              renderCommandShim(releaseRoot, 'cli'),
              renderCommandShim(releaseRoot, 'mcp'),
            ]).pipe(Effect.provideService(SystemInfo, testSystem));
            yield* fs.makeDirectory(binRoot, {recursive: true});
            yield* fs.writeFileString(cliLauncher, cliBody, {mode: 0o644});
            yield* fs.writeFileString(mcpLauncher, mcpBody, {mode: 0o777});
            yield* fs.chmod(cliLauncher, 0o644);
            yield* fs.chmod(mcpLauncher, 0o777);
            const invocations: Array<{readonly arguments: readonly string[]; readonly executable: string}> = [];
            const executor = CommandExecutor.of({
              execute: (executable, arguments_) => {
                invocations.push({arguments: arguments_, executable});
                return Effect.succeed({
                  exitCode: 0,
                  stderr: '',
                  stdout:
                    arguments_[0] === 'doctor'
                      ? 'Running Threadnote doctor checks.\nSummary: 0 failure(s), 0 warning(s)\n'
                      : `threadnote v${version}\n`,
                });
              },
              executeStreaming: () => Effect.die(TestError.make({message: 'Unexpected streaming command'})),
            });
            const installed = yield* activateLocalStandaloneRelease({
              canonicalInstallRoot: yield* fs.realPath(installRoot),
              canonicalVersionsRoot: yield* fs.realPath(path.join(installRoot, 'versions')),
              commit: sourceCommit,
              executableName: 'threadnote',
              releaseRoot,
              reused: true,
              sourceCheckoutId: Effect2.pipe('a', EffectString.repeat(64)),
              stagedRoot: Option.none(),
              ownershipAuthorization: undefined,
              terminateSuperseded: false,
              threadnoteHome: path.join(root, 'home'),
              version,
            }).pipe(Effect.provideService(CommandExecutor, executor), Effect.provideService(SystemInfo, testSystem));
            return {
              cliMode: (yield* fs.stat(cliLauncher)).mode & 0o777,
              installed,
              invocations,
              mcpMode: (yield* fs.stat(mcpLauncher)).mode & 0o777,
              cliLauncher,
            };
          }),
        ).pipe(provideTestLayer(ApplicationLayer));

        expect(result.installed.launchersVerified).toBe(true);
        expect(result.cliMode).toBe(0o755);
        expect(result.mcpMode).toBe(0o755);
        expect(result.invocations).toContainEqual({arguments: ['--version'], executable: result.cliLauncher});
        expect(
          EffectArray.some(
            result.invocations,
            invocation => EffectArray.join(invocation.arguments, ' ') === 'doctor --dry-run --strict',
          ),
        ).toBe(true);
        const integrationActivationIndex = Option.getOrElse(
          EffectArray.findFirstIndex(result.invocations, invocation =>
            invocation.arguments.includes('--activate-integrations'),
          ),
          () => -1,
        );
        const doctorIndex = Option.getOrElse(
          EffectArray.findFirstIndex(
            result.invocations,
            invocation => EffectArray.join(invocation.arguments, ' ') === 'doctor --dry-run --strict',
          ),
          () => -1,
        );
        expect(integrationActivationIndex).toBeGreaterThan(-1);
        expect(integrationActivationIndex).toBeLessThan(doctorIndex);
        expect(
          EffectArray.some(
            result.invocations,
            invocation =>
              invocation.arguments[0] === 'development-install-repair' &&
              !invocation.arguments.includes('--activate-integrations'),
          ),
        ).toBe(false);
      }),
  );

  effectIt.effect('stabilizes recall projections invalidated by a concurrent write during repair', () =>
    Effect.gen(function* () {
      const result = yield* Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const baseSystem = yield* SystemInfo;
          const root = yield* fs.makeTempDirectoryScoped({prefix: 'threadnote-development-doctor-repair-'});
          const installRoot = path.join(root, 'install');
          const sourceCommit = Effect2.pipe('6', EffectString.repeat(40));
          const version = developmentBuildVersion('4.0.0-beta.30', sourceCommit);
          const executableName = baseSystem.platform === 'win32' ? 'threadnote.exe' : 'threadnote';
          const releaseRoot = path.join(installRoot, 'versions', version);
          yield* writeDevelopmentReleaseFixture(
            fs,
            path,
            releaseRoot,
            version,
            sourceCommit,
            executableName,
            'doctor-repair-release',
          );
          const testSystem = SystemInfo.of({
            ...baseSystem,
            environment: () => ({
              ...baseSystem.environment(),
              THREADNOTE_BIN_DIR: path.join(root, 'bin'),
              THREADNOTE_INSTALL_ROOT: installRoot,
            }),
          });
          const invocations: Array<readonly string[]> = [];
          let repairObservedInstallationLock = false;
          let strictDoctorChecks = 0;
          const executor = CommandExecutor.of({
            execute: (_executable, arguments_) => {
              invocations.push([...arguments_]);
              if (arguments_[0] === 'doctor') {
                const strict = arguments_.includes('--strict');
                if (strict) strictDoctorChecks += 1;
                const failures = strict && strictDoctorChecks > 2 ? 0 : 2;
                return Effect.succeed({
                  exitCode: strict && failures > 0 ? 1 : 0,
                  stderr: '',
                  stdout:
                    'Running Threadnote doctor checks.\n' +
                    (failures > 0
                      ? 'FAIL lexical recall index: canonical documents changed; run `threadnote repair`\n' +
                        'FAIL vector recall index: unavailable until the lexical recall index is ready\n'
                      : '') +
                    `Summary: ${failures} failure(s), 1 warning(s)\n`,
                });
              }
              if (arguments_[0] === 'development-install-repair') {
                return fs.exists(path.join(installRoot, '.installation.lock')).pipe(
                  Effect.orDie,
                  Effect.map(exists => {
                    repairObservedInstallationLock = exists;
                    return {exitCode: 0, stderr: '', stdout: 'Repair complete.\n'};
                  }),
                );
              }
              return Effect.succeed({exitCode: 0, stderr: '', stdout: `threadnote v${version}\n`});
            },
            executeStreaming: () => Effect.die(TestError.make({message: 'Unexpected streaming command'})),
          });
          const installed = yield* activateLocalStandaloneRelease({
            canonicalInstallRoot: yield* fs.realPath(installRoot),
            canonicalVersionsRoot: yield* fs.realPath(path.join(installRoot, 'versions')),
            commit: sourceCommit,
            executableName,
            releaseRoot,
            reused: true,
            sourceCheckoutId: Effect2.pipe('a', EffectString.repeat(64)),
            stagedRoot: Option.none(),
            ownershipAuthorization: undefined,
            terminateSuperseded: false,
            threadnoteHome: path.join(root, 'home'),
            version,
          }).pipe(Effect.provideService(CommandExecutor, executor), Effect.provideService(SystemInfo, testSystem));
          return {installed, invocations, repairObservedInstallationLock, strictDoctorChecks};
        }),
      ).pipe(provideTestLayer(ApplicationLayer));

      expect(result.installed.doctorVerified).toBe(true);
      expect(result.repairObservedInstallationLock).toBe(true);
      expect(result.strictDoctorChecks).toBe(3);
      expect(
        EffectArray.filter(
          result.invocations,
          invocation =>
            invocation[0] === 'development-install-repair' && !invocation.includes('--activate-integrations'),
        ),
      ).toEqual([
        ['development-install-repair', '--expected-version', result.installed.version],
        ['development-install-repair', '--expected-version', result.installed.version],
      ]);
      expect(EffectArray.filter(result.invocations, invocation => invocation[0] === 'doctor').at(-1)).toEqual([
        'doctor',
        '--dry-run',
        '--strict',
      ]);
    }),
  );

  const activationFailures = ['unhealthy repair', 'invalid graph metadata', 'newer graph schema'] as const;
  effectIt.effect.each(activationFailures)('preserves runtime ownership after %s', scenario =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const baseSystem = yield* SystemInfo;
        const root = yield* fs.makeTempDirectoryScoped({prefix: 'threadnote-development-doctor-committed-'});
        const installRoot = path.join(root, 'install');
        const binRoot = path.join(root, 'bin');
        const threadnoteHome = path.join(root, 'home');
        const sourceCommit = Effect2.pipe('d', EffectString.repeat(40));
        const priorCommit = Effect2.pipe('e', EffectString.repeat(40));
        const version = developmentBuildVersion('4.0.0-beta.30', sourceCommit);
        const priorVersion = developmentBuildVersion('4.0.0-beta.29', priorCommit);
        const releaseRoot = path.join(installRoot, 'versions', version);
        const priorReleaseRoot = path.join(installRoot, 'versions', priorVersion);
        const executableName = baseSystem.platform === 'win32' ? 'threadnote.exe' : 'threadnote';
        yield* writeDevelopmentReleaseFixture(
          fs,
          path,
          releaseRoot,
          version,
          sourceCommit,
          executableName,
          'failed-doctor-release',
        );
        yield* writeDevelopmentReleaseFixture(
          fs,
          path,
          priorReleaseRoot,
          priorVersion,
          priorCommit,
          executableName,
          'prior-doctor-release',
        );
        const activePointerPath = path.join(installRoot, 'active-release.json');
        const ownerPath = path.join(installRoot, 'development-runtime-owner.json');
        const priorPointer = `${JSON.stringify({releaseRoot: priorReleaseRoot, version: priorVersion})}\n`;
        const priorOwner = `${JSON.stringify({
          schemaVersion: 2,
          ownershipRevision: Effect2.pipe('c', EffectString.repeat(32)),
          sourceCheckoutId: Effect2.pipe('b', EffectString.repeat(64)),
          version: priorVersion,
        })}\n`;
        yield* fs.writeFileString(activePointerPath, priorPointer, {mode: 0o600});
        yield* fs.writeFileString(ownerPath, priorOwner, {mode: 0o600});
        const testSystem = SystemInfo.of({
          ...baseSystem,
          environment: () => ({
            ...baseSystem.environment(),
            THREADNOTE_BIN_DIR: binRoot,
            THREADNOTE_HOME: threadnoteHome,
            THREADNOTE_INSTALL_ROOT: installRoot,
          }),
        });
        const codex = yield* writeCodexActivationFixture(threadnoteHome, path.join(root, 'codex'), priorVersion).pipe(
          Effect.provideService(SystemInfo, testSystem),
        );
        const graphDatabase =
          scenario !== 'unhealthy repair'
            ? path.join(
                codeGraphRepositoryRoot(path, threadnoteHome, Effect2.pipe('a', EffectString.repeat(64))),
                `graph-v${CODE_GRAPH_SCHEMA_VERSION}.sqlite`,
              )
            : undefined;
        let graphDigest: string | undefined;
        if (graphDatabase !== undefined) {
          const revision =
            scenario === 'newer graph schema' ? String(CODE_GRAPH_PERSISTENT_SCHEMA_CURRENT_REVISION + 1) : 'invalid';
          yield* fs.makeDirectory(path.dirname(graphDatabase), {recursive: true});
          yield* Effect.acquireUseRelease(
            Effect.sync(() => new Database(graphDatabase)),
            database =>
              Effect.sync(() => {
                database.exec(SCHEMA_METADATA_TABLE_SQL);
                database
                  .prepare(
                    "INSERT INTO schema_metadata (key, value) VALUES ('persistent_extension_schema_revision', ?)",
                  )
                  .run(revision);
              }),
            database => Effect.sync(() => database.close()),
          );
          graphDigest = yield* sha256FileHex(graphDatabase);
        }
        const [cliLauncher, mcpLauncher, priorCli, priorMcp, activeCli, activeMcp] = yield* Effect.all([
          commandLauncherPath('cli'),
          commandLauncherPath('mcp'),
          renderCommandShim(priorReleaseRoot, 'cli'),
          renderCommandShim(priorReleaseRoot, 'mcp'),
          renderCommandShim(releaseRoot, 'cli'),
          renderCommandShim(releaseRoot, 'mcp'),
        ]).pipe(Effect.provideService(SystemInfo, testSystem));
        yield* fs.makeDirectory(binRoot, {recursive: true});
        yield* fs.writeFileString(cliLauncher, priorCli, {mode: 0o755});
        yield* fs.writeFileString(mcpLauncher, priorMcp, {mode: 0o755});
        const ownershipAuthorization = yield* prepareDevelopmentRuntimeOwnershipAuthorization(
          installRoot,
          Effect2.pipe('a', EffectString.repeat(64)),
          true,
        ).pipe(Effect.provideService(SystemInfo, testSystem));
        const invocations: Array<readonly string[]> = [];
        const executor = CommandExecutor.of({
          execute: (_executable, arguments_) => {
            invocations.push([...arguments_]);
            if (arguments_[0] === 'doctor') {
              const strict = arguments_.includes('--strict');
              return Effect.succeed({
                exitCode: strict ? 1 : 0,
                stderr: '',
                stdout: 'Running Threadnote doctor checks.\nSummary: 1 failure(s), 0 warning(s)\n',
              });
            }
            return Effect.succeed({exitCode: 0, stderr: '', stdout: `threadnote v${version}\n`});
          },
          executeStreaming: () => Effect.die(TestError.make({message: 'Unexpected streaming command'})),
        });
        const failure = yield* activateLocalStandaloneRelease({
          canonicalInstallRoot: yield* fs.realPath(installRoot),
          canonicalVersionsRoot: yield* fs.realPath(path.join(installRoot, 'versions')),
          commit: sourceCommit,
          executableName,
          ownershipAuthorization,
          releaseRoot,
          reused: true,
          sourceCheckoutId: Effect2.pipe('a', EffectString.repeat(64)),
          stagedRoot: Option.none(),
          terminateSuperseded: true,
          threadnoteHome,
          version,
        }).pipe(
          Effect.provideService(CommandExecutor, executor),
          Effect.provideService(SystemInfo, testSystem),
          Effect.flip,
        );
        expect(yield* fs.readFileString(codex.file)).toBe(codex.content);

        if (scenario === 'newer graph schema' && graphDatabase !== undefined) {
          expect(String(failure)).toContain('newer Threadnote runtime');
          expect(yield* fs.readFileString(activePointerPath)).toBe(priorPointer);
          expect(yield* fs.readFileString(ownerPath)).toBe(priorOwner);
          expect(yield* fs.readFileString(cliLauncher)).toBe(priorCli);
          expect(yield* fs.readFileString(mcpLauncher)).toBe(priorMcp);
          expect(yield* sha256FileHex(graphDatabase)).toBe(graphDigest);
          expect(invocations).toEqual([['--version']]);
          return;
        }
        expect(String(failure)).toContain('exact-HEAD development release is active');
        expect(JSON.parse(yield* fs.readFileString(activePointerPath))).toEqual({
          releaseRoot: yield* fs.realPath(releaseRoot),
          version,
        });
        expect(JSON.parse(yield* fs.readFileString(ownerPath))).toEqual({
          ownershipRevision: expect.any(String),
          schemaVersion: 2,
          sourceCheckoutId: Effect2.pipe('a', EffectString.repeat(64)),
          version,
        });
        expect(yield* fs.readFileString(cliLauncher)).toBe(activeCli);
        expect(yield* fs.readFileString(mcpLauncher)).toBe(activeMcp);
        expect(yield* fs.readFileString(cliLauncher)).not.toBe(priorCli);
        expect(yield* fs.readFileString(mcpLauncher)).not.toBe(priorMcp);
        expect(yield* fs.exists(releaseRoot)).toBe(true);
        expect(yield* fs.exists(priorReleaseRoot)).toBe(true);
        expect(invocations).toContainEqual(['development-install-repair', '--expected-version', version]);
      }),
    ).pipe(provideTestLayer(ApplicationLayer)),
  );

  effectIt.effect.skipIf(process.platform === 'win32')(
    'executes the real POSIX CLI launcher before reporting success',
    () =>
      Effect.gen(function* () {
        const result = yield* Effect.scoped(
          Effect.gen(function* () {
            const fs = yield* FileSystem.FileSystem;
            const path = yield* Path.Path;
            const baseSystem = yield* SystemInfo;
            const root = yield* fs.makeTempDirectoryScoped({prefix: 'threadnote-development-real-launcher-'});
            const installRoot = path.join(root, 'install');
            const binRoot = path.join(root, 'bin');
            const sourceCommit = Effect2.pipe('4', EffectString.repeat(40));
            const version = developmentBuildVersion('4.0.0-beta.30', sourceCommit);
            const releaseRoot = path.join(installRoot, 'versions', version);
            yield* writeDevelopmentReleaseFixture(
              fs,
              path,
              releaseRoot,
              version,
              sourceCommit,
              'threadnote',
              'placeholder',
            );
            const executable = path.join(releaseRoot, 'threadnote');
            yield* fs.writeFileString(
              executable,
              EffectArray.join(
                [
                  '#!/bin/sh',
                  'if [ "$1" = "doctor" ]; then',
                  "  printf '%s\\n' 'Running Threadnote doctor checks.' 'Summary: 0 failure(s), 0 warning(s)'",
                  'elif [ "$1" = "development-install-repair" ] && [ "$2" = "--activate-integrations" ]; then',
                  '  exit 0',
                  'elif [ "$1" = "--version" ]; then',
                  `  printf '%s\\n' 'threadnote v${version}'`,
                  'else',
                  '  exit 64',
                  'fi',
                  '',
                ],
                '\n',
              ),
              {mode: 0o755},
            );
            yield* fs.chmod(executable, 0o755);
            yield* refreshDevelopmentReceipt(fs, path, releaseRoot, version, sourceCommit, 'threadnote');
            const testSystem = SystemInfo.of({
              ...baseSystem,
              environment: () => ({
                ...baseSystem.environment(),
                THREADNOTE_BIN_DIR: binRoot,
                THREADNOTE_INSTALL_ROOT: installRoot,
              }),
            });
            const installed = yield* activateLocalStandaloneRelease({
              canonicalInstallRoot: yield* fs.realPath(installRoot),
              canonicalVersionsRoot: yield* fs.realPath(path.join(installRoot, 'versions')),
              commit: sourceCommit,
              executableName: 'threadnote',
              releaseRoot,
              reused: true,
              sourceCheckoutId: Effect2.pipe('a', EffectString.repeat(64)),
              stagedRoot: Option.none(),
              ownershipAuthorization: undefined,
              terminateSuperseded: false,
              threadnoteHome: path.join(root, 'home'),
              version,
            }).pipe(Effect.provideService(SystemInfo, testSystem));
            const launcher = yield* commandLauncherPath('cli').pipe(Effect.provideService(SystemInfo, testSystem));
            const versionResult = yield* runCommandEffect(launcher, ['--version']).pipe(
              Effect.provideService(SystemInfo, testSystem),
            );
            return {installed, launcherMode: (yield* fs.stat(launcher)).mode & 0o777, versionResult};
          }),
        ).pipe(provideTestLayer(ApplicationLayer), TestClock.withLive);

        expect(result.installed.launchersVerified).toBe(true);
        expect(result.launcherMode).toBe(0o755);
        expect(Effect2.pipe(result.versionResult.stdout, EffectString.trim)).toBe(
          `threadnote v${result.installed.version}`,
        );
      }),
  );

  effectIt.effect('retires the old MCP runtime below a preserved stable broker when requested', () =>
    Effect.gen(function* () {
      const result = yield* Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const baseSystem = yield* SystemInfo;
          const root = yield* fs.makeTempDirectoryScoped({prefix: 'threadnote-development-preserved-session-'});
          const installRoot = path.join(root, 'install');
          const binRoot = path.join(root, 'bin');
          const sourceCommit = Effect2.pipe('7', EffectString.repeat(40));
          const version = developmentBuildVersion('4.0.0-beta.30', sourceCommit);
          const supersededVersion = '4.0.0-beta.29';
          const releaseRoot = path.join(installRoot, 'versions', version);
          const executableName = baseSystem.platform === 'win32' ? 'threadnote.exe' : 'threadnote';
          yield* writeDevelopmentReleaseFixture(
            fs,
            path,
            releaseRoot,
            version,
            sourceCommit,
            executableName,
            'preserved-session-release',
          );
          const leases = [
            {
              processId: 45_001,
              processStartIdentity: 'broker-process',
              retirementPolicy: 'preserve-session',
            },
            {
              parentProcessId: 45_001,
              processId: 45_002,
              processStartIdentity: 'mcp-process',
              retirementPolicy: 'terminate',
            },
            {
              parentProcessId: 45_002,
              processId: 45_003,
              processStartIdentity: 'worker-process',
              retirementPolicy: 'terminate',
            },
            {
              processId: 45_004,
              processStartIdentity: 'cli-process',
              retirementPolicy: 'terminate',
            },
          ] as const;
          const leasesRoot = path.join(installRoot, 'leases', supersededVersion);
          yield* fs.makeDirectory(leasesRoot, {recursive: true});
          for (const lease of leases) {
            yield* fs.writeFileString(
              path.join(leasesRoot, `${lease.processId}.json`),
              `${JSON.stringify({
                ...lease,
                startedAt: '2026-08-02T08:00:00.000Z',
                token: `lease-${lease.processId}`,
                version: supersededVersion,
              })}\n`,
            );
          }
          const identities = new Map<number, string>(
            EffectArray.map(leases, lease => [lease.processId, lease.processStartIdentity]),
          );
          const running = new Set<number>(EffectArray.map(leases, lease => lease.processId));
          const signals: Array<readonly [number, NodeJS.Signals]> = [];
          let terminationRequested = false;
          const testSystem = SystemInfo.of({
            ...baseSystem,
            environment: () => ({
              ...baseSystem.environment(),
              THREADNOTE_BIN_DIR: binRoot,
              THREADNOTE_INSTALL_ROOT: installRoot,
            }),
            isProcessRunning: processId => running.has(processId),
            processId: 99_999,
            processStartIdentity: processId => Effect.succeed(identities.get(processId)),
            signalProcess: (processId, signal) => {
              if (!terminationRequested) {
                throw TestError.make({message: 'Installer must not signal processes without --terminate-superseded'});
              }
              signals.push([processId, signal]);
              running.delete(processId);
            },
          });
          const activation = {
            canonicalInstallRoot: yield* fs.realPath(installRoot),
            canonicalVersionsRoot: yield* fs.realPath(path.join(installRoot, 'versions')),
            commit: sourceCommit,
            executableName,
            releaseRoot,
            reused: true,
            sourceCheckoutId: Effect2.pipe('a', EffectString.repeat(64)),
            stagedRoot: Option.none(),
            ownershipAuthorization: undefined,
            terminateSuperseded: false,
            threadnoteHome: path.join(root, 'home'),
            version,
          } as const;
          const fixture = yield* writeCodexActivationFixture(
            activation.threadnoteHome,
            path.join(root, 'codex'),
            supersededVersion,
          ).pipe(Effect.provideService(SystemInfo, testSystem));
          const systemCommands = yield* CommandExecutor;
          const versionCommands = versionCommandExecutor(version);
          const observedCodexLock: boolean[] = [];
          const executor = CommandExecutor.of({
            ...versionCommands,
            execute: (command, args, options) =>
              ['/bin/ls', '/bin/cp', 'getfacl'].includes(command) || options?.env?.THREADNOTE_CODEX_METADATA_SOURCE
                ? Effect.gen(function* () {
                    observedCodexLock.push(
                      yield* fs.exists(path.join(installRoot, '.installation.lock')).pipe(Effect.orDie),
                    );
                    return yield* systemCommands.execute(command, args, options);
                  })
                : versionCommands.execute(command, args, options),
          });
          const activate = (terminateSuperseded: boolean) =>
            activateLocalStandaloneRelease({...activation, terminateSuperseded}).pipe(
              Effect.provideService(CommandExecutor, executor),
              Effect.provideService(SystemInfo, testSystem),
            );
          const preserved = yield* activate(false);
          expect(yield* fs.readFileString(fixture.file)).toBe(
            EffectString.replace(supersededVersion, version)(fixture.content),
          );
          expect(observedCodexLock.length).toBeGreaterThan(0);
          expect(observedCodexLock).not.toContain(true);
          const unpinned = yield* writeCodexActivationFixture(
            activation.threadnoteHome,
            path.join(root, 'codex'),
            supersededVersion,
            false,
          ).pipe(Effect.provideService(SystemInfo, testSystem));
          terminationRequested = true;
          const cleaned = yield* activate(true);
          expect(yield* fs.readFileString(unpinned.file)).toBe(unpinned.content);
          return {cleaned, preserved, running, signals};
        }),
      ).pipe(provideTestLayer(ApplicationLayer));

      expect(result.preserved).toMatchObject({
        codexMcpRefresh: {configuration: 'saved', refresh: 'pending', release: result.preserved.version},
        cleanupComplete: false,
        cleanupIssues: [],
        preservedMcpSessionProcesses: 1,
        remainingSupersededProcesses: 3,
        terminatedSupersededProcesses: 0,
      });
      expect(result.signals).toEqual([
        [45_002, 'SIGTERM'],
        [45_004, 'SIGTERM'],
        [45_003, 'SIGTERM'],
      ]);
      expect(result.cleaned).toMatchObject({
        codexMcpRefresh: {configuration: 'deferred', refresh: 'pending'},
        cleanupComplete: true,
        cleanupIssues: [],
        preservedMcpSessionProcesses: 1,
        remainingSupersededProcesses: 0,
        terminatedSupersededProcesses: 3,
      });
      expect([...result.running]).toEqual([45_001]);
    }),
  );

  effectIt.effect('restores obsolete owned helpers and the prior activation when launcher verification fails', () =>
    Effect.gen(function* () {
      const result = yield* Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const baseSystem = yield* SystemInfo;
          const root = yield* fs.makeTempDirectoryScoped({prefix: 'threadnote-development-rollback-'});
          const sourceCommit = Effect2.pipe('3', EffectString.repeat(40));
          const version = developmentBuildVersion('4.0.0-beta.30', sourceCommit);
          const installRoot = path.join(root, 'install');
          const binRoot = path.join(root, 'bin');
          const releaseRoot = path.join(installRoot, 'versions', version);
          const priorVersion = '4.0.0-beta.29';
          const priorReleaseRoot = path.join(installRoot, 'versions', priorVersion);
          const executableName = baseSystem.platform === 'win32' ? 'threadnote.exe' : 'threadnote';
          yield* writeDevelopmentReleaseFixture(
            fs,
            path,
            releaseRoot,
            version,
            sourceCommit,
            executableName,
            'new-release',
          );
          yield* fs.makeDirectory(priorReleaseRoot, {recursive: true});
          const priorPointer = `${JSON.stringify({releaseRoot: priorReleaseRoot, version: priorVersion})}\n`;
          yield* fs.writeFileString(path.join(installRoot, 'active-release.json'), priorPointer);
          const testSystem = SystemInfo.of({
            ...baseSystem,
            environment: () => ({
              ...baseSystem.environment(),
              DOCKER_CONFIG: path.join(root, 'docker'),
              THREADNOTE_BIN_DIR: binRoot,
              THREADNOTE_HOME: path.join(root, 'home'),
              THREADNOTE_INSTALL_ROOT: installRoot,
            }),
          });
          const setup = Effect.gen(function* () {
            const cliLauncher = yield* commandLauncherPath('cli');
            const mcpLauncher = yield* commandLauncherPath('mcp');
            const obsoleteLauncher = yield* commandLauncherPath('credential-auth0-m2m');
            const foreignLauncher = yield* commandLauncherPath('credential-registry-auth0-user');
            const linkedLauncher = yield* commandLauncherPath('credential-oauth-m2m');
            const priorCli = yield* renderCommandShim(priorReleaseRoot, 'cli');
            const priorObsolete = yield* renderCommandShim(priorReleaseRoot, 'credential-auth0-m2m');
            yield* fs.makeDirectory(binRoot, {recursive: true});
            yield* fs.writeFileString(cliLauncher, priorCli, {mode: 0o755});
            yield* fs.writeFileString(mcpLauncher, 'unmanaged launcher\n', {mode: 0o755});
            yield* fs.writeFileString(obsoleteLauncher, priorObsolete, {mode: 0o744});
            yield* fs.writeFileString(foreignLauncher, 'user owned launcher\n', {mode: 0o755});
            yield* fs.symlink(cliLauncher, linkedLauncher);
            return {
              cliLauncher,
              mcpLauncher,
              obsoleteLauncher,
              foreignLauncher,
              linkedLauncher,
              priorCli,
              priorObsolete,
            };
          }).pipe(Effect.provideService(SystemInfo, testSystem));
          const launchers = yield* setup;
          const failure = yield* activateLocalStandaloneRelease({
            canonicalInstallRoot: yield* fs.realPath(installRoot),
            canonicalVersionsRoot: yield* fs.realPath(path.join(installRoot, 'versions')),
            commit: sourceCommit,
            executableName,
            releaseRoot,
            reused: true,
            sourceCheckoutId: Effect2.pipe('a', EffectString.repeat(64)),
            stagedRoot: Option.none(),
            ownershipAuthorization: undefined,
            terminateSuperseded: false,
            threadnoteHome: path.join(root, 'home'),
            version,
          }).pipe(
            Effect.provideService(CommandExecutor, versionCommandExecutor(version)),
            Effect.provideService(SystemInfo, testSystem),
            Effect.flip,
          );
          return {
            activePointer: yield* fs.readFileString(path.join(installRoot, 'active-release.json')),
            cli: yield* fs.readFileString(launchers.cliLauncher),
            failure: String(failure),
            mcp: yield* fs.readFileString(launchers.mcpLauncher),
            obsolete: yield* fs.readFileString(launchers.obsoleteLauncher),
            obsoleteMode: (yield* fs.stat(launchers.obsoleteLauncher)).mode & 0o777,
            foreign: yield* fs.readFileString(launchers.foreignLauncher),
            linked: yield* fs.readLink(launchers.linkedLauncher),
            priorCli: launchers.priorCli,
            priorObsolete: launchers.priorObsolete,
            cliLauncher: launchers.cliLauncher,
            priorPointer,
          };
        }),
      ).pipe(provideTestLayer(ApplicationLayer));

      expect(result.failure).toContain('managed mcp posix launcher did not activate');
      expect(result.activePointer).toBe(result.priorPointer);
      expect(result.cli).toBe(result.priorCli);
      expect(result.mcp).toBe('unmanaged launcher\n');
      expect(result.obsolete).toBe(result.priorObsolete);
      if (process.platform !== 'win32') expect(result.obsoleteMode).toBe(0o744);
      expect(result.foreign).toBe('user owned launcher\n');
      expect(result.linked).toBe(result.cliLauncher);
    }),
  );

  effectIt.effect('attempts every rollback restore and surfaces multiple independent restore failures', () =>
    Effect.gen(function* () {
      const result = yield* Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const baseSystem = yield* SystemInfo;
          const root = yield* fs.makeTempDirectoryScoped({prefix: 'threadnote-development-rollback-aggregate-'});
          const sourceCommit = Effect2.pipe('5', EffectString.repeat(40));
          const version = developmentBuildVersion('4.0.0-beta.30', sourceCommit);
          const installRoot = path.join(root, 'install');
          const binRoot = path.join(root, 'bin');
          const releaseRoot = path.join(installRoot, 'versions', version);
          const priorVersion = '4.0.0-beta.29';
          const priorReleaseRoot = path.join(installRoot, 'versions', priorVersion);
          const executableName = baseSystem.platform === 'win32' ? 'threadnote.exe' : 'threadnote';
          yield* writeDevelopmentReleaseFixture(
            fs,
            path,
            releaseRoot,
            version,
            sourceCommit,
            executableName,
            'aggregate-rollback-release',
          );
          yield* fs.makeDirectory(priorReleaseRoot, {recursive: true});
          const activePointer = path.join(installRoot, 'active-release.json');
          const priorPointer = `${JSON.stringify({releaseRoot: priorReleaseRoot, version: priorVersion})}\n`;
          yield* fs.writeFileString(activePointer, priorPointer, {mode: 0o600});
          const testSystem = SystemInfo.of({
            ...baseSystem,
            environment: () => ({
              ...baseSystem.environment(),
              DOCKER_CONFIG: path.join(root, 'docker'),
              THREADNOTE_BIN_DIR: binRoot,
              THREADNOTE_HOME: path.join(root, 'home'),
              THREADNOTE_INSTALL_ROOT: installRoot,
            }),
          });
          const [cliLauncher, mcpLauncher, obsoleteLauncher, priorCli, priorObsolete] = yield* Effect.all([
            commandLauncherPath('cli'),
            commandLauncherPath('mcp'),
            commandLauncherPath('credential-auth0-m2m'),
            renderCommandShim(priorReleaseRoot, 'cli'),
            renderCommandShim(priorReleaseRoot, 'credential-auth0-m2m'),
          ]).pipe(Effect.provideService(SystemInfo, testSystem));
          yield* fs.makeDirectory(binRoot, {recursive: true});
          yield* fs.writeFileString(cliLauncher, priorCli, {mode: 0o755});
          yield* fs.writeFileString(mcpLauncher, 'unmanaged launcher\n', {mode: 0o755});
          yield* fs.writeFileString(obsoleteLauncher, priorObsolete, {mode: 0o755});
          const rollbackAttempts: string[] = [];
          const failingFileSystem = FileSystem.FileSystem.of({
            ...fs,
            rename: (source, target) => {
              if (Effect2.pipe(source, EffectString.endsWith('.rollback'))) {
                rollbackAttempts.push(target);
                if (target === cliLauncher || target === obsoleteLauncher) {
                  return fs.rename(path.join(root, `injected-missing-${path.basename(target)}`), target);
                }
              }
              return fs.rename(source, target);
            },
          });
          const failure = yield* activateLocalStandaloneRelease({
            canonicalInstallRoot: yield* fs.realPath(installRoot),
            canonicalVersionsRoot: yield* fs.realPath(path.join(installRoot, 'versions')),
            commit: sourceCommit,
            executableName,
            releaseRoot,
            reused: true,
            sourceCheckoutId: Effect2.pipe('a', EffectString.repeat(64)),
            stagedRoot: Option.none(),
            ownershipAuthorization: undefined,
            terminateSuperseded: false,
            threadnoteHome: path.join(root, 'home'),
            version,
          }).pipe(
            Effect.provideService(CommandExecutor, versionCommandExecutor(version)),
            Effect.provideService(FileSystem.FileSystem, failingFileSystem),
            Effect.provideService(SystemInfo, testSystem),
            Effect.flip,
          );
          return {
            activePointer: yield* fs.readFileString(activePointer),
            errorMessages: nestedErrorMessages(failure),
            failure: String(failure),
            rollbackAttempts,
          };
        }),
      ).pipe(provideTestLayer(ApplicationLayer));

      expect(result.failure).toContain('rollback was incomplete');
      expect(result.rollbackAttempts).toHaveLength(3);
      expect(
        EffectArray.filter(
          result.errorMessages,
          (message, index) =>
            index in result.errorMessages && Effect2.pipe(message, EffectString.startsWith('Could not restore the')),
        ),
      ).toHaveLength(2);
      expect(result.activePointer).toContain('4.0.0-beta.29');
    }),
  );

  effectIt.effect('keeps a valid activation active while reporting independent cleanup failures', () =>
    Effect.gen(function* () {
      const result = yield* Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const baseSystem = yield* SystemInfo;
          const root = yield* fs.makeTempDirectoryScoped({prefix: 'threadnote-development-cleanup-failures-'});
          const sourceCommit = Effect2.pipe('6', EffectString.repeat(40));
          const version = developmentBuildVersion('4.0.0-beta.30', sourceCommit);
          const installRoot = path.join(root, 'install');
          const binRoot = path.join(root, 'bin');
          const releaseRoot = path.join(installRoot, 'versions', version);
          const stagedRoot = path.join(installRoot, 'versions', `.${version}.fixture.staging`);
          const leasesRoot = path.join(installRoot, 'leases');
          const executableName = baseSystem.platform === 'win32' ? 'threadnote.exe' : 'threadnote';
          yield* writeDevelopmentReleaseFixture(
            fs,
            path,
            releaseRoot,
            version,
            sourceCommit,
            executableName,
            'cleanup-active-release',
          );
          yield* writeDevelopmentReleaseFixture(
            fs,
            path,
            stagedRoot,
            version,
            sourceCommit,
            executableName,
            'cleanup-disposable-stage',
          );
          yield* fs.makeDirectory(leasesRoot, {recursive: true});
          const testSystem = SystemInfo.of({
            ...baseSystem,
            environment: () => ({
              ...baseSystem.environment(),
              THREADNOTE_BIN_DIR: binRoot,
              THREADNOTE_INSTALL_ROOT: installRoot,
            }),
          });
          const missing = path.join(root, 'injected-missing-path');
          const failingFileSystem = FileSystem.FileSystem.of({
            ...fs,
            readDirectory: directory =>
              directory === leasesRoot ? fs.readDirectory(missing) : fs.readDirectory(directory),
            remove: (target, options) =>
              target === stagedRoot ? fs.rename(missing, path.join(root, 'never-created')) : fs.remove(target, options),
          });
          const installed = yield* activateLocalStandaloneRelease({
            canonicalInstallRoot: yield* fs.realPath(installRoot),
            canonicalVersionsRoot: yield* fs.realPath(path.join(installRoot, 'versions')),
            commit: sourceCommit,
            executableName,
            releaseRoot,
            reused: false,
            sourceCheckoutId: Effect2.pipe('a', EffectString.repeat(64)),
            stagedRoot: Option.some(stagedRoot),
            ownershipAuthorization: undefined,
            terminateSuperseded: false,
            threadnoteHome: path.join(root, 'home'),
            version,
          }).pipe(
            Effect.provideService(CommandExecutor, versionCommandExecutor(version)),
            Effect.provideService(FileSystem.FileSystem, failingFileSystem),
            Effect.provideService(SystemInfo, testSystem),
          );
          return {
            activePointer: yield* Schema.decodeUnknownEffect(activeReleasePointerSchema)(
              JSON.parse(yield* fs.readFileString(path.join(installRoot, 'active-release.json'))),
            ),
            installed,
            stagedExists: yield* fs.exists(stagedRoot),
          };
        }),
      ).pipe(provideTestLayer(ApplicationLayer));

      expect(result.installed).toMatchObject({
        active: true,
        cleanupComplete: false,
        cleanupIssues: ['process-inspection', 'release-pruning', 'staging-removal'],
        doctorVerified: true,
        launchersVerified: true,
      });
      expect(result.activePointer.version).toBe(result.installed.version);
      expect(result.stagedExists).toBe(true);
    }),
  );

  effectIt.effect('removes a disposable staging directory when pre-activation validation fails', () =>
    Effect.gen(function* () {
      const result = yield* Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const baseSystem = yield* SystemInfo;
          const root = yield* fs.makeTempDirectoryScoped({prefix: 'threadnote-development-stage-'});
          const sourceCommit = Effect2.pipe('c', EffectString.repeat(40));
          const version = developmentBuildVersion('4.0.0-beta.30', sourceCommit);
          const distributionRoot = path.join(root, 'dist');
          const versionsRoot = path.join(root, 'versions');
          const stagedRoot = path.join(versionsRoot, `.${version}.fixture.staging`);
          const executableName = baseSystem.platform === 'win32' ? 'threadnote.exe' : 'threadnote';
          yield* fs.makeDirectory(distributionRoot, {recursive: true});
          yield* fs.writeFileString(path.join(distributionRoot, executableName), 'built executable bytes\n');
          if (baseSystem.platform !== 'win32') {
            yield* fs.chmod(path.join(distributionRoot, executableName), 0o755);
          }
          yield* fs.writeFileString(
            path.join(distributionRoot, 'release.json'),
            `${JSON.stringify({executable: executableName, runtime: 'bun-test', target: TEST_TARGET, version})}\n`,
          );
          const payloadManifest = yield* collectDevelopmentPayloadManifest(distributionRoot);
          const receipt = validReceipt(version, sourceCommit, {
            // A syntactically valid but intentionally wrong digest forces the
            // validation failure after the stage has been copied and written.
            executableSha256: Effect2.pipe('0', EffectString.repeat(64)),
            payloadManifest,
            payloadManifestSha256: yield* developmentPayloadManifestSha256(payloadManifest),
            releaseMetadataSha256: yield* sha256FileHex(path.join(distributionRoot, 'release.json')),
          });
          yield* fs.makeDirectory(versionsRoot, {recursive: true});
          const testSystem = SystemInfo.of({
            ...baseSystem,
            environment: () => ({...baseSystem.environment(), THREADNOTE_INSTALL_ROOT: path.join(root, 'install')}),
          });

          const failure = yield* stageAndValidateDevelopmentRelease({
            distributionRoot,
            executableName,
            expectedSourceCommit: sourceCommit,
            receipt,
            stagedRoot,
            versionsRoot,
          }).pipe(
            Effect.provideService(CommandExecutor, versionCommandExecutor(version)),
            Effect.provideService(SystemInfo, testSystem),
            Effect.flip,
          );
          return {failure: String(failure), stagedExists: yield* fs.exists(stagedRoot)};
        }),
      ).pipe(provideTestLayer(ApplicationLayer));

      expect(result.failure).toContain('failed validation before activation');
      expect(result.stagedExists).toBe(false);
    }),
  );
});

function validReceipt(
  version: string,
  sourceCommit: string,
  overrides: Partial<DevelopmentInstallReceiptV1> = {},
): DevelopmentInstallReceiptV1 {
  return {
    builtAt: '2026-08-02T08:00:00.000Z',
    dependencyInstallation: 'bun install --frozen-lockfile',
    executableSha256: Effect2.pipe('1', EffectString.repeat(64)),
    payloadManifest: [{mode: 0o644, path: 'release.json', sha256: Effect2.pipe('3', EffectString.repeat(64)), size: 1}],
    payloadManifestSha256: Effect2.pipe('4', EffectString.repeat(64)),
    releaseMetadataSha256: Effect2.pipe('2', EffectString.repeat(64)),
    runtime: 'bun-test',
    schemaVersion: DEVELOPMENT_INSTALL_RECEIPT_VERSION,
    sourceCommit,
    sourceDirty: false,
    sourceLockfileSha256: Effect2.pipe('5', EffectString.repeat(64)),
    sourcePackageManifestSha256: Effect2.pipe('6', EffectString.repeat(64)),
    target: TEST_TARGET,
    version,
    ...overrides,
  };
}

function versionCommandExecutor(version: string) {
  return CommandExecutor.of({
    execute: (_executable, arguments_) =>
      Effect.succeed({
        exitCode: 0,
        stderr: '',
        stdout:
          arguments_[0] === 'doctor'
            ? 'Running Threadnote doctor checks.\nSummary: 0 failure(s), 0 warning(s)\n'
            : `threadnote v${version}\n`,
      }),
    executeStreaming: () => Effect.die(TestError.make({message: 'Unexpected streaming command'})),
  });
}

function nestedErrorMessages(value: unknown): readonly string[] {
  if (EffectArray.isArray(value))
    return EffectArray.flatMap(value, (__effectFlatMapValue, __effectFlatMapIndex) =>
      __effectFlatMapIndex in value ? nestedErrorMessages(__effectFlatMapValue) : [],
    );
  if (value instanceof AggregateError) {
    return [
      value.message,
      ...EffectArray.flatMap(value.errors, (error, index) => (index in value.errors ? nestedErrorMessages(error) : [])),
    ];
  }
  if (value instanceof Error) {
    return [value.message, ...nestedErrorMessages(value.cause)];
  }
  return [];
}

function writeDevelopmentReleaseFixture(
  fs: FileSystem.FileSystem,
  path: Path.Path,
  releaseRoot: string,
  version: string,
  sourceCommit: string,
  executableName: string,
  executableMarker: string,
) {
  return Effect.gen(function* () {
    yield* fs.makeDirectory(releaseRoot, {recursive: true});
    yield* fs.writeFileString(path.join(releaseRoot, executableName), `${executableMarker}\n`);
    if (process.platform !== 'win32') yield* fs.chmod(path.join(releaseRoot, executableName), 0o755);
    yield* fs.writeFileString(
      path.join(releaseRoot, 'release.json'),
      `${JSON.stringify({executable: executableName, runtime: 'bun-test', target: TEST_TARGET, version})}\n`,
    );
    yield* refreshDevelopmentReceipt(fs, path, releaseRoot, version, sourceCommit, executableName);
  });
}

function refreshDevelopmentReceipt(
  fs: FileSystem.FileSystem,
  path: Path.Path,
  releaseRoot: string,
  version: string,
  sourceCommit: string,
  executableName: string,
  target = TEST_TARGET,
) {
  return Effect.gen(function* () {
    const receiptPath = path.join(releaseRoot, 'development-install.json');
    yield* fs.remove(receiptPath, {force: true});
    const payloadManifest = yield* collectDevelopmentPayloadManifest(releaseRoot);
    yield* fs.writeFileString(
      receiptPath,
      `${JSON.stringify(
        validReceipt(version, sourceCommit, {
          executableSha256: yield* sha256FileHex(path.join(releaseRoot, executableName)),
          payloadManifest,
          payloadManifestSha256: yield* developmentPayloadManifestSha256(payloadManifest),
          releaseMetadataSha256: yield* sha256FileHex(path.join(releaseRoot, 'release.json')),
          target,
        }),
      )}\n`,
      {mode: 0o600},
    );
    if (process.platform !== 'win32') yield* fs.chmod(receiptPath, 0o600);
  });
}

type CleanupRace = 'exited' | 'alive' | 'missing-lease' | 'scan-failed' | 'scan-truncated' | 'reused';
function activateWithCleanupRace(race: CleanupRace, processCount = 1) {
  return Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseSystem = yield* SystemInfo;
      const root = yield* fs.makeTempDirectoryScoped({prefix: 'threadnote-cleanup-race-'});
      const installRoot = path.join(root, 'install'),
        binRoot = path.join(root, 'bin');
      const sourceCommit = Effect2.pipe('8', EffectString.repeat(40)),
        version = developmentBuildVersion('4.0.0-beta.30', sourceCommit);
      const oldVersion = '4.0.0-beta.29',
        releaseRoot = path.join(installRoot, 'versions', version);
      const executableName = baseSystem.platform === 'win32' ? 'threadnote.exe' : 'threadnote';
      yield* writeDevelopmentReleaseFixture(
        fs,
        path,
        releaseRoot,
        version,
        sourceCommit,
        executableName,
        'cleanup-race-release',
      );
      const leasesRoot = path.join(installRoot, 'leases'),
        oldLeasesRoot = path.join(leasesRoot, oldVersion);
      yield* fs.makeDirectory(oldLeasesRoot, {recursive: true});
      const processIds = Array.from({length: processCount}, (_, index) => 46_001 + index);
      const running = new Set(processIds),
        observed = new Set<number>();
      const signals: Array<readonly [number, NodeJS.Signals]> = [],
        trace: string[] = [];
      let finalBoundary = false;
      const leasePath = (pid: number) => path.join(oldLeasesRoot, `${pid}.json`);
      for (const pid of processIds)
        yield* fs.writeFileString(
          leasePath(pid),
          JSON.stringify({
            processId: pid,
            processStartIdentity: `stored-${pid}`,
            retirementPolicy: 'terminate',
            startedAt: '2026-08-02T08:00:00.000Z',
            token: `fixture-${pid}`,
            version: oldVersion,
          }),
        );
      const observe = (pid: number) =>
        Effect.sync(() => {
          if (running.has(pid) && !observed.has(pid)) {
            observed.add(pid);
            trace.push(`unverified:${pid}`);
          }
          return finalBoundary && race === 'reused' ? 'different-process-instance' : undefined;
        });
      const testSystem = SystemInfo.of({
        ...baseSystem,
        processId: 99_999,
        environment: () => ({
          ...baseSystem.environment(),
          THREADNOTE_INSTALL_ROOT: installRoot,
          THREADNOTE_BIN_DIR: binRoot,
        }),
        isProcessRunning: pid => running.has(pid),
        canonicalProcessStartIdentity: observe,
        processStartIdentity: observe,
        signalProcess: (pid, signal) => {
          signals.push([pid, signal]);
        },
      });
      const boundaryFileSystem = FileSystem.FileSystem.of({
        ...fs,
        readDirectory: directory =>
          Effect.gen(function* () {
            if (directory === leasesRoot) {
              if (observed.size === processIds.length && !finalBoundary) {
                finalBoundary = true;
                trace.push('final-verification-boundary');
                if (race === 'exited') running.clear();
                if (race === 'missing-lease')
                  for (const pid of processIds) yield* fs.remove(leasePath(pid), {force: true});
              } else trace.push(finalBoundary ? 'later-lease-scan' : 'initial-lease-scan');
              if (finalBoundary && race === 'scan-failed')
                return yield* fs.readDirectory(path.join(root, 'missing-fixture-directory'));
            }
            if (finalBoundary && race === 'scan-truncated' && directory === oldLeasesRoot)
              return yield* fs.readDirectory(path.join(root, 'missing-fixture-directory'));
            return yield* fs.readDirectory(directory);
          }),
      });
      const installed = yield* activateLocalStandaloneRelease({
        canonicalInstallRoot: yield* fs.realPath(installRoot),
        canonicalVersionsRoot: yield* fs.realPath(path.join(installRoot, 'versions')),
        commit: sourceCommit,
        executableName,
        releaseRoot,
        reused: true,
        sourceCheckoutId: Effect2.pipe('a', EffectString.repeat(64)),
        stagedRoot: Option.none(),
        ownershipAuthorization: undefined,
        terminateSuperseded: true,
        threadnoteHome: path.join(root, 'home'),
        version,
      }).pipe(
        Effect.provideService(CommandExecutor, versionCommandExecutor(version)),
        Effect.provideService(SystemInfo, testSystem),
        Effect.provideService(FileSystem.FileSystem, boundaryFileSystem),
      );
      const remainingLeaseFiles = yield* Effect.forEach(processIds, pid => fs.exists(leasePath(pid)));
      const activeVersion = yield* Schema.decodeUnknownEffect(activeReleasePointerSchema)(
        JSON.parse(yield* fs.readFileString(path.join(installRoot, 'active-release.json'))),
      );
      return {
        installed,
        signals,
        trace,
        observed: [...observed],
        remainingLeaseFiles,
        activeVersion: activeVersion.version,
      };
    }),
  ).pipe(provideTestLayer(ApplicationLayer));
}

effectIt.effect('reconciles an unresolved process that exits before complete final verification', () =>
  Effect.gen(function* () {
    const result = yield* activateWithCleanupRace('exited');
    expect(result.observed).toEqual([46_001]);
    expect(result.trace.slice(0, 3)).toEqual(['initial-lease-scan', 'unverified:46001', 'final-verification-boundary']);
    expect(result.signals).toEqual([]);
    expect(result.remainingLeaseFiles).toEqual([false]);
    expect({
      cleanupComplete: result.installed.cleanupComplete,
      remaining: result.installed.remainingSupersededProcesses,
      issues: result.installed.cleanupIssues,
    }).toEqual({cleanupComplete: true, remaining: 0, issues: []});
    expect(result.installed).toMatchObject({
      active: true,
      doctorVerified: true,
      launchersVerified: true,
      terminatedSupersededProcesses: 0,
    });
    expect(result.activeVersion).toBe(result.installed.version);
  }),
);

effectIt.effect.each([
  {race: 'alive', issues: ['process-inspection'], leaseExists: true},
  {race: 'missing-lease', issues: [], leaseExists: false},
  {race: 'reused', issues: [], leaseExists: false},
  {race: 'scan-failed', issues: ['process-inspection', 'release-pruning'], leaseExists: true},
  {race: 'scan-truncated', issues: ['process-inspection', 'release-pruning'], leaseExists: true},
] as const)('keeps unresolved cleanup evidence for $race', ({race, issues, leaseExists}) =>
  Effect.gen(function* () {
    const result = yield* activateWithCleanupRace(race);
    expect(result.trace).toContain('final-verification-boundary');
    expect(result.observed).toEqual([46_001]);
    expect(result.signals).toEqual([]);
    expect(result.remainingLeaseFiles).toEqual([leaseExists]);
    expect(result.installed).toMatchObject({
      active: true,
      cleanupComplete: false,
      remainingSupersededProcesses: 1,
      cleanupIssues: [...issues],
      doctorVerified: true,
      launchersVerified: true,
    });
    expect(result.activeVersion).toBe(result.installed.version);
  }),
);

effectIt.effect.prop(
  'provably exited historical processes do not change complete cleanup accounting',
  [Schema.Int.check(Schema.isBetween({minimum: 1, maximum: 4}))],
  ([count]) =>
    Effect.gen(function* () {
      const result = yield* activateWithCleanupRace('exited', count);
      expect(result.observed).toHaveLength(count);
      expect(result.trace).toContain('final-verification-boundary');
      expect(result.remainingLeaseFiles).toEqual(Array.from({length: count}, () => false));
      expect(result.signals).toEqual([]);
      expect(result.installed).toMatchObject({
        cleanupComplete: true,
        remainingSupersededProcesses: 0,
        cleanupIssues: [],
        terminatedSupersededProcesses: 0,
      });
    }),
  {arbitrary: {runs: 16}},
);
