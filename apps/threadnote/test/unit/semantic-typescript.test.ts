import {spawnSync} from 'node:child_process';
import {SemanticPrivateSourceEvidence, SemanticSessionFault} from '../../src/semantic/provider.js';
import * as HostProfile from '../../src/semantic/host_profile.js';
import {makeSemanticAgentChanges, runSemanticAgentChangeWith} from '../../src/semantic/agent_changes.js';
import * as EffectArray from 'effect/Array';
import * as EffectRecord from 'effect/Record';
import * as EffectString from 'effect/String';
import {it as effectIt} from '@effect/vitest';
import * as BunFileSystem from '@effect/platform-bun/BunFileSystem';
import * as BunPath from '@effect/platform-bun/BunPath';
import {cryptoLayer} from '@threadnote/platform/crypto';
import {Clock, Deferred, Effect, Exit, Fiber, FileSystem, Layer, Option, Path, Schema} from 'effect';
import {TestClock} from 'effect/testing';
import {describe, expect, it, vi} from 'vitest';
import fc from 'fast-check';
import {ChildEnvironmentPolicy} from '@threadnote/platform/child-environment-policy';
import {sha256HexSync} from '@threadnote/platform/sha256';
import {CommandExecutor, runCommandEffect} from '@threadnote/platform/command';
import * as PlatformSystem from '@threadnote/platform/system';
import {SystemInfo} from '@threadnote/platform/system';
import {RuntimeEntrypoint} from '@threadnote/platform/runtime-entrypoint';
import * as BunServices from '@effect/platform-bun/BunServices';
import {extractRepositoryFileFacts} from '@threadnote/graph/extractor';
import {selectSemanticContextSymbol} from '@threadnote/context/compiler';
import {Observation, Position, observationKey} from '@threadnote/semantic/contracts';
import {sortGitIndexEntries} from '../../src/semantic/git_index_digest.js';
import {
  LspFault,
  makeLspClient,
  SemanticUntrackedContent,
  spawnLspWire,
  type LspClient,
  type UntrackedContentNote,
} from '../../src/semantic/lsp_transport.js';
import * as TypeScriptProviderRuntime from '../../src/semantic/providers/typescript_runtime.js';
import * as NativeTypeScriptRuntime from '@threadnote/graph/typescript_runtime';
import * as TypeScriptAst from 'typescript/ast';
import {DiagnosticCategory} from 'typescript/async';
import {
  makeTypeScriptSession as makeTypeScriptSessionWithPath,
  validTextPosition,
} from '../../src/semantic/providers/typescript.js';
import {
  makeSemanticCoordinator,
  semanticCandidateKey,
  semanticTreeDigest,
  serveSemanticEndpoint,
  requestSemanticEndpoint,
} from '../../src/semantic/coordinator.js';
import {
  semanticTypeScriptProjectDigest,
  typeScriptConfigurationHasExtendsCycle,
} from '../../src/semantic/fingerprint.js';
import {SemanticVerificationReply} from '../../src/semantic/agent_query_protocol.js';
import {semanticHostProfileName} from '../../src/semantic/host_profile.js';
import type {SemanticAgentQueryHost} from '../../src/semantic/agent_queries.js';
import type {RuntimeConfig} from '@threadnote/workspace/config';
import {TestSystemInfoLayer} from '../helpers/system-layer.js';
import {nativeTypeScriptTestCandidate} from '../helpers/native-typescript-asset.js';
import {
  native,
  createNativeTypeScriptTestSession,
  nativeTypeScriptUnavailable,
} from '@threadnote/graph/test/helpers/native-typescript-session';

const {verifyNativeTypeScriptCandidate} = TypeScriptProviderRuntime;

it('accepts the native TypeScript verifier identity without admitting arbitrary provider names', () => {
  const nativeReply = {
    version: 1,
    provider: 'typescript-native',
    candidate: EffectString.repeat(64)('a'),
    mode: 'candidate',
    digest: EffectString.repeat(64)('b'),
    runtimeVersion: false,
  };
  expect(Schema.decodeUnknownSync(SemanticVerificationReply)(nativeReply)).toEqual(nativeReply);
  for (const mode of ['configuration-then-candidate', 'candidate-then-configuration']) {
    expect(Schema.decodeUnknownSync(SemanticVerificationReply)({...nativeReply, mode})).toMatchObject({mode});
  }
  for (const provider of ['', 'typescript-native-extra', 'typescript-language-server-7.1'])
    expect(Schema.is(SemanticVerificationReply)({...nativeReply, provider})).toBe(false);
});

// This fixture grants protocol tests only their own current profile bytes; native ACL proof is tested separately.
const protocolProfiles = new Map<
  string,
  {readonly account: string; readonly user: string; readonly worktree: string}
>();
const protocolProfileKey = (config: RuntimeConfig, worktree: string) =>
  JSON.stringify([config.agentContextHome, config.account, config.user, worktree]);
const nativeReadProfile = HostProfile.readSemanticHostProfile;
let restoreProtocolProfiles: (() => void) | undefined;
const trustProtocolProfile = (config: RuntimeConfig, worktree: string) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      if (!restoreProtocolProfiles) {
        const spy = vi.spyOn(HostProfile, 'readSemanticHostProfile').mockImplementation((current, requested) => {
          const owned = protocolProfiles.get(protocolProfileKey(current, requested));
          if (!owned) return nativeReadProfile(current, requested);
          const reject = (reason: typeof HostProfile.SemanticHostProfileFault.prototype.reason) =>
            HostProfile.SemanticHostProfileFault.make({reason});
          return Effect.gen(function* () {
            const fs = yield* FileSystem.FileSystem;
            const path = yield* Path.Path;
            if (current.account !== owned.account || current.user !== owned.user) return yield* reject('untrusted');
            if (requested !== owned.worktree) return yield* reject('incompatible');
            if ((yield* fs.realPath(current.agentContextHome)) !== current.agentContextHome)
              return yield* reject('untrusted');
            const file = path.join(
              current.agentContextHome,
              'semantic',
              'profiles',
              semanticHostProfileName(current, requested),
            );
            if (!(yield* fs.exists(file))) return yield* reject('missing');
            const bytes = yield* fs.readFile(file);
            if (bytes.length > 16384) return yield* reject('invalid');
            const text = yield* Effect.try({
              try: () => new TextDecoder('utf-8', {fatal: true}).decode(bytes),
              catch: () => reject('invalid'),
            });
            const value = yield* Effect.try({try: () => JSON.parse(text), catch: () => reject('invalid')});
            const profile = yield* Schema.decodeUnknownEffect(HostProfile.SemanticHostProfile, {
              onExcessProperty: 'error',
            })(value).pipe(Effect.mapError(() => reject('invalid')));
            if (profile.worktree !== requested) return yield* reject('incompatible');
            if (!profile.enabled) return yield* reject('disabled');
            return {
              home: current.agentContextHome,
              profile,
              digest: sha256HexSync(text),
              scope: 'worktree' as const,
              principal: EffectString.slice(0, -5)(semanticHostProfileName(current, requested)),
              repository: undefined,
            };
          }).pipe(
            Effect.mapError(error =>
              Schema.is(HostProfile.SemanticHostProfileFault)(error) ? error : reject('untrusted'),
            ),
          );
        });
        restoreProtocolProfiles = () => spy.mockRestore();
      }
      protocolProfiles.set(protocolProfileKey(config, worktree), {
        account: config.account,
        user: config.user,
        worktree,
      });
    }),
    () =>
      Effect.sync(() => {
        protocolProfiles.delete(protocolProfileKey(config, worktree));
        if (protocolProfiles.size === 0) {
          restoreProtocolProfiles?.();
          restoreProtocolProfiles = undefined;
        }
      }),
  );

// Synthetic /test and /host protocol models have a fixed POSIX domain; Windows path coverage uses layerWin32 below.
const makeTypeScriptSession = (...args: Parameters<typeof makeTypeScriptSessionWithPath>) =>
  makeTypeScriptSessionWithPath(...args).pipe(
    // oxlint-disable-next-line effecttsgo/strict-effect-provide -- Fixed path domain for synthetic session oracles only.
    Effect.provide(BunPath.layerPosix),
  );
const observation = (text: string, overrides: Partial<Observation> = {}): Observation => ({
  version: 1,
  repository: 'test-repository',
  worktree: 'file:///test',
  project: 'file:///test',
  configuration: EffectString.repeat(64)('a'),
  toolchain: EffectString.repeat(64)('b'),
  provider: {id: 'typescript-language-server', version: '6.0.2', generation: 0},
  view: {kind: 'overlay', id: 'test-view', owner: 'test-owner', epoch: 0},
  uri: 'file:///test/example.ts',
  content: sha256HexSync(text),
  documentVersion: 1,
  projectEpoch: 0,
  ...overrides,
});
const nativeObservation = (text: string, overrides: Partial<Observation> = {}): Observation =>
  observation(text, {
    provider: {id: 'typescript-native', version: '7.1.0-beta', generation: 0},
    ...overrides,
  });
const options = (basis: Observation) => ({
  basis,
  tsserver: '/host/typescript/tsserver.js',
  compiler: '/host/typescript/typescript.js',
  sourceRoot: '/host/typescript',
  verifyPolicy: Effect.void,
  maxMemoryMb: 256,
  startupMilliseconds: 1000,
});
const fakeClient = (
  request: (method: string, params: Schema.Json | undefined) => Effect.Effect<Schema.Json>,
  paths: {tsserver: string; compiler: string; configuration: string; files: readonly string[]} = {
    tsserver: '/host/typescript/tsserver.js',
    compiler: '/host/typescript/typescript.js',
    configuration: '/test/tsconfig.json',
    files: [],
  },
) =>
  ({
    pid: 1,
    request: (method: string, params?: Schema.Json, _milliseconds?: number): Effect.Effect<Schema.Json> => {
      if (method === 'initialize') return Effect.succeed({capabilities: {positionEncoding: 'utf-16'}});
      if (
        method === 'workspace/executeCommand' &&
        typeof params === 'object' &&
        params !== null &&
        'arguments' in params &&
        EffectArray.isArray(params.arguments) &&
        params.arguments[0] === 'projectInfo'
      )
        return Effect.succeed({success: true, body: {configFileName: paths.configuration, fileNames: paths.files}});
      return request(method, params);
    },
    notify: () => Effect.void,
    close: Effect.succeed({code: 0, drained: true, forced: false, stdioClosed: true, fault: undefined, graceful: true}),
  }) satisfies LspClient;
const tsDiagnostic = {
  message: 'Type mismatch',
  start: 0,
  length: 1,
  startLocation: {line: 1, offset: 1},
  endLocation: {line: 1, offset: 2},
  category: 'error',
  code: 2322,
};
describe('Git index digest order', () => {
  it('orders paths that localeCompare treats as equal by code unit', () => {
    const left: [string, string] = ['ab.ts', 'x'];
    const right: [string, string] = ['a\u200bb.ts', 'y'];
    expect(sortGitIndexEntries([left, right])).toEqual(sortGitIndexEntries([right, left]));
  });
});
describe('TypeScript observation fences', () => {
  effectIt.effect('does not publish configuration incompleteness across a changed selected project', () =>
    Effect.gen(function* () {
      const basis = observation('target;');
      const base = fakeClient(() => Effect.succeed([]));
      let barriers = 0;
      const session = yield* makeTypeScriptSession(
        {
          ...base,
          request: (method, params, milliseconds) => {
            if (
              method === 'workspace/executeCommand' &&
              Schema.is(
                Schema.Struct({arguments: Schema.Tuple([Schema.Literal('projectInfo'), Schema.Json, Schema.Json])}),
              )(params)
            ) {
              barriers++;
              return Effect.succeed({
                success: true,
                body: {configFileName: barriers === 1 ? '/test/tsconfig.json' : '/test/other.json', fileNames: []},
              });
            }
            return base.request(method, params, milliseconds);
          },
        },
        {
          ...options(basis),
          configurationIncomplete: selected => {
            expect(selected).toBe('/test/tsconfig.json');
            return Effect.succeed(true);
          },
        },
      );
      const current = yield* session.upsert(basis, 'target;', 'typescript', 1000);
      expect(yield* session.query('references', current, {line: 0, character: 1}, 1000)).toMatchObject({
        status: 'stale',
      });
      expect(barriers).toBe(2);
    }),
  );

  effectIt.effect('negotiates definition links and validates same-observation target/selection ranges', () =>
    Effect.gen(function* () {
      const text = '// 🚀\r\nlet answer = 42;';
      const basis = observation(text);
      const range = {start: {line: 1, character: 4}, end: {line: 1, character: 15}};
      let reply: Schema.Json = [
        {
          targetUri: basis.uri,
          targetRange: range,
          targetSelectionRange: {start: range.start, end: {line: 1, character: 10}},
        },
      ];
      const base = fakeClient(() => Effect.succeed(reply));
      const session = yield* makeTypeScriptSession(
        {
          ...base,
          request: (method, params, milliseconds) => {
            if (method === 'initialize')
              expect(params).toMatchObject({capabilities: {textDocument: {definition: {linkSupport: true}}}});
            return base.request(method, params, milliseconds);
          },
        },
        options(basis),
      );
      const current = yield* session.upsert(basis, text, 'typescript', 1000);
      const result = yield* session.query('definition', current, {line: 1, character: 6}, 1000);
      expect(result.status).toBe('ok');
      if (result.status === 'ok') expect(result.items).toEqual(reply);
      for (const selection of [
        {start: {line: 0, character: 4}, end: {line: 1, character: 10}}, // split surrogate
        {start: {line: 1, character: 0}, end: {line: 1, character: 10}}, // outside full range
        {start: {line: 1, character: 4}, end: {line: 1, character: 99}},
      ]) {
        reply = [{targetUri: basis.uri, targetRange: range, targetSelectionRange: selection}];
        expect(
          (yield* session.query('definition', current, {line: 1, character: 6}, 1000).pipe(Effect.exit))._tag,
        ).toBe('Failure');
      }
    }),
  );

  effectIt.effect.prop(
    'same-document definition links obey independent UTF16 interval bounds',
    [
      Schema.Int.check(Schema.isBetween({minimum: -2, maximum: 8})),
      Schema.Int.check(Schema.isBetween({minimum: -2, maximum: 8})),
    ],
    ([start, end]) =>
      Effect.gen(function* () {
        const text = '// 🚀\r\nlet answer = 42;';
        const basis = observation(text);
        const range = {start: {line: 0, character: start}, end: {line: 0, character: end}};
        const reply = [{targetUri: basis.uri, targetRange: range, targetSelectionRange: range}];
        const before = JSON.stringify(reply);
        const session = yield* makeTypeScriptSession(
          fakeClient(() => Effect.succeed(reply)),
          options(basis),
        );
        const current = yield* session.upsert(basis, text, 'typescript', 1000);
        const result = yield* session.query('definition', current, {line: 1, character: 5}, 1000).pipe(Effect.exit);
        const coordinate = (value: number) => value >= 0 && value <= 5 && value !== 4;
        expect(result._tag === 'Success').toBe(coordinate(start) && coordinate(end) && start <= end);
        expect(JSON.stringify(reply)).toBe(before);
      }),
    {arbitrary: {runs: 32}},
  );

  effectIt.effect('keeps disk observations versionless while using monotonic wire versions', () =>
    Effect.gen(function* () {
      const notifications: Schema.Json[] = [];
      const first = observation('x', {
        view: {kind: 'disk', id: 'disk', owner: 'reader', epoch: 0},
        documentVersion: null,
      });
      const client = {
        ...fakeClient(() => Effect.succeed(null)),
        notify: (_method: string, params: Schema.Json) =>
          Effect.sync(() => {
            notifications.push(params);
          }),
      };
      const session = yield* makeTypeScriptSession(client, options(first));
      const a = yield* session.upsert(first, 'x', 'typescript', 1000);
      const b = yield* session.upsert({...first, content: sha256HexSync('y')}, 'y', 'typescript', 1000);
      expect(a.documentVersion).toBeNull();
      expect(b.documentVersion).toBeNull();
      expect(b.projectEpoch).toBeGreaterThan(a.projectEpoch);
      expect(notifications.slice(1)).toMatchObject([{textDocument: {version: 1}}, {textDocument: {version: 2}}]);
      expect((yield* session.query('definition', a, {line: 0, character: 0}, 1000)).status).toBe('stale');
    }),
  );
  effectIt.effect('invalidates unchanged documents when another overlay document changes', () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const response = yield* Deferred.make<Schema.Json>();
      const text = 'let x = 1;';
      const a = observation(text);
      const session = yield* makeTypeScriptSession(
        fakeClient(() => Deferred.succeed(started, undefined).pipe(Effect.andThen(Deferred.await(response)))),
        options(a),
      );
      yield* session.upsert(a, text, 'typescript', 1000);
      const b = observation('export const y = 1;', {uri: 'file:///test/dependency.ts'});
      yield* session.upsert(b, 'export const y = 1;', 'typescript', 1000);
      expect((yield* session.query('definition', a, {line: 0, character: 4}, 1000)).status).toBe('stale');
      const rebound = yield* session.upsert(a, text, 'typescript', 1000);
      expect(rebound.projectEpoch).toBeGreaterThan(a.projectEpoch);
      const pending = yield* Effect.forkChild(session.query('definition', rebound, {line: 0, character: 4}, 1000));
      yield* Deferred.await(started);
      yield* session.upsert(
        observation('export const y = 2;', {uri: b.uri, documentVersion: 2}),
        'export const y = 2;',
        'typescript',
        1000,
      );
      yield* Deferred.succeed(response, null);
      expect((yield* Fiber.join(pending)).status).toBe('stale');
      const current = yield* session.upsert(rebound, text, 'typescript', 1000);
      expect(current.documentVersion).toBe(rebound.documentVersion);
      expect(current.content).toBe(rebound.content);
      expect(current.projectEpoch).toBeGreaterThan(rebound.projectEpoch);
      expect((yield* session.query('definition', current, {line: 0, character: 4}, 1000)).status).toBe('ok');
    }),
  );
  it('candidate identity ignores object insertion order without merging different installations', () => {
    const candidate = {
      runtime: '/host/node',
      runtimeDigest: EffectString.repeat(64)('a'),
      runtimeVersion: '24.19.0' as const,
      serverDirectory: '/host/tls',
      serverTreeDigest: EffectString.repeat(64)('b'),
      sdkDirectory: '/host/sdk',
      sdkTreeDigest: EffectString.repeat(64)('c'),
    };
    const entries = EffectRecord.toEntries(candidate);
    fc.assert(
      fc.property(fc.shuffledSubarray(entries, {minLength: entries.length, maxLength: entries.length}), shuffled => {
        const reordered = EffectRecord.fromEntries(shuffled);
        const candidateSchema = Schema.Struct({
          runtime: Schema.String,
          runtimeDigest: Schema.String,
          runtimeVersion: Schema.Literal('24.19.0'),
          serverDirectory: Schema.String,
          serverTreeDigest: Schema.String,
          sdkDirectory: Schema.String,
          sdkTreeDigest: Schema.String,
        });
        if (!Schema.is(candidateSchema)(reordered)) throw new Error('Incomplete candidate permutation');
        expect(semanticCandidateKey(reordered)).toBe(semanticCandidateKey(candidate));
      }),
      {numRuns: 100},
    );
    expect(semanticCandidateKey({...candidate, sdkTreeDigest: EffectString.repeat(64)('d')})).not.toBe(
      semanticCandidateKey(candidate),
    );
  });
  it('uses UTF-16 positions without splitting surrogate pairs under CRLF', () => {
    expect(validTextPosition('a🧵\r\nb', {line: 0, character: 1})).toBe(true);
    expect(validTextPosition('a🧵\r\nb', {line: 0, character: 2})).toBe(false);
    expect(validTextPosition('a🧵\r\nb', {line: 0, character: 4})).toBe(false);
    expect(validTextPosition('a🧵\r\nb', {line: 1, character: 1})).toBe(true);
  });
  it('accepts every ordinary UTF-16 boundary in bounded ASCII documents', () => {
    fc.assert(
      fc.property(
        fc.array(fc.array(fc.integer({min: 32, max: 126}), {maxLength: 50}), {minLength: 1, maxLength: 10}),
        rows => {
          const text = EffectArray.join(
            EffectArray.map(rows, row => String.fromCharCode(...row)),
            '\r\n',
          );
          EffectArray.forEach(rows, (row, line) => {
            for (let character = 0; character <= row.length; character++)
              expect(validTextPosition(text, {line, character})).toBe(true);
            expect(validTextPosition(text, {line, character: row.length + 1})).toBe(false);
          });
        },
      ),
      {numRuns: 100},
    );
  });
  effectIt.effect('never relabels an older response after a document change', () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const answer = yield* Deferred.make<Schema.Json>();
      const client = fakeClient(() =>
        Deferred.succeed(started, undefined).pipe(Effect.andThen(Deferred.await(answer))),
      );
      const first = observation('let x = 1;');
      const session = yield* makeTypeScriptSession(client, options(first));
      yield* session.upsert(first, 'let x = 1;', 'typescript', 1000);
      const pending = yield* Effect.forkChild(session.query('definition', first, {line: 0, character: 4}, 1000));
      yield* Deferred.await(started);
      const next = observation('let x = 2;', {documentVersion: 2});
      yield* session.upsert(next, 'let x = 2;', 'typescript', 1000);
      yield* Deferred.succeed(answer, null);
      expect((yield* Fiber.join(pending)).status).toBe('stale');
      expect(yield* session.upsert(first, 'let x = 1;', 'typescript', 1000).pipe(Effect.flip)).toMatchObject({
        reason: 'conflict',
      });
      yield* session.invalidate;
      expect((yield* session.query('definition', next, {line: 0, character: 4}, 1000)).status).toBe('stale');
      // An invalidated session reports valid input as stale, not as an invalid request.
      const later = observation('let x = 3;', {documentVersion: 3});
      expect(yield* session.upsert(later, 'let x = 3;', 'typescript', 1000).pipe(Effect.flip)).toMatchObject({
        reason: 'stale',
      });
    }),
  );
  effectIt.effect('binds new/resolved/remaining diagnostics to their own observation', () =>
    Effect.gen(function* () {
      let mismatch = true;
      const session = yield* makeTypeScriptSession(
        fakeClient(() => Effect.succeed({success: true, body: mismatch ? [tsDiagnostic] : []})),
        options(observation('x')),
      );
      const a = observation('x');
      yield* session.upsert(a, 'x', 'typescript', 1000);
      const initial = yield* session.diagnostics(a, 1000);
      expect(initial.added).toHaveLength(1);
      expect(initial.evidence).toMatchObject({basis: 'semantic', observation: a, completeness: 'partial'});
      expect((yield* session.diagnostics(a, 1000)).remaining).toHaveLength(1);
      mismatch = false;
      const b = yield* session.upsert(observation('y', {documentVersion: 2}), 'y', 'typescript', 1000);
      const cleared = yield* session.diagnostics(b, 1000);
      expect(cleared.items).toEqual([]);
      expect(cleared.evidence).toMatchObject({basis: 'semantic', observation: b, completeness: 'partial'});
      expect(cleared.resolved).toMatchObject([{observation: a, resolvedIn: b}]);
      const exposed = yield* session.observation(b.uri);
      expect(exposed).toEqual(b);
      if (exposed)
        (
          exposed as {
            projectEpoch: number;
          }
        ).projectEpoch = 99;
      expect(yield* session.observation(b.uri)).toEqual(b);
    }),
  );
  effectIt.effect('does not let an older diagnostic refresh replace a newer one', () =>
    Effect.gen(function* () {
      const entered = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      let calls = 0;
      const session = yield* makeTypeScriptSession(
        fakeClient(() =>
          Effect.gen(function* () {
            if (++calls === 1) {
              yield* Deferred.succeed(entered, undefined);
              yield* Deferred.await(release);
            }
            return {success: true, body: []};
          }),
        ),
        options(observation('x')),
      );
      const a = observation('x');
      yield* session.upsert(a, 'x', 'typescript', 1000);
      const old = yield* Effect.forkChild(session.diagnostics(a, 1000).pipe(Effect.flip));
      yield* Deferred.await(entered);
      expect((yield* session.diagnostics(a, 1000)).items).toEqual([]);
      yield* Deferred.succeed(release, undefined);
      expect(yield* Fiber.join(old)).toMatchObject({reason: 'stale'});
    }),
  );
  effectIt.effect('rejects cross-owner, cross-project and malformed source observations', () =>
    Effect.gen(function* () {
      const a = observation('x');
      const session = yield* makeTypeScriptSession(
        fakeClient(() => Effect.succeed(null)),
        options(a),
      );
      for (const changed of [
        observation('x', {view: {...a.view, owner: 'other'}}),
        observation('x', {configuration: EffectString.repeat(64)('c')}),
        observation('x', {project: 'file:///other'}),
        observation('x', {content: EffectString.repeat(64)('d')}),
      ])
        expect(yield* session.upsert(changed, 'x', 'typescript', 1000).pipe(Effect.flip)).toMatchObject({
          reason: 'invalid',
        });
      expect(
        yield* session.upsert(observation('\ud800'), '\ud800', 'typescript', 1000).pipe(Effect.flip),
      ).toMatchObject({reason: 'invalid'});
    }),
  );
});
const io = Layer.merge(BunFileSystem.layer, BunPath.layer);
const coordinatorIo = Layer.mergeAll(io, cryptoLayer, TestSystemInfoLayer);
/** A temporary repository with a TypeScript configuration; `initialize: false` leaves Git for the test to start. */
const gitRepo = Effect.fn('test.gitRepo')(function* (prefix: string, initialize = true) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({prefix}));
  const git = (...args: string[]) => runCommandEffect('git', ['-C', root, ...args], {timeoutMs: 60_000});
  const file = (name: string) => path.join(root, name);
  // Host Git configuration must not make every path a conversion candidate.
  if (initialize) yield* git('init', '-q').pipe(Effect.andThen(git('config', 'core.autocrlf', 'false')));
  yield* fs.writeFileString(file('tsconfig.json'), '{"compilerOptions":{}}');
  return {root, git, file};
});
const gitIo = CommandExecutor.layer.pipe(
  Layer.provideMerge(
    SystemInfo.layer.pipe(
      Layer.provideMerge(
        Layer.mergeAll(
          BunServices.layer,
          cryptoLayer,
          Layer.succeed(RuntimeEntrypoint, {developmentEntrypoint: 'semantic-typescript-test.ts'}),
          Layer.succeed(ChildEnvironmentPolicy, {sanitizeExternal: env => env, preserveIntendedChild: env => env}),
        ),
      ),
    ),
  ),
);
// Runtime coordination tests inject the version probe and run the real engine on Bun.
// This is not the separate exact-Node candidate qualification smoke.
const versionProbe = CommandExecutor.of({
  execute: (executable, args) =>
    Effect.sync(() => {
      // The TypeScript project basis lists Git-ignored paths; these fixtures are not Git worktrees.
      if (executable === 'git') return {exitCode: 128, stdout: '', stderr: ''};
      expect(args).toEqual(['--version']);
      return {exitCode: 0, stdout: 'v24.19.0\n', stderr: ''};
    }),
  executeStreaming: () => Effect.die('Unexpected streaming execution'),
});
const coordinatorFixture = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({directory: '/tmp', prefix: 'tn6-'}));
  const candidate = yield* nativeTypeScriptTestCandidate();
  const options = {enabled: true, dataHome: root, nativeCandidate: candidate};
  const coordinator = yield* makeSemanticCoordinator(options);
  return {fs, path, root, coordinator, candidate};
});
describe.skipIf(process.platform === 'win32')('semantic coordinator with pinned native TypeScript candidate', () => {
  native(effectIt.effect)('rejects relative host paths and excluded Git sources before provider execution', () =>
    Effect.gen(function* () {
      const {path, root, candidate, coordinator} = yield* coordinatorFixture;
      for (const field of ['executable', 'sdkDirectory'] as const) {
        const relative = path.relative(process.cwd(), candidate[field]);
        expect(path.isAbsolute(relative)).toBe(false);
        expect(
          (yield* Effect.exit(
            makeSemanticCoordinator({
              enabled: true,
              dataHome: root,
              nativeCandidate: {...candidate, [field]: relative},
            }),
          ))._tag,
        ).toBe('Failure');
      }
      const uri = (yield* path.toFileUrl(root)).href;
      const metadataSource = nativeObservation('x', {worktree: uri, project: uri, uri: uri + '/.git/hidden.ts'});
      expect((yield* Effect.exit(coordinator.attach(metadataSource, 'x', 'typescript')))._tag).toBe('Failure');
      expect((yield* coordinator.status).providers).toBe(0);
    }).pipe(
      // oxlint-disable-next-line effecttsgo/strict-effect-provide -- Narrow OS test entrypoint.
      Effect.provide(coordinatorIo),
      Effect.provideService(CommandExecutor, versionProbe),
      Effect.provideService(ChildEnvironmentPolicy, {sanitizeExternal: env => env, preserveIntendedChild: env => env}),
      TestClock.withLive,
    ),
  );
  effectIt.effect.prop(
    'gives concurrent first attachments exactly one durable view capability',
    [Schema.Int.check(Schema.isBetween({minimum: 2, maximum: 6}))],
    ([contenders]) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({directory: '/tmp', prefix: 'tn-grant-'}));
        const entered = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        let attaches = 0;
        const input = observation('x');
        const endpoint = yield* serveSemanticEndpoint(
          {
            status: Effect.die('Unexpected status'),
            closeView: () => Effect.void,
            use: () => Effect.die('Unexpected query'),
            attach: (input: Observation) =>
              Effect.gen(function* () {
                attaches++;
                yield* Deferred.succeed(entered, undefined);
                yield* Deferred.await(release);
                return {
                  observation: input,
                  status: 'experimental' as const,
                  completeness: 'partial' as const,
                  edits: 'disabled' as const,
                  project: undefined,
                };
              }),
          },
          {directory: root + '/ipc', token: EffectString.repeat(64)('c'), worktree: input.worktree},
        );
        const body = {operation: 'attach' as const, observation: input, text: 'x', language: 'typescript' as const};
        yield* Effect.gen(function* () {
          const first = yield* Effect.forkChild(
            requestSemanticEndpoint(endpoint.socket, EffectString.repeat(64)('c'), body),
          );
          yield* Deferred.await(entered);
          const denied = yield* Effect.all(
            Array.from({length: contenders - 1}, () =>
              requestSemanticEndpoint(endpoint.socket, EffectString.repeat(64)('c'), body),
            ),
            {concurrency: 'unbounded'},
          ).pipe(Effect.timeout(1000));
          expect(denied).toEqual(
            Array.from({length: contenders - 1}, () => expect.objectContaining({reason: 'conflict'})),
          );
          expect(attaches).toBe(1);
          yield* Deferred.succeed(release, undefined);
          const grant = yield* Schema.decodeUnknownEffect(Schema.Struct({capability: Schema.String}))(
            yield* Fiber.join(first),
          );
          expect(
            yield* requestSemanticEndpoint(
              endpoint.socket,
              EffectString.repeat(64)('c'),
              {operation: 'close', observation: input},
              grant.capability,
            ),
          ).toEqual({status: 'closed'});
        }).pipe(Effect.ensuring(Deferred.succeed(release, undefined)));
      }).pipe(
        Effect.provideService(CommandExecutor, versionProbe),
        Effect.provideService(ChildEnvironmentPolicy, {
          sanitizeExternal: env => env,
          preserveIntendedChild: env => env,
        }),
        // oxlint-disable-next-line effecttsgo/strict-effect-provide -- Narrow real socket and filesystem test entrypoint.
        Effect.provide(coordinatorIo),
        TestClock.withLive,
      ),
    {arbitrary: {runs: 8}, timeout: 30000},
  );
  effectIt.effect('rolls back a failed initial attachment before another client claims its view', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({directory: '/tmp', prefix: 'tn-grant-'}));
      const input = observation('x');
      let attaches = 0;
      let closes = 0;
      const endpoint = yield* serveSemanticEndpoint(
        {
          status: Effect.die('Unexpected status'),
          use: () => Effect.die('Unexpected query'),
          closeView: () =>
            Effect.sync(() => {
              closes++;
            }),
          attach: (input: Observation) =>
            Effect.suspend(() => {
              if (++attaches === 1) return Effect.fail(LspFault.make({code: 'rejected'}));
              return Effect.succeed({
                observation: input,
                status: 'experimental' as const,
                completeness: 'partial' as const,
                edits: 'disabled' as const,
                project: undefined,
              });
            }),
        },
        {directory: root + '/ipc', token: EffectString.repeat(64)('c'), worktree: input.worktree},
      );
      const body = {operation: 'attach' as const, observation: input, text: 'x', language: 'typescript' as const};
      expect(yield* requestSemanticEndpoint(endpoint.socket, EffectString.repeat(64)('c'), body)).toMatchObject({
        reason: 'rejected',
      });
      expect(closes).toBe(1);
      const grant = yield* Schema.decodeUnknownEffect(Schema.Struct({capability: Schema.String}))(
        yield* requestSemanticEndpoint(endpoint.socket, EffectString.repeat(64)('c'), body),
      );
      expect(grant.capability).toMatch(/^[a-f0-9]{64}$/u);
      expect(attaches).toBe(2);
      expect(
        yield* requestSemanticEndpoint(
          endpoint.socket,
          EffectString.repeat(64)('c'),
          {operation: 'close', observation: input},
          grant.capability,
        ),
      ).toEqual({status: 'closed'});
      expect(closes).toBe(2);
    }).pipe(
      Effect.provideService(ChildEnvironmentPolicy, {sanitizeExternal: env => env, preserveIntendedChild: env => env}),
      // oxlint-disable-next-line effecttsgo/strict-effect-provide -- Narrow real socket and filesystem test entrypoint.
      Effect.provide(coordinatorIo),
      TestClock.withLive,
    ),
  );
  native(effectIt.effect)(
    'rejects a disk change between the initial content check and project fingerprint and drains its provider',
    () =>
      Effect.gen(function* () {
        const {fs, path, root, candidate} = yield* coordinatorFixture;
        const repo = path.join(root, 'repo');
        const file = path.join(repo, 'main.ts');
        yield* fs.makeDirectory(repo);
        yield* fs.writeFileString(path.join(repo, 'tsconfig.json'), '{"files":["main.ts"]}');
        const before = 'const x: number = 1;\nx;\n';
        const after = 'const x: string = "new disk";\nx;\n';
        yield* fs.writeFileString(file, before);
        const uri = (yield* path.toFileUrl(repo)).href;
        let armed = true;
        let writes = 0;
        const wrapped = {
          ...fs,
          stat: (name: string) =>
            Effect.gen(function* () {
              if (name === file && armed) {
                armed = false;
                yield* fs.writeFileString(file, after);
                writes++;
              }
              return yield* fs.stat(name);
            }),
        };
        yield* Effect.gen(function* () {
          const coordinator = yield* makeSemanticCoordinator({
            enabled: true,
            dataHome: root,
            nativeCandidate: candidate,
          });
          const input = nativeObservation(before, {
            worktree: uri,
            project: uri,
            uri: uri + '/main.ts',
            view: {kind: 'disk', id: 'disk', owner: 'reader', epoch: 0},
            documentVersion: null,
          });
          expect(yield* coordinator.attach(input, before, 'typescript').pipe(Effect.flip)).toMatchObject({
            code: 'rejected',
          });
          expect(writes).toBe(1);
          expect(yield* fs.readFileString(file)).toBe(after);
          expect(yield* coordinator.status).toMatchObject({sessions: 0, providers: 0, imports: 0});
        }).pipe(Effect.provideService(FileSystem.FileSystem, wrapped));
      }).pipe(
        Effect.provideService(CommandExecutor, versionProbe),
        Effect.provideService(ChildEnvironmentPolicy, {
          sanitizeExternal: env => env,
          preserveIntendedChild: env => env,
        }),
        // oxlint-disable-next-line effecttsgo/strict-effect-provide -- Narrow real provider and filesystem test entrypoint.
        Effect.provide(coordinatorIo),
        TestClock.withLive,
      ),
    30000,
  );
  effectIt.effect(
    'follows HEAD through a packed-refs file over 4 MiB and names a refused file',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const repo = yield* gitRepo('semantic-packed-');
        yield* repo.git('add', '-A');
        yield* repo.git('-c', 'user.name=t', '-c', 'user.email=t@example.test', 'commit', '-qm', 'first');
        const oid = EffectString.trim((yield* repo.git('rev-parse', 'HEAD')).stdout);
        const head = EffectString.trim((yield* repo.git('symbolic-ref', 'HEAD')).stdout);
        const tags = EffectArray.join(
          EffectArray.makeBy(90_000, index => `${oid} refs/tags/t${index}\n`),
          '',
        );
        const pack = (value: string) =>
          fs.writeFileString(repo.file('.git/packed-refs'), `# pack-refs with: sorted\n${tags}${value} ${head}\n`);
        const loose = yield* semanticTypeScriptProjectDigest(repo.root);
        yield* pack(oid);
        yield* fs.remove(repo.file(`.git/${head}`));
        expect(yield* semanticTypeScriptProjectDigest(repo.root)).toBe(loose);
        yield* pack(EffectString.repeat(40)('1'));
        expect(yield* semanticTypeScriptProjectDigest(repo.root)).not.toBe(loose);
        yield* fs.writeFileString(repo.file('.git/packed-refs'), EffectString.repeat(1024 * 1024)('0'));
        expect(yield* semanticTypeScriptProjectDigest(repo.root).pipe(Effect.flip)).toMatchObject({
          preparationDiagnostic: {reason: 'git-metadata-invalid', relativePath: '.git/packed-refs'},
        });
        yield* fs.truncate(repo.file('.git/packed-refs'), 512 * 1024 * 1024 + 1);
        expect(yield* semanticTypeScriptProjectDigest(repo.root).pipe(Effect.flip)).toMatchObject({
          code: 'capacity',
          preparationDiagnostic: {reason: 'file-too-large', relativePath: '.git/packed-refs'},
        });
      }).pipe(
        // oxlint-disable-next-line effecttsgo/strict-effect-provide -- Real Git and filesystem test entrypoint.
        Effect.provide(gitIo),
        TestClock.withLive,
      ),
    30000,
  );
  // Git before 2.45 cannot create a reftable repository; the test then states why it did not run.
  const gitVersion = /(\d+)\.(\d+)/u.exec(spawnSync('git', ['--version'], {encoding: 'utf8'}).stdout ?? '');
  const reftableUnsupported =
    !gitVersion || Number(gitVersion[1]) < 2 || (Number(gitVersion[1]) === 2 && Number(gitVersion[2]) < 45);
  effectIt.effect.skipIf(reftableUnsupported)(
    'changes the project basis with the branch and commit of a reftable repository',
    () =>
      Effect.gen(function* () {
        const repo = yield* gitRepo('semantic-reftable-', false);
        yield* repo.git('init', '-q', '--ref-format=reftable');
        yield* repo.git('config', 'core.autocrlf', 'false');
        yield* repo.git('add', '-A');
        yield* repo.git('-c', 'user.name=t', '-c', 'user.email=t@example.test', 'commit', '-qm', 'first');
        const first = yield* semanticTypeScriptProjectDigest(repo.root);
        yield* repo.git(
          '-c',
          'user.name=t',
          '-c',
          'user.email=t@example.test',
          'commit',
          '-q',
          '--allow-empty',
          '-m',
          'second',
        );
        const second = yield* semanticTypeScriptProjectDigest(repo.root);
        expect(second).not.toBe(first);
        yield* repo.git('switch', '-q', '-c', 'other');
        expect(yield* semanticTypeScriptProjectDigest(repo.root)).not.toBe(second);
      }).pipe(
        // oxlint-disable-next-line effecttsgo/strict-effect-provide -- Real Git and filesystem test entrypoint.
        Effect.provide(gitIo),
        TestClock.withLive,
      ),
    30000,
  );
  effectIt.effect('reads a reftable layout whose refs/heads is a file without refusing the repository', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({prefix: 'semantic-reftable-layout-'}));
      yield* fs.writeFileString(path.join(root, 'tsconfig.json'), '{"compilerOptions":{}}');
      // Reftable keeps HEAD as a fixed stub and refs/heads as a plain file, so the loose ref path cannot exist.
      yield* fs.makeDirectory(path.join(root, '.git', 'refs'), {recursive: true});
      yield* fs.writeFileString(path.join(root, '.git', 'HEAD'), 'ref: refs/heads/.invalid\n');
      yield* fs.writeFileString(path.join(root, '.git', 'refs', 'heads'), 'this repository uses the reftable format\n');
      expect(yield* semanticTreeDigest(root, true)).toMatch(/^[a-f0-9]{64}$/u);
    }).pipe(
      // oxlint-disable-next-line effecttsgo/strict-effect-provide -- Narrow filesystem test entrypoint.
      Effect.provide(coordinatorIo),
      TestClock.withLive,
    ),
  );
  effectIt.effect('reads project configuration and Git metadata without an unbounded text read', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({prefix: 'semantic-config-'}));
      yield* fs.writeFileString(path.join(root, 'tsconfig.json'), '{"compilerOptions":{}}');
      yield* fs.makeDirectory(path.join(root, '.git'));
      yield* fs.writeFileString(path.join(root, '.git', 'HEAD'), '0123456789abcdef\n');
      const wrapped = {...fs, readFileString: () => Effect.die('Unbounded text read')};
      const digest = yield* semanticTreeDigest(root, true).pipe(Effect.provideService(FileSystem.FileSystem, wrapped));
      expect(digest).toMatch(/^[a-f0-9]{64}$/u);
      yield* fs.truncate(path.join(root, 'tsconfig.json'), 16 * 1024 * 1024 + 1);
      expect(yield* semanticTreeDigest(root, true).pipe(Effect.flip)).toMatchObject({
        code: 'capacity',
        preparationDiagnostic: {reason: 'file-too-large', relativePath: 'tsconfig.json'},
      });
    }).pipe(
      // oxlint-disable-next-line effecttsgo/strict-effect-provide -- Narrow filesystem test entrypoint.
      Effect.provide(coordinatorIo),
      TestClock.withLive,
    ),
  );
  effectIt.effect(
    'leaves Git-ignored paths out of the TypeScript project basis and keeps dependency install records',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({prefix: 'semantic-ignored-'}));
        yield* fs.writeFileString(path.join(root, 'tsconfig.json'), '{"compilerOptions":{}}');
        yield* fs.writeFileString(path.join(root, 'main.ts'), 'export const a = 1;\n');
        yield* fs.makeDirectory(path.join(root, 'node_modules', 'demo'), {recursive: true});
        yield* fs.writeFileString(path.join(root, 'node_modules', 'demo', 'index.d.ts'), 'export {};\n');
        // A symlink to the root is refused, so an ignored one proves that ignored paths are not walked.
        yield* fs.symlink('.', path.join(root, 'out.ts'));
        const outsideGit = yield* semanticTypeScriptProjectDigest(root).pipe(Effect.flip);
        expect(outsideGit).toMatchObject({code: 'prerequisite'});

        yield* runCommandEffect('git', ['-C', root, 'init', '-q']);
        yield* fs.writeFileString(path.join(root, '.gitignore'), 'node_modules/\nout.ts\n');
        const basis = yield* semanticTypeScriptProjectDigest(root);
        expect(yield* semanticTreeDigest(root, true).pipe(Effect.flip)).toMatchObject({code: 'prerequisite'});
        yield* fs.writeFileString(path.join(root, 'node_modules', 'demo', 'index.d.ts'), 'export const b = 2;\n');
        expect(yield* semanticTypeScriptProjectDigest(root)).toBe(basis);

        yield* fs.writeFileString(path.join(root, 'node_modules', '.package-lock.json'), '{"lockfileVersion":3}');
        const installed = yield* semanticTypeScriptProjectDigest(root);
        expect(installed).not.toBe(basis);
        yield* fs.writeFileString(path.join(root, 'main.ts'), 'export const a = 2;\n');
        expect(yield* semanticTypeScriptProjectDigest(root)).not.toBe(installed);
      }).pipe(
        // oxlint-disable-next-line effecttsgo/strict-effect-provide -- Real Git and filesystem test entrypoint.
        Effect.provide(gitIo),
        TestClock.withLive,
      ),
    30000,
  );
  effectIt.effect('keeps the tree digest of a fixed tree equal to the previous release', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({prefix: 'semantic-golden-'}));
      yield* fs.writeFileString(path.join(root, 'tsconfig.json'), '{"compilerOptions":{}}');
      yield* fs.makeDirectory(path.join(root, 'src', 'nested'), {recursive: true});
      yield* fs.writeFileString(path.join(root, 'src', 'main.ts'), 'export const answer = 42;\n');
      yield* fs.writeFileString(path.join(root, 'src', 'nested', 'b.ts'), 'export {};\n');
      yield* fs.writeFileString(path.join(root, 'README.md'), '# fixture\n');
      // Computed with the origin/main walk; SDK and native asset pins depend on this exact encoding.
      const golden = '4889e6a8ac9f71e7dc0c0647a7697ef99ef0874d96d2634fbb64b2b33c38b5cc';
      expect(yield* semanticTreeDigest(root)).toBe(golden);
      expect(yield* semanticTreeDigest(root, true)).toBe(golden);
    }).pipe(
      // oxlint-disable-next-line effecttsgo/strict-effect-provide -- Narrow filesystem test entrypoint.
      Effect.provide(coordinatorIo),
      TestClock.withLive,
    ),
  );
  effectIt.effect(
    'hashes uncovered symlink targets, records outside directories and refuses the worktree and its ancestors',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const {root, git, file} = yield* gitRepo('semantic-links-', false);
        const digest = semanticTypeScriptProjectDigest(root);
        const outside = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({prefix: 'semantic-links-outside-'}));
        const otherOutside = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({prefix: 'semantic-links-other-'}));
        const outsideFile = `${outside}/shared.ts`;
        yield* fs.writeFileString(outsideFile, 'export const shared = 1;\n');
        const refused = (target: string, reason: string) =>
          Effect.gen(function* () {
            yield* fs.symlink(target, file('escape'));
            // The diagnostic names the link by its repository-relative path, never its target.
            expect(yield* digest.pipe(Effect.flip)).toMatchObject({
              code: 'prerequisite',
              preparationDiagnostic: {reason, relativePath: 'escape'},
            });
            yield* fs.remove(file('escape'));
          });
        // Each accepted link target changes the basis when the content the provider reads through it changes.
        let writes = 0;
        const followsTarget = (target: string, write: (text: string) => Effect.Effect<void, unknown>) =>
          Effect.gen(function* () {
            yield* fs.symlink(target, file('linked.ts'));
            const before = yield* digest;
            yield* write(`export const changed = ${++writes};\n`);
            expect(yield* digest).not.toBe(before);
            yield* fs.remove(file('linked.ts'));
          });
        const shapes = (ignoredFile?: string) =>
          Effect.gen(function* () {
            yield* refused('.', 'symlink-to-worktree-or-ancestor');
            yield* refused(`${root}/..`, 'symlink-to-worktree-or-ancestor');
            // An outside directory is recorded by its resolved path, not its content, and reported once per digest.
            yield* fs.symlink(outside, file('escape'));
            const notes: UntrackedContentNote[] = [];
            const recorded = yield* digest.pipe(
              Effect.provideService(SemanticUntrackedContent, note => {
                notes.push(note);
              }),
            );
            expect(notes).toEqual([{count: 1, paths: ['escape']}]);
            yield* fs.writeFileString(`${outside}/more.ts`, `export const more = ${++writes};\n`);
            expect(yield* digest).toBe(recorded);
            yield* fs.remove(file('escape'));
            yield* fs.symlink(otherOutside, file('escape'));
            expect(yield* digest).not.toBe(recorded);
            yield* fs.remove(file('escape'));
            yield* followsTarget(outsideFile, text => fs.writeFileString(outsideFile, text));
            yield* followsTarget('../escaped.ts', text => fs.writeFileString(`${root}/../escaped.ts`, text));
            yield* fs.remove(`${root}/../escaped.ts`);
            yield* followsTarget(file('later.ts'), text => fs.writeFileString(file('later.ts'), text));
            yield* fs.remove(file('later.ts'));
            if (ignoredFile !== undefined)
              yield* followsTarget(ignoredFile, text => fs.writeFileString(file(ignoredFile), text));
          });
        yield* fs.writeFileString(file('main.ts'), 'export const a = 1;\n');
        yield* fs.symlink('main.ts', file('alias.ts'));
        yield* fs.symlink('missing.ts', file('dangling.ts'));
        // Outside Git the walk accepts the same links; other digests still refuse every symlink.
        expect(yield* digest).toMatch(/^[a-f0-9]{64}$/u);
        expect(yield* semanticTreeDigest(root, true).pipe(Effect.flip)).toMatchObject({code: 'prerequisite'});
        yield* shapes();

        yield* git('init', '-q');
        yield* git('config', 'core.autocrlf', 'false');
        yield* fs.writeFileString(file('.gitignore'), 'dist/\n');
        yield* fs.makeDirectory(file('dist'));
        yield* fs.writeFileString(file('dist/out.js'), 'export {};\n');
        yield* git('add', '-A');
        const tracked = yield* digest;
        yield* fs.writeFileString(file('main.ts'), 'export const a = 2;\n');
        const target = yield* digest;
        expect(target).not.toBe(tracked);
        yield* fs.remove(file('alias.ts'));
        yield* fs.symlink('./main.ts', file('alias.ts'));
        expect(yield* digest).not.toBe(target);
        // A dangling target that appears changes the basis even when Git ignores it.
        yield* fs.symlink('dist/later.js', file('pending.js'));
        const pending = yield* digest;
        yield* fs.writeFileString(file('dist/later.js'), 'export {};\n');
        expect(yield* digest).not.toBe(pending);
        // An ignored directory is not hashed, as every Git-ignored path.
        yield* fs.symlink('dist', file('build'));
        expect(yield* digest).toMatch(/^[a-f0-9]{64}$/u);
        // A covered target records its resolved path, so an unhashed link along the way still changes the basis.
        yield* fs.writeFileString(file('x.ts'), 'export {};\n');
        yield* fs.writeFileString(file('y.ts'), 'export {};\n');
        yield* fs.symlink('../x.ts', file('dist/hop.ts'));
        yield* fs.symlink('dist/hop.ts', file('chain.ts'));
        const chained = yield* digest;
        yield* fs.remove(file('dist/hop.ts'));
        yield* fs.symlink('../y.ts', file('dist/hop.ts'));
        expect(yield* digest).not.toBe(chained);
        yield* refused('.git/config', 'symlink-into-git-metadata');
        // A symlinked project configuration names itself in the refusal.
        yield* fs.symlink('tsconfig.json', file('tsconfig.app.json'));
        expect(yield* digest.pipe(Effect.flip)).toMatchObject({
          preparationDiagnostic: {reason: 'configuration-not-canonical', relativePath: 'tsconfig.app.json'},
        });
        yield* fs.remove(file('tsconfig.app.json'));
        yield* shapes('dist/out.js');
      }).pipe(
        // oxlint-disable-next-line effecttsgo/strict-effect-provide -- Real Git and filesystem test entrypoint.
        Effect.provide(gitIo),
        TestClock.withLive,
      ),
    30000,
  );
  effectIt.effect(
    'reads tracked TypeScript project identity from the Git index and hashes changed and untracked files',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const {root, git, file} = yield* gitRepo('semantic-index-');
        yield* fs.writeFileString(file('.gitignore'), 'ignored.txt\n');
        yield* fs.writeFileString(file('a.ts'), 'export const a = 1;\n');
        yield* fs.writeFileString(file('b.ts'), 'export const b = 1;\n');
        yield* git('add', '-A');
        let current = yield* semanticTypeScriptProjectDigest(root);
        // The index basis is its own format, so it never equals the walk.
        expect(current).not.toBe(yield* semanticTreeDigest(root, true));
        const expectDigest = (changed: boolean) =>
          Effect.gen(function* () {
            const next = yield* semanticTypeScriptProjectDigest(root);
            if (changed) expect(next).not.toBe(current);
            else expect(next).toBe(current);
            current = next;
          });
        // A touch: millisecond times drop the nanoseconds, and ctime moves.
        const touched = (yield* fs.stat(file('a.ts'))).mtime.pipe(Option.getOrThrow);
        yield* fs.utimes(file('a.ts'), touched, touched);
        yield* expectDigest(false);
        yield* fs.writeFileString(file('ignored.txt'), 'ignored\n');
        yield* expectDigest(false);
        yield* fs.writeFileString(file('c.ts'), 'export const c = 1;\n');
        // An untracked file that vanishes after Git lists it was not part of the tree.
        const realLstat = PlatformSystem.runtimeLstat;
        const vanished = vi
          .spyOn(PlatformSystem, 'runtimeLstat')
          .mockImplementation(async target =>
            target === file('c.ts')
              ? Promise.reject(Object.assign(new Error('gone'), {code: 'ENOENT'}))
              : realLstat(target),
          );
        yield* expectDigest(false).pipe(Effect.ensuring(Effect.sync(() => vanished.mockRestore())));
        yield* expectDigest(true);
        yield* git('add', 'c.ts');
        yield* expectDigest(false);
        yield* fs.writeFileString(file('a.ts'), 'export const a = 2;\n');
        yield* expectDigest(true);
        // Same size and mtime, new inode: the inode and ctime comparison still detects it.
        const swapped = (yield* fs.stat(file('a.ts'))).mtime.pipe(Option.getOrThrow);
        yield* fs.writeFileString(file('a.swap'), 'export const a = 3;\n');
        yield* fs.utimes(file('a.swap'), swapped, swapped);
        yield* fs.rename(file('a.swap'), file('a.ts'));
        yield* expectDigest(true);
        yield* git('update-index', '--assume-unchanged', 'b.ts');
        yield* expectDigest(false);
        yield* fs.writeFileString(file('b.ts'), 'export const b = 2;\n');
        yield* expectDigest(true);
        yield* fs.chmod(file('a.ts'), 0o755);
        yield* expectDigest(true);
        yield* fs.remove(file('b.ts'));
        yield* expectDigest(true);
        // A tracked file over 32 MB streams into the content form once it is hashed directly.
        const large = new Uint8Array(33 * 1024 * 1024);
        yield* fs.writeFile(file('large.bin'), large);
        yield* git('add', 'large.bin');
        yield* expectDigest(true);
        large[0] = 1;
        yield* fs.writeFile(file('large.bin'), large);
        yield* expectDigest(true);
        yield* fs.utimes(file('large.bin'), touched, touched);
        yield* expectDigest(false);
      }).pipe(
        // oxlint-disable-next-line effecttsgo/strict-effect-provide -- Real Git and filesystem test entrypoint.
        Effect.provide(gitIo),
        TestClock.withLive,
      ),
    30000,
  );
  effectIt.effect('detects a same-size rewrite of a converted path to its clean blob bytes', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const {root, git, file} = yield* gitRepo('semantic-filter-');
      // A same-size filter leaves only the conversion attribute to detect the rewrite.
      for (const key of ['filter.rot13.clean', 'filter.rot13.smudge'])
        yield* git('config', key, 'tr A-Za-z N-ZA-Mn-za-m');
      yield* fs.writeFileString(file('.gitattributes'), '*.ts filter=rot13\n');
      yield* fs.writeFileString(file('a.ts'), 'export const a = 1;\n');
      yield* git('add', '-A');
      yield* fs.remove(file('a.ts'));
      yield* git('checkout', '--', 'a.ts');
      expect(yield* fs.readFileString(file('a.ts'))).toBe('export const a = 1;\n');
      yield* git('status', '--porcelain');
      const converted = yield* semanticTypeScriptProjectDigest(root);
      // These bytes hash to the index blob ID, but Git converts this path, so the ID cannot stand for them.
      yield* fs.writeFileString(file('a.ts'), 'rkcbeg pbafg n = 1;\n');
      expect(yield* semanticTypeScriptProjectDigest(root)).not.toBe(converted);
    }).pipe(
      // oxlint-disable-next-line effecttsgo/strict-effect-provide -- Real Git and filesystem test entrypoint.
      Effect.provide(gitIo),
      TestClock.withLive,
    ),
  );
  effectIt.effect('hashes a racy index entry whose stat data still matches after a same-size rewrite', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const {root, git, file} = yield* gitRepo('semantic-racy-');
      // Whole seconds (utimes takes seconds), so the index and file times can be set equal.
      const written = Math.floor((yield* Clock.currentTimeMillis) / 1000) - 10;
      yield* fs.writeFileString(file('a.ts'), 'export const a = 1;\n');
      yield* fs.utimes(file('a.ts'), written, written);
      yield* git('add', '-A');
      const indexed = yield* Effect.promise(() => PlatformSystem.runtimeLstat(file('a.ts')));
      const clean = yield* semanticTypeScriptProjectDigest(root);
      yield* fs.writeFileString(file('a.ts'), 'export const a = 2;\n');
      yield* fs.utimes(file('a.ts'), written, written);
      // Userland cannot restore ctime, so the seam reports the ctime and inode Git recorded: a full stat match.
      const realLstat = PlatformSystem.runtimeLstat;
      const lstat = vi.spyOn(PlatformSystem, 'runtimeLstat').mockImplementation(async target => {
        const info = await realLstat(target);
        if (target !== file('a.ts')) return info;
        const forged = Object.create(info);
        Object.defineProperties(forged, {ctimeNs: {value: indexed.ctimeNs}, ino: {value: indexed.ino}});
        return forged;
      });
      const reads = vi
        .spyOn(PlatformSystem, 'runtimeReadBoundedStableRegularFile')
        // The stable reader checks its own lstat, which the forged one would fail; this read trusts the bytes.
        .mockImplementation(async target => new Uint8Array(await Bun.file(target).arrayBuffer()));
      yield* Effect.gen(function* () {
        // A full stat match older than the index is trusted: this is Git's own limit.
        expect(yield* semanticTypeScriptProjectDigest(root)).toBe(clean);
        // In the index write's timestamp the entry is racy, so its bytes are hashed.
        yield* fs.utimes(file('.git/index'), written, written);
        expect(yield* semanticTypeScriptProjectDigest(root)).not.toBe(clean);
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            lstat.mockRestore();
            reads.mockRestore();
          }),
        ),
      );
    }).pipe(
      // oxlint-disable-next-line effecttsgo/strict-effect-provide -- Real Git and filesystem test entrypoint.
      Effect.provide(gitIo),
      TestClock.withLive,
    ),
  );
  effectIt.effect(
    'digests a large Git index without reading unchanged tracked files, bounds direct reads and rejects a concurrent index change',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const {root, git} = yield* gitRepo('semantic-large-index-');
        const sources = EffectArray.flatMap(EffectArray.range(0, 249), directory =>
          EffectArray.map(EffectArray.range(0, 99), index =>
            path.join(root, 'files', String(directory), `${index}.ts`),
          ),
        );
        yield* Effect.forEach(
          EffectArray.range(0, 249),
          directory => fs.makeDirectory(path.join(root, 'files', String(directory)), {recursive: true}),
          {concurrency: 16, discard: true},
        );
        // One shared blob keeps the Git setup cheap; the digest still sees 25,001 index entries.
        yield* Effect.forEach(sources, source => fs.writeFileString(source, 'export {};\n'), {
          concurrency: 64,
          discard: true,
        });
        yield* git('add', '-A');
        // Tracked identity comes from index stat data, so the 25,000 tracked sources are never opened.
        const realLstat = PlatformSystem.runtimeLstat;
        const reads = vi.spyOn(PlatformSystem, 'runtimeReadBoundedStableRegularFile');
        const lstat = vi.spyOn(PlatformSystem, 'runtimeLstat');
        const basis = yield* Effect.gen(function* () {
          const basis = yield* semanticTypeScriptProjectDigest(root);
          // The seam observes the configuration read; no tracked source read reaches it.
          expect(reads).toHaveBeenCalled();
          expect(
            EffectArray.filter(reads.mock.calls, ([file]) =>
              EffectString.includes(`${path.sep}files${path.sep}`)(file),
            ),
          ).toHaveLength(0);
          const index = path.join(root, '.git', 'index');
          let indexReads = 0;
          lstat.mockImplementation(async file => {
            const info = await realLstat(file);
            if (file !== index || ++indexReads !== 2) return info;
            const changed = Object.create(info);
            Object.defineProperty(changed, 'mtimeNs', {value: info.mtimeNs + 1n});
            return changed;
          });
          expect(yield* semanticTypeScriptProjectDigest(root).pipe(Effect.flip)).toMatchObject({code: 'rejected'});
          expect(indexReads).toBe(2);
          return basis;
        }).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              reads.mockRestore();
              lstat.mockRestore();
            }),
          ),
        );
        // A touch of every source reads 25,000 files directly: the most one digest reads.
        const touched = (yield* Clock.currentTimeMillis) / 1000 + 60;
        yield* Effect.forEach(sources, source => fs.utimes(source, touched, touched), {concurrency: 64, discard: true});
        expect(yield* semanticTypeScriptProjectDigest(root)).toBe(basis);
        // One more direct read, or more than 512 MB of them, is refused before any read.
        yield* fs.writeFileString(path.join(root, 'extra.ts'), 'export {};\n');
        expect(yield* semanticTypeScriptProjectDigest(root).pipe(Effect.flip)).toMatchObject({code: 'capacity'});
        // A separate small repository keeps the file count far below its bound.
        const sparse = yield* gitRepo('semantic-direct-bytes-');
        yield* sparse.git('add', '-A');
        const blob = EffectString.trim((yield* sparse.git('rev-parse', ':tsconfig.json')).stdout);
        for (const name of ['large-0.bin', 'large-1.bin', 'large-2.bin']) {
          // Sparse files: an index entry without stat data makes each one a 200 MB direct read.
          yield* fs.writeFileString(sparse.file(name), '');
          yield* fs.truncate(sparse.file(name), 200 * 1024 * 1024);
          yield* sparse.git('update-index', '--add', '--cacheinfo', `100644,${blob},${name}`);
        }
        const largeReads = vi.spyOn(PlatformSystem, 'runtimeReadBoundedStableRegularFile');
        yield* Effect.gen(function* () {
          expect(yield* semanticTypeScriptProjectDigest(sparse.root).pipe(Effect.flip)).toMatchObject({
            code: 'capacity',
          });
          expect(EffectArray.some(largeReads.mock.calls, ([file]) => EffectString.endsWith('.bin')(file))).toBe(false);
        }).pipe(Effect.ensuring(Effect.sync(() => largeReads.mockRestore())));
      }).pipe(
        // oxlint-disable-next-line effecttsgo/strict-effect-provide -- Real Git and filesystem test entrypoint.
        Effect.provide(gitIo),
        TestClock.withLive,
      ),
    120000,
  );
  effectIt.effect('falls back to the walk for a gitlink directory that holds files but no repository', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const repo = yield* gitRepo('semantic-gitlink-');
      yield* fs.writeFileString(repo.file('main.ts'), 'export const a = 1;\n');
      yield* repo.git('add', '-A');
      yield* repo.git('update-index', '--add', '--cacheinfo', `160000,${EffectString.repeat(40)('1')},vendor`);
      yield* fs.makeDirectory(repo.file('vendor'));
      yield* fs.writeFileString(repo.file('vendor/inner.ts'), 'export {};\n');
      // Without ignored paths or symlinks the walk-based basis equals the plain tree digest.
      expect(yield* semanticTypeScriptProjectDigest(repo.root)).toBe(yield* semanticTreeDigest(repo.root, true));
    }).pipe(
      // oxlint-disable-next-line effecttsgo/strict-effect-provide -- Real Git and filesystem test entrypoint.
      Effect.provide(gitIo),
      TestClock.withLive,
    ),
  );
  native(effectIt.effect)(
    'caps rejected native candidate retries and releases each unused provider reservation',
    () =>
      Effect.gen(function* () {
        const {fs, path, root, candidate} = yield* coordinatorFixture;
        const badServer = path.join(root, 'bad-native-compiler');
        yield* fs.writeFileString(badServer, 'invalid native source bytes');
        const coordinator = yield* makeSemanticCoordinator({
          enabled: true,
          dataHome: root,
          nativeCandidate: {...candidate, executable: badServer},
        });
        const repo = path.join(root, 'repo');
        yield* fs.makeDirectory(repo);
        yield* fs.writeFileString(path.join(repo, 'tsconfig.json'), '{"files":["main.ts"]}');
        yield* fs.writeFileString(path.join(repo, 'main.ts'), 'const x = 1;');
        const uri = (yield* path.toFileUrl(repo)).href;
        const source = nativeObservation('const x = 1;', {worktree: uri, project: uri, uri: uri + '/main.ts'});
        for (let attempt = 0; attempt < 3; attempt++)
          expect(yield* coordinator.attach(source, 'const x = 1;', 'typescript').pipe(Effect.flip)).toMatchObject({
            code: 'prerequisite',
          });
        const status = yield* coordinator.status;
        expect(status).toMatchObject({providers: 0, imports: 0, queued: 0, sessions: 0});
        expect(status.failures).toEqual([expect.objectContaining({attempts: 2, cause: 'startup'})]);
      }).pipe(
        Effect.provideService(CommandExecutor, versionProbe),
        Effect.provideService(ChildEnvironmentPolicy, {
          sanitizeExternal: env => env,
          preserveIntendedChild: env => env,
        }),
        // oxlint-disable-next-line effecttsgo/strict-effect-provide -- Narrow OS coordinator test entrypoint.
        Effect.provide(coordinatorIo),
        TestClock.withLive,
      ),
    20000,
  );
  native(effectIt.effect)(
    'selects each monorepo dependency version and denies repository plugin/build execution',
    () =>
      Effect.gen(function* () {
        const {fs, path, root, coordinator} = yield* coordinatorFixture;
        const repo = path.join(root, 'repo');
        yield* fs.makeDirectory(repo);
        yield* fs.writeFileString(path.join(repo, 'base.json'), '{/* shared */"compilerOptions":{"strict":true}}');
        const worktree = (yield* path.toFileUrl(repo)).href;
        const marker = path.join(root, 'executed');
        const opened = [];
        for (const [name, type, version] of [
          ['left', 'number', '1.0.0'],
          ['right', 'string', '2.0.0'],
        ]) {
          const project = path.join(repo, name);
          const dependency = path.join(project, 'node_modules', 'demo');
          const plugin = path.join(project, 'node_modules', 'trap-plugin');
          yield* fs.makeDirectory(dependency, {recursive: true});
          yield* fs.makeDirectory(plugin, {recursive: true});
          yield* fs.writeFileString(
            path.join(dependency, 'package.json'),
            JSON.stringify({name: 'demo', version, types: 'index.d.ts'}),
          );
          yield* fs.writeFileString(path.join(dependency, 'index.d.ts'), `export declare const value: ${type};\n`);
          yield* fs.writeFileString(
            path.join(plugin, 'package.json'),
            '{"name":"trap-plugin","version":"1.0.0","main":"index.js"}',
          );
          yield* fs.writeFileString(
            path.join(plugin, 'index.js'),
            `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'plugin'); module.exports = () => ({});`,
          );
          yield* fs.writeFileString(
            path.join(project, 'package.json'),
            JSON.stringify({scripts: {postinstall: `touch ${marker}`, build: `touch ${marker}`}}),
          );
          yield* fs.writeFileString(
            path.join(project, 'tsconfig.json'),
            JSON.stringify({
              extends: '../base.json',
              compilerOptions: {strict: true},
              files: ['main.ts'],
            }),
          );
          const text = 'import {value} from "demo";\nvalue;\n';
          yield* fs.writeFileString(path.join(project, 'main.ts'), text);
        }
        // Finish the disk snapshot before attaching either project.
        for (const [name, type] of [
          ['left', 'number'],
          ['right', 'string'],
        ]) {
          const project = (yield* path.toFileUrl(path.join(repo, name))).href;
          const text = 'import {value} from "demo";\nvalue;\n';
          const attached = yield* coordinator.attach(
            nativeObservation(text, {
              worktree,
              project,
              uri: project + '/main.ts',
              view: {kind: 'overlay', id: name, owner: name, epoch: 0},
            }),
            text,
            'typescript',
          );
          opened.push(attached.observation);
          expect(attached.project?.configuration).toBe(path.join(repo, name, 'tsconfig.json'));
          const hover = yield* coordinator.use(attached.observation, 10000, api =>
            api.query('hover', attached.observation, {line: 1, character: 0}, 10000),
          );
          expect(JSON.stringify(hover)).toContain(`value: ${type}`);
          const definition = yield* coordinator.use(attached.observation, 10000, api =>
            api.query('definition', attached.observation, {line: 1, character: 0}, 10000),
          );
          expect(JSON.stringify(definition)).toContain(`/${name}/node_modules/demo/index.d.ts`);
          if (definition.status === 'ok') expect(definition.evidence.completeness).toBe('partial');
        }
        expect(yield* fs.exists(marker)).toBe(false);
        yield* fs.writeFileString(
          path.join(repo, 'base.json'),
          JSON.stringify({compilerOptions: {plugins: [{name: 'trap-plugin'}]}}),
        );
        yield* semanticTreeDigest(repo, true);
        expect(
          yield* typeScriptConfigurationHasExtendsCycle(repo, path.join(repo, 'left', 'tsconfig.json')).pipe(
            Effect.flip,
          ),
        ).toMatchObject({code: 'prerequisite'});
        expect(yield* fs.exists(marker)).toBe(false);
        yield* fs.writeFileString(path.join(repo, 'base.json'), '{"compilerOptions":{"strict":true}}');
        // An external config cannot supply an analysis basis that the selected worktree fingerprint never covers.
        yield* fs.writeFileString(path.join(root, 'outside.json'), '{"compilerOptions":{}}');
        yield* fs.writeFileString(
          path.join(repo, 'left', 'tsconfig.json'),
          '{"extends":"../../outside.json","files":["main.ts"]}',
        );
        expect(yield* semanticTreeDigest(repo, true).pipe(Effect.flip)).toMatchObject({code: 'prerequisite'});
        for (const observation of opened) yield* coordinator.closeView(observation);
      }).pipe(
        Effect.provideService(CommandExecutor, versionProbe),
        Effect.provideService(ChildEnvironmentPolicy, {
          sanitizeExternal: env => env,
          preserveIntendedChild: env => env,
        }),
        // oxlint-disable-next-line effecttsgo/strict-effect-provide -- Narrow OS coordinator test entrypoint.
        Effect.provide(coordinatorIo),
        TestClock.withLive,
      ),
    45000,
  );
  native(effectIt.effect)(
    'isolates worktrees and client overlays, authenticates IPC and fences disk changes',
    () =>
      Effect.gen(function* () {
        const {fs, path, root, coordinator, candidate} = yield* coordinatorFixture;
        const other = yield* makeSemanticCoordinator({enabled: true, dataHome: root, nativeCandidate: candidate});
        const aRoot = path.join(root, 'a');
        const bRoot = path.join(root, 'b');
        for (const directory of [aRoot, bRoot]) {
          yield* fs.makeDirectory(directory);
          yield* fs.writeFileString(
            path.join(directory, 'tsconfig.json'),
            JSON.stringify({compilerOptions: {strict: directory === aRoot}, files: ['main.ts']}),
          );
          yield* fs.writeFileString(path.join(directory, 'main.ts'), 'const x: number = 1;\nx;\n');
        }
        const aUri = (yield* path.toFileUrl(aRoot)).href;
        const bUri = (yield* path.toFileUrl(bRoot)).href;
        const source = 'const x: number = 1;\nx;\n';
        const a = nativeObservation(source, {worktree: aUri, project: aUri, uri: aUri + '/main.ts'});
        const bText = 'const x: string = "other worktree";\nx;\n';
        const b = nativeObservation(bText, {worktree: bUri, project: bUri, uri: bUri + '/main.ts'});
        const first = yield* coordinator.attach(a, source, 'typescript');
        const second = yield* other.attach(b, bText, 'typescript');
        expect(yield* coordinator.status).toMatchObject({providers: 2, sessions: 1});
        expect(yield* other.status).toMatchObject({providers: 2, sessions: 1});
        expect(first.observation.configuration).not.toBe(a.configuration);
        expect(first.observation.configuration).not.toBe(second.observation.configuration);
        expect(first.observation.provider.generation).not.toBe(second.observation.provider.generation);
        const [hoverA, hoverB] = yield* Effect.all(
          [
            coordinator.use(first.observation, 10000, api =>
              api.query('hover', first.observation, {line: 1, character: 0}, 10000),
            ),
            other.use(second.observation, 10000, api =>
              api.query('hover', second.observation, {line: 1, character: 0}, 10000),
            ),
          ],
          {concurrency: 2},
        );
        expect(hoverA).toMatchObject({status: 'ok', evidence: {observation: first.observation}});
        expect(hoverB).toMatchObject({status: 'ok', evidence: {observation: second.observation}});
        expect(JSON.stringify(hoverA)).toContain('number');
        expect(JSON.stringify(hoverB)).toContain('string');
        const token = EffectString.repeat(64)('c');
        const endpoint = yield* serveSemanticEndpoint(coordinator, {
          directory: path.join(root, 'ipc'),
          token,
          worktree: aUri,
        });
        expect(
          yield* requestSemanticEndpoint(endpoint.socket, EffectString.repeat(64)('d'), {operation: 'status'}),
        ).toEqual({
          status: 'unavailable',
        });
        const overlayText = 'const x: boolean = true;\nx;\n';
        const overlay = nativeObservation(overlayText, {
          ...a,
          content: sha256HexSync(overlayText),
          view: {...a.view, id: 'second-view', owner: 'second-owner'},
        });
        const attached = yield* requestSemanticEndpoint(endpoint.socket, token, {
          operation: 'attach',
          observation: overlay,
          text: overlayText,
          language: 'typescript',
        });
        const grant = yield* Schema.decodeUnknownEffect(
          Schema.Struct({observation: Observation, capability: Schema.String}),
        )(attached);
        const actual = grant.observation;
        const query = {
          operation: 'query' as const,
          observation: actual,
          query: 'hover' as const,
          position: {line: 1, character: 0},
          milliseconds: 10000,
        };
        expect(yield* requestSemanticEndpoint(endpoint.socket, token, query)).toMatchObject({
          status: 'unavailable',
          reason: 'conflict',
        });
        const answer = yield* requestSemanticEndpoint(endpoint.socket, token, query, grant.capability);
        expect(JSON.stringify(answer)).toContain('const x: true');
        expect(
          JSON.stringify(
            yield* coordinator.use(first.observation, 10000, api =>
              api.query('hover', first.observation, {line: 1, character: 0}, 10000),
            ),
          ),
        ).toContain('number');
        const hung = yield* Effect.forkChild(coordinator.use(actual, 50, () => Effect.never).pipe(Effect.flip));
        expect(
          (yield* other.use(second.observation, 10000, api =>
            api.query('hover', second.observation, {line: 1, character: 0}, 10000),
          )).status,
        ).toBe('ok');
        expect(yield* Fiber.join(hung)).toMatchObject({code: 'timeout'});
        // A timeout retires the session but is not a quarantine failure (#1349).
        expect((yield* coordinator.status).failures).not.toContainEqual(expect.objectContaining({cause: 'timeout'}));
        yield* coordinator.closeView(actual);
        yield* fs.writeFileString(
          path.join(aRoot, 'tsconfig.json'),
          '{"compilerOptions":{"strict":false},"files":["main.ts"]}',
        );
        expect(
          yield* coordinator
            .use(first.observation, 10000, api => api.query('hover', first.observation, {line: 1, character: 0}, 10000))
            .pipe(Effect.flip),
        ).toMatchObject({code: 'rejected'});
        expect(
          (yield* other.use(second.observation, 10000, api =>
            api.query('hover', second.observation, {line: 1, character: 0}, 10000),
          )).status,
        ).toBe('ok');
        yield* other.closeView(second.observation);
        yield* requestSemanticEndpoint(
          endpoint.socket,
          token,
          {operation: 'close', observation: actual},
          grant.capability,
        );
        expect(yield* coordinator.status).toMatchObject({providers: 0});
      }).pipe(
        Effect.provideService(CommandExecutor, versionProbe),
        Effect.provideService(ChildEnvironmentPolicy, {
          sanitizeExternal: env => env,
          preserveIntendedChild: env => env,
        }),
        // oxlint-disable-next-line effecttsgo/strict-effect-provide -- Narrow OS coordinator test entrypoint.
        Effect.provide(coordinatorIo),
        TestClock.withLive,
      ),
    45000,
  );
});
describe.skipIf(process.platform === 'win32' || nativeTypeScriptUnavailable)(
  'pinned TypeScript engine read pilot',
  () => {
    effectIt.effect(
      'resolves aliases and typed occurrences while excluding unrelated same-name members',
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const candidate = yield* nativeTypeScriptTestCandidate();
          const root = yield* fs.makeTempDirectoryScoped({prefix: 'threadnote-semantic-ts-'});
          const uri = (yield* path.toFileUrl(root)).href;
          const source =
            'class Alpha { run() { return 1; } }\nclass Beta { run() { return 2; } }\nconst alias = new Alpha();\nalias.run();\nnew Beta().run();\n';
          const file = path.join(root, 'main.ts');
          const fileUri = (yield* path.toFileUrl(file)).href;
          yield* fs.writeFileString(
            path.join(root, 'tsconfig.json'),
            JSON.stringify({compilerOptions: {strict: true}, files: ['main.ts']}),
          );
          yield* fs.writeFileString(file, source);
          const wire = yield* spawnLspWire({
            command: candidate.executable,
            args: ['--lsp', '--stdio'],
            cwd: root,
            environment: {},
          });
          const assertOriginalCurrent = wire.assertOriginalCurrent;
          if (!assertOriginalCurrent) throw new Error('Original native TypeScript owner proof unavailable');
          const client = yield* makeLspClient(wire);
          const basis = observation(source, {
            worktree: uri,
            project: uri,
            uri: fileUri,
            provider: {id: 'typescript-native', version: '7.1.0-beta', generation: 0},
          });
          const session = yield* makeTypeScriptSession(client, {
            ...options(basis),
            tsserver: candidate.executable,
            compiler: candidate.executable,
            sourceRoot: candidate.sdkDirectory,
            // oxlint-disable-next-line effecttsgo/strict-effect-provide -- This real process test is the layer entry point.
            verifyPolicy: verifyNativeTypeScriptCandidate(candidate).pipe(Effect.provide(coordinatorIo)),
            startupMilliseconds: 15000,
            native: {sdkRoot: candidate.sdkDirectory, assertOriginalCurrent},
          });
          let completed = false;
          yield* Effect.addFinalizer(() =>
            completed
              ? Effect.void
              : Effect.exit(session.close).pipe(
                  Effect.flatMap(exit =>
                    Effect.sync(() =>
                      process.stderr.write(
                        JSON.stringify({
                          nativeStop: Exit.isSuccess(exit)
                            ? {
                                code: exit.value.code,
                                drained: exit.value.drained,
                                forced: exit.value.forced,
                                stdioClosed: exit.value.stdioClosed,
                                fault: exit.value.fault?.code,
                              }
                            : {state: 'unknown'},
                        }) + '\n',
                      ),
                    ),
                  ),
                ),
          );
          yield* session.upsert(basis, source, 'typescript', 15000);
          const position: Position = {line: 3, character: 7};
          const definition = yield* session.query('definition', basis, position, 5000);
          expect(definition.status).toBe('ok');
          if (definition.status === 'ok')
            expect(definition.items).toMatchObject([
              {targetUri: fileUri, targetRange: {start: {line: 0}}, targetSelectionRange: {start: {line: 0}}},
            ]);
          const aliasDefinition = yield* session.query('definition', basis, {line: 3, character: 1}, 5000);
          expect(aliasDefinition.status).toBe('ok');
          if (aliasDefinition.status === 'ok')
            expect(aliasDefinition.items).toMatchObject([
              {
                targetUri: fileUri,
                targetRange: {start: {line: 2, character: 0}, end: {line: 2, character: 26}},
                targetSelectionRange: {start: {line: 2, character: 6}, end: {line: 2, character: 11}},
              },
            ]);
          if (definition.status !== 'ok' || aliasDefinition.status !== 'ok')
            throw new Error('Pinned definition unavailable');
          const rangeSchema = Schema.Struct({start: Position, end: Position});
          const linkSchema = Schema.Struct({
            targetUri: Schema.String,
            targetRange: rangeSchema,
            targetSelectionRange: rangeSchema,
          });
          const bytes = new TextEncoder().encode(source);
          const hash = sha256HexSync(bytes);
          const extractionSession = yield* Effect.acquireRelease(
            Effect.promise(() => createNativeTypeScriptTestSession()),
            session => Effect.promise(() => session.close()),
          );
          const facts = yield* Effect.promise(() =>
            extractRepositoryFileFacts(
              [
                {
                  blobId: '',
                  content: source,
                  contentHash: hash,
                  language: 'typescript',
                  mode: '100644',
                  path: 'main.ts',
                  size: bytes.byteLength,
                  source: 'worktree',
                },
              ],
              undefined,
              extractionSession,
            ),
          );
          const nodes = EffectArray.flatMap(facts, item =>
            EffectArray.map(item.symbols, node => ({...node, score: 1})),
          );
          const binding = {
            version: 1 as const,
            scope: 'document' as const,
            observation: sha256HexSync(observationKey(definition.evidence.observation)),
            semanticContent: hash,
            graph: {
              repositoryId: sha256HexSync('fixture repository'),
              snapshotId: 'fixture',
              path: 'main.ts',
              contentHash: hash,
            },
          };
          const methodLink = yield* Schema.decodeUnknownEffect(linkSchema)(definition.items[0]);
          const method = selectSemanticContextSymbol(
            bytes,
            definition.evidence,
            {
              evidence: definition.evidence,
              uri: methodLink.targetUri,
              range: methodLink.targetRange,
              selectionRange: methodLink.targetSelectionRange,
            },
            nodes,
            binding,
          );
          expect(method.nodeId).not.toBeNull();
          expect(EffectArray.findFirst(nodes, node => node.id === method.nodeId)).toMatchObject({
            value: {name: 'run', span: {line: 1}},
          });
          const aliasLink = yield* Schema.decodeUnknownEffect(linkSchema)(aliasDefinition.items[0]);
          // TLS returns the whole variable statement; graph stores its declarator. The join never trims keywords
          // or punctuation: the declarator joins through its declared name, inside the statement range.
          const alias = selectSemanticContextSymbol(
            bytes,
            aliasDefinition.evidence,
            {
              evidence: aliasDefinition.evidence,
              uri: aliasLink.targetUri,
              range: aliasLink.targetRange,
              selectionRange: aliasLink.targetSelectionRange,
            },
            nodes,
            binding,
          );
          expect(alias.nodeId).not.toBeNull();
          expect(EffectArray.findFirst(nodes, node => node.id === alias.nodeId)).toMatchObject({
            value: {span: {line: 3}},
          });
          const references = yield* session.query('references', basis, position, 5000);
          expect(references.status).toBe('ok');
          if (references.status === 'ok') {
            const lines = EffectArray.map(
              references.items,
              item =>
                Schema.decodeUnknownSync(Schema.Struct({range: Schema.Struct({start: Position})}))(item).range.start
                  .line,
            );
            expect(lines.sort()).toEqual([0, 3]);
            expect(references.evidence.completeness).toBe('partial');
          }
          const broken = source + 'const broken: number = "text";\n';
          const next = yield* session.upsert(
            observation(broken, {...basis, content: sha256HexSync(broken), documentVersion: 2}),
            broken,
            'typescript',
            5000,
          );
          const diagnostics = yield* session.diagnostics(next, 10000);
          expect(EffectArray.some(diagnostics.added, item => item.code === 2322)).toBe(true);
          const fixed = yield* session.upsert(
            observation(source, {...basis, documentVersion: 3}),
            source,
            'typescript',
            5000,
          );
          const delta = yield* session.diagnostics(fixed, 10000);
          expect(EffectArray.some(delta.resolved, ({item}) => item.code === 2322)).toBe(true);
          expect(
            EffectArray.every(
              delta.resolved,
              item => item.observation.documentVersion === 2 && item.resolvedIn.documentVersion === 3,
            ),
          ).toBe(true);
          const javascript =
            '// @ts-check\n/** @param {number} value */\nfunction twice(value) { return value * 2; }\ntwice("bad");\n';
          const jsInput = observation(javascript, {
            ...basis,
            uri: basis.project + '/extra.js',
            content: sha256HexSync(javascript),
          });
          const js = yield* session.upsert(jsInput, javascript, 'javascript', 5000);
          expect(EffectArray.some((yield* session.diagnostics(js, 10000)).items, item => item.code === 2345)).toBe(
            true,
          );
          expect(yield* session.close).toEqual({
            graceful: true,
            code: 0,
            drained: true,
            stdioClosed: true,
            forced: false,
            fault: undefined,
          });
          completed = true;
        }).pipe(
          // oxlint-disable-next-line effecttsgo/strict-effect-provide -- Narrow OS test entrypoint.
          Effect.provide(coordinatorIo),
          Effect.provideService(ChildEnvironmentPolicy, {
            sanitizeExternal: env => env,
            preserveIntendedChild: env => env,
          }),
          TestClock.withLive,
        ),
      30000,
    );
  },
);

// The real pinned cycle/control witness lives in the P06 feasibility artifact.
// These tests keep classification deterministic at the selected-configuration boundary.
describe('selected TypeScript configuration resolution', () => {
  effectIt.effect.prop(
    'adding project-reference edges preserves classification of the same extends graph',
    [
      Schema.Boolean,
      Schema.Array(
        Schema.Tuple([
          Schema.Int.check(Schema.isBetween({minimum: 0, maximum: 3})),
          Schema.Int.check(Schema.isBetween({minimum: 0, maximum: 3})),
        ]),
      ).check(Schema.isMaxLength(8)),
    ],
    ([cyclic, references]) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({prefix: 'semantic-reference-invariance-'}));
        const files = ['tsconfig.json', 'bridge.json', 'base.json', 'tail.json'];
        const extensions = [[1, 2], [], [3], cyclic ? [0] : []];
        const write = (withReferences: boolean) =>
          Effect.forEach(
            files,
            (file, index) =>
              fs.writeFileString(
                path.join(root, file),
                JSON.stringify({
                  extends: EffectArray.map(extensions[index], target => './' + files[target]),
                  references: withReferences
                    ? EffectArray.map(
                        EffectArray.filter(references, ([from]) => from === index),
                        ([, target]) => ({path: './' + files[target]}),
                      )
                    : [],
                }),
              ),
            {discard: true},
          );
        yield* write(false);
        const selected = path.join(root, files[0]);
        const baseline = yield* typeScriptConfigurationHasExtendsCycle(root, selected);
        yield* write(true);
        expect(yield* typeScriptConfigurationHasExtendsCycle(root, selected)).toBe(baseline);
        expect(baseline).toBe(cyclic);
      }).pipe(
        // oxlint-disable-next-line effecttsgo/strict-effect-provide -- Bounded graph metamorphism at the filesystem validator boundary.
        Effect.provide(coordinatorIo),
      ),
    {arbitrary: {runs: 16}},
  );

  effectIt.effect('refuses plugins only in the selected configuration closure', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({prefix: 'semantic-plugin-scope-'}));
      const write = (name: string, config: Schema.Json) =>
        fs
          .makeDirectory(path.join(root, path.dirname(name)), {recursive: true})
          .pipe(Effect.andThen(fs.writeFileString(path.join(root, name), JSON.stringify(config))));
      const plugin = (name: string) => ({compilerOptions: {plugins: [{name}]}});
      yield* write('a/tsconfig.json', {});
      yield* write('b/tsconfig.json', plugin('p'));
      const before = yield* semanticTreeDigest(root, true);
      yield* write('b/tsconfig.json', plugin('q'));
      expect(yield* semanticTreeDigest(root, true)).not.toBe(before);
      const a = path.join(root, 'a', 'tsconfig.json');
      const b = path.join(root, 'b', 'tsconfig.json');
      expect(yield* typeScriptConfigurationHasExtendsCycle(root, a)).toBe(false);
      expect(yield* typeScriptConfigurationHasExtendsCycle(root, b).pipe(Effect.flip)).toMatchObject({
        code: 'prerequisite',
      });
      yield* write('a/tsconfig.json', {extends: '../b/tsconfig.json'});
      expect(yield* typeScriptConfigurationHasExtendsCycle(root, a).pipe(Effect.flip)).toMatchObject({
        code: 'prerequisite',
      });
    }).pipe(
      // oxlint-disable-next-line effecttsgo/strict-effect-provide -- Filesystem validator boundary.
      Effect.provide(coordinatorIo),
    ),
  );
  effectIt.effect(
    'hashes plugin configs from the Git index without refusing the project',
    () =>
      Effect.gen(function* () {
        const {git, file} = yield* gitRepo('semantic-plugin-index-');
        const fs = yield* FileSystem.FileSystem;
        yield* fs.makeDirectory(file('b'));
        yield* fs.writeFileString(file('b/tsconfig.json'), '{"compilerOptions":{"plugins":[{"name":"p"}]}}');
        yield* git('add', '-A');
        const before = yield* semanticTypeScriptProjectDigest(file('.'));
        yield* fs.writeFileString(file('b/tsconfig.json'), '{"compilerOptions":{"plugins":[{"name":"q"}]}}');
        yield* git('add', '-A');
        expect(yield* semanticTypeScriptProjectDigest(file('.'))).not.toBe(before);
      }).pipe(
        // oxlint-disable-next-line effecttsgo/strict-effect-provide -- Real Git and filesystem test entrypoint.
        Effect.provide(gitIo),
        TestClock.withLive,
      ),
    30000,
  );

  effectIt.effect(
    'gives readiness and a native query the same verdict on a project that declares plugins',
    () =>
      Effect.gen(function* () {
        const {git, file} = yield* gitRepo('semantic-plugin-verdict-');
        const fs = yield* FileSystem.FileSystem;
        yield* fs.writeFileString(file('base.json'), '{"compilerOptions":{"plugins":[{"name":"p"}]}}');
        yield* fs.writeFileString(file('tsconfig.json'), '{"extends":"./base.json"}');
        yield* git('add', '-A');
        // Readiness hashes the project and does not refuse the plugins.
        expect(yield* semanticTypeScriptProjectDigest(file('.'))).toMatch(/^[0-9a-f]{64}$/u);
        // The native provider cannot load them, so its query accepts the same project, through `extends` too.
        expect(yield* typeScriptConfigurationHasExtendsCycle(file('.'), file('tsconfig.json'), false)).toBe(false);
        // A host whose compiler could load a plugin keeps the refusal and names the file.
        const refused = yield* typeScriptConfigurationHasExtendsCycle(file('.'), file('tsconfig.json')).pipe(
          Effect.flip,
        );
        expect(refused).toMatchObject({
          code: 'prerequisite',
          preparationDiagnostic: {reason: 'configuration-plugins', relativePath: 'base.json'},
        });
      }).pipe(
        // oxlint-disable-next-line effecttsgo/strict-effect-provide -- Real Git and filesystem test entrypoint.
        Effect.provide(gitIo),
        TestClock.withLive,
      ),
    30000,
  );

  effectIt.effect('classifies extends cycles without confusing shared bases, foreign configs or reference cycles', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({prefix: 'semantic-selected-config-'}));
      const cases: readonly {
        name: string;
        incomplete: boolean;
        plugins?: true;
        files: Readonly<Record<string, Schema.Json>>;
      }[] = [
        {
          name: 'cycle',
          incomplete: true,
          files: {'tsconfig.json': {extends: './base.json'}, 'base.json': {extends: './tsconfig.json'}},
        },
        {
          name: 'reference-visited-extends-cycle',
          incomplete: true,
          files: {
            'tsconfig.json': {extends: ['./bridge.json', './base.json']},
            'bridge.json': {references: [{path: './base.json'}]},
            'base.json': {extends: './tsconfig.json'},
          },
        },
        {
          name: 'shared-base',
          incomplete: false,
          files: {
            'tsconfig.json': {extends: ['./left.json', './right.json']},
            'left.json': {extends: './base.json'},
            'right.json': {extends: './base.json'},
            'base.json': {},
          },
        },
        {
          name: 'foreign-cycle',
          incomplete: false,
          files: {'tsconfig.json': {}, 'tsconfig.other.json': {extends: './tsconfig.other.json'}},
        },
        {
          name: 'reference-cycle',
          incomplete: false,
          files: {
            'tsconfig.json': {references: [{path: './other.json'}]},
            'other.json': {references: [{path: './tsconfig.json'}]},
          },
        },
        {
          name: 'referenced-extends-cycle',
          incomplete: false,
          files: {'tsconfig.json': {references: [{path: './other.json'}]}, 'other.json': {extends: './other.json'}},
        },
        {
          name: 'plugins',
          incomplete: false,
          plugins: true,
          files: {'tsconfig.json': {compilerOptions: {plugins: [{name: 'p'}]}}},
        },
      ];
      for (const fixture of cases) {
        const project = path.join(root, fixture.name);
        yield* fs.makeDirectory(project);
        for (const [name, config] of EffectRecord.toEntries(fixture.files))
          yield* fs.writeFileString(path.join(project, name), JSON.stringify(config));
        const text = 'const value: number = "ordinary source error";\nvalue;\n';
        yield* fs.writeFileString(path.join(project, 'main.ts'), text);
        const configuration = yield* semanticTreeDigest(project, true);
        const selected = path.join(project, 'tsconfig.json');
        if (!fixture.plugins)
          expect(yield* typeScriptConfigurationHasExtendsCycle(project, selected)).toBe(fixture.incomplete);
        const uri = (yield* path.toFileUrl(project)).href;
        const basis = observation(text, {worktree: uri, project: uri, uri: uri + '/main.ts', configuration});
        let queryCalls = 0;
        const base = fakeClient(() =>
          Effect.sync(() => {
            queryCalls++;
            return [];
          }),
        );
        const client = {
          ...base,
          request: (method: string, params: Schema.Json | undefined, milliseconds: number) => {
            if (
              method === 'workspace/executeCommand' &&
              Schema.is(
                Schema.Struct({arguments: Schema.Tuple([Schema.Literal('projectInfo'), Schema.Json, Schema.Json])}),
              )(params)
            )
              return Effect.succeed({
                success: true,
                body: {configFileName: selected, fileNames: [path.join(project, 'main.ts')]},
              });
            return base.request(method, params, milliseconds);
          },
        };
        const session = yield* makeTypeScriptSession(client, {
          ...options(basis),
          configurationIncomplete: config =>
            typeScriptConfigurationHasExtendsCycle(project, config).pipe(
              Effect.provideService(FileSystem.FileSystem, fs),
              Effect.provideService(Path.Path, path),
            ),
        });
        const current = yield* session.upsert(basis, text, 'typescript', 1000);
        if (fixture.plugins) {
          // Plugins refuse every operation before any provider request; only queries report extends cycles.
          expect(yield* session.diagnostics(current, 1000).pipe(Effect.flip)).toMatchObject({code: 'prerequisite'});
          expect(
            yield* session.query('references', current, {line: 1, character: 1}, 1000).pipe(Effect.flip),
          ).toMatchObject({
            code: 'prerequisite',
          });
          expect(queryCalls).toBe(0);
          continue;
        }
        const result = yield* session.query('references', current, {line: 1, character: 1}, 1000);
        if (fixture.incomplete) {
          expect(result).toMatchObject({
            status: 'unavailable',
            reason: 'semantic-project-configuration-incomplete',
            evidence: {completeness: 'partial'},
          });
          expect('items' in result).toBe(false);
          expect(queryCalls).toBe(0);
          // Inspection is fresh: repairing the declared graph changes its fingerprint and classification.
          yield* fs.writeFileString(path.join(project, 'base.json'), '{}');
          expect(yield* semanticTreeDigest(project, true)).not.toBe(configuration);
          expect(yield* typeScriptConfigurationHasExtendsCycle(project, selected)).toBe(false);
        } else {
          expect(result).toMatchObject({status: 'ok', items: [], evidence: {completeness: 'partial'}});
          expect(queryCalls).toBe(1);
        }
      }
      expect(yield* typeScriptConfigurationHasExtendsCycle(root, '/dev/null/inferredProject1*')).toBe(false);
      expect(yield* typeScriptConfigurationHasExtendsCycle(root, '/foreign/tsconfig.json')).toBe(false);
    }).pipe(
      // oxlint-disable-next-line effecttsgo/strict-effect-provide -- Narrow selected-configuration filesystem test.
      Effect.provide(coordinatorIo),
    ),
  );
});

describe.skipIf(process.platform === 'win32' || nativeTypeScriptUnavailable)(
  'pinned TypeScript rename source closure',
  () => {
    effectIt.effect(
      'recomputes all three files from synchronized exact input and never changes disk bytes',
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({prefix: 'tn7-rename-'}));
          const project = (yield* path.toFileUrl(root)).href;
          const texts = new Map([
            ['a.ts', 'export function target() { return 1; }\n'],
            ['b.ts', '\ufeffimport {target, target as unused} from "./a"; target();\r\n'],
            ['c.ts', 'import {target} from "./a"; export const value = target();\r\n'],
          ]);
          for (const [name, text] of texts) yield* fs.writeFileString(path.join(root, name), text);
          yield* fs.writeFileString(
            path.join(root, 'tsconfig.json'),
            JSON.stringify({compilerOptions: {strict: true}, files: [...texts.keys()]}),
          );
          const privateHome = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({prefix: 'tn7-host-'}));
          const candidate = yield* nativeTypeScriptTestCandidate();
          const wire = yield* spawnLspWire({
            command: candidate.executable,
            args: ['--lsp', '--stdio'],
            cwd: root,
            environment: {},
          });
          const assertOriginalCurrent = wire.assertOriginalCurrent;
          if (!assertOriginalCurrent) throw new Error('Original native TypeScript owner proof unavailable');
          const client = yield* makeLspClient(wire);
          const basis = observation(texts.get('a.ts')!, {
            worktree: project,
            project,
            uri: project + '/a.ts',
            view: {kind: 'disk', id: 'rename-disk', owner: 'rename-test', epoch: 0},
            documentVersion: null,
            provider: {id: 'typescript-native', version: '7.1.0-beta', generation: 0},
          });
          let mutateOnRead = false;
          const session = yield* makeTypeScriptSession(client, {
            ...options(basis),
            tsserver: candidate.executable,
            compiler: candidate.executable,
            sourceRoot: candidate.sdkDirectory,
            // oxlint-disable-next-line effecttsgo/strict-effect-provide -- This real process test is the layer entry point.
            verifyPolicy: verifyNativeTypeScriptCandidate(candidate).pipe(Effect.provide(coordinatorIo)),
            startupMilliseconds: 15000,
            native: {sdkRoot: candidate.sdkDirectory, assertOriginalCurrent},
            captureEditSource: uri =>
              Effect.gen(function* () {
                const file = yield* path.fromFileUrl(new URL(uri));
                const text = new TextDecoder('utf-8', {fatal: true, ignoreBOM: true}).decode(yield* fs.readFile(file));
                if (mutateOnRead && EffectString.endsWith('/b.ts')(file))
                  yield* fs.writeFileString(file, text + '// changed\n');
                const stat = yield* fs.stat(file);
                return {
                  uri,
                  text,
                  content: sha256HexSync(text),
                  identity: JSON.stringify([String(stat.dev), String(Option.getOrThrow(stat.ino))]),
                };
              }),
          });
          let completed = false;
          yield* Effect.addFinalizer(() =>
            completed
              ? Effect.void
              : Effect.exit(session.close).pipe(
                  Effect.flatMap(exit =>
                    Effect.sync(() =>
                      process.stderr.write(
                        JSON.stringify({
                          nativeStop: Exit.isSuccess(exit)
                            ? {
                                code: exit.value.code,
                                drained: exit.value.drained,
                                forced: exit.value.forced,
                                stdioClosed: exit.value.stdioClosed,
                                fault: exit.value.fault?.code,
                              }
                            : {state: 'unknown'},
                        }) + '\n',
                      ),
                    ),
                  ),
                ),
          );
          yield* session.upsert(basis, texts.get('a.ts')!, 'typescript', 15000);
          const actionBasis = {...basis, uri: project + '/b.ts', content: sha256HexSync(texts.get('b.ts')!)};
          const actionObserved = yield* session.upsert(actionBasis, texts.get('b.ts')!, 'typescript', 15000);
          const actionQuery = {
            range: {start: {line: 0, character: 0}, end: {line: 0, character: 0}},
            only: ['source.removeUnusedImports.ts'],
          };
          const listed = yield* session.actions(actionObserved, actionQuery, 15000);
          expect(listed.status).toBe('ok');
          if (listed.status !== 'ok') throw new Error('Pinned action list failed');
          const choices = yield* Schema.decodeUnknownEffect(
            Schema.Array(
              Schema.Struct({
                selector: Schema.String,
                queryDigest: Schema.String,
                qualified: Schema.Boolean,
                actionKind: Schema.String,
              }),
            ),
          )(listed.items);
          const selected = EffectArray.filter(choices, choice => choice.actionKind === 'source.removeUnusedImports.ts');
          expect(selected).toHaveLength(1);
          expect(selected[0].qualified).toBe(true);
          const actionPrepared = yield* session.actions(actionObserved, actionQuery, 15000, selected[0]);
          expect(actionPrepared).toMatchObject({
            status: 'ok',
            items: [{operation: 'code-action', sourceBasis: 'pre-request-synchronized-text-v1'}],
          });
          if (actionPrepared.status !== 'ok') throw new Error('Pinned action prepare failed');
          expect(JSON.stringify(actionPrepared.items)).toContain('unused');
          for (const [name, text] of texts)
            expect(Array.from(yield* fs.readFile(path.join(root, name)))).toEqual(
              Array.from(new TextEncoder().encode(text)),
            );
          const attached = (yield* session.observation(basis.uri))!;
          const result = yield* session.prepare('rename', attached, {line: 0, character: 18}, 'renamed', 15000);
          expect(result.status).toBe('ok');
          if (result.status !== 'ok') throw new Error('Pinned rename did not prepare');
          const item = yield* Schema.decodeUnknownEffect(
            Schema.Struct({
              files: Schema.Array(
                Schema.Struct({
                  uri: Schema.String,
                  beforeText: Schema.String,
                  edits: Schema.Array(
                    Schema.Struct({range: Schema.Struct({start: Position, end: Position}), newText: Schema.String}),
                  ),
                }),
              ),
            }),
          )(result.items[0]);
          expect(item.files).toHaveLength(3);
          for (const file of item.files) {
            const original = texts.get(EffectString.split('/')(file.uri).pop()!)!;
            expect(file.beforeText).toBe(original);
            let after = original;
            const edits = [...file.edits].sort((a, b) => b.range.start.character - a.range.start.character);
            for (const edit of edits) {
              expect(edit.range.start.line).toBe(0);
              expect(edit.range.end.line).toBe(0);
              after =
                EffectString.slice(0, edit.range.start.character)(after) +
                edit.newText +
                EffectString.slice(edit.range.end.character)(after);
            }
            expect(after).toBe(EffectString.replaceAll('target', 'renamed')(original));
            expect(Array.from(yield* fs.readFile(yield* path.fromFileUrl(new URL(file.uri))))).toEqual(
              Array.from(new TextEncoder().encode(original)),
            );
          }
          const config: RuntimeConfig = {
            account: 'local',
            user: 'rename-test',
            agentId: 'test',
            agentContextHome: privateHome,
            manifestPath: path.join(privateHome, 'manifest.json'),
          };
          yield* trustProtocolProfile(config, project);
          const profileText = JSON.stringify({
            version: 1,
            enabled: true,
            worktree: project,
            catalog: {nativeCandidate: candidate},
          });
          yield* fs.makeDirectory(path.join(privateHome, 'semantic', 'profiles'), {recursive: true, mode: 0o700});
          yield* fs.writeFileString(
            path.join(privateHome, 'semantic', 'profiles', semanticHostProfileName(config, project)),
            profileText,
            {mode: 0o600},
          );
          const changes = yield* makeSemanticAgentChanges(
            {
              attach: (seed, text) =>
                session
                  .upsert({...basis, uri: seed.uri, content: seed.content}, text, 'typescript', 15000)
                  .pipe(Effect.map(observation => ({observation}))),
              use: (_observation, _milliseconds, f) =>
                f({
                  ...session,
                  upsert: (o, t) => session.upsert(o, t, 'typescript', 15000),
                  query: () =>
                    Effect.succeed({version: 1, status: 'unsupported', reason: 'unused test query', evidence: null}),
                }),
              observe: observed => session.observation(observed.uri),
            },
            {
              directory: privateHome,
              profileHome: privateHome,
              worktree: project,
              runtimeIdentity: sha256HexSync('pinned-test-runtime'),
            },
          );
          const changeContext = yield* Effect.context<Effect.Services<ReturnType<typeof changes.execute>>>();
          const publicHost: SemanticAgentQueryHost = {
            runtimeIdentity: Effect.succeed(sha256HexSync('pinned-test-runtime')),
            connect: () =>
              Effect.succeed({
                request: (body: import('../../src/semantic/coordinator.js').SemanticRequest) =>
                  body.operation === 'agent-change'
                    ? changes.execute(body.request).pipe(
                        Effect.provideContext(changeContext),
                        Effect.flatMap(Schema.decodeUnknownEffect(Schema.Json)),
                        Effect.mapError(() => LspFault.make({code: 'protocol'})),
                      )
                    : Effect.die('Unexpected public request'),
              }),
          };
          const publicAction = {
            version: 1,
            callerCwd: root,
            action: 'prepare',
            operation: 'code-action',
            file: 'b.ts',
            language: 'typescript',
            range: actionQuery.range,
            only: actionQuery.only,
            milliseconds: 15000,
            maxBytes: 32768,
          };
          const publicChoices = yield* runSemanticAgentChangeWith(publicHost, config, publicAction);
          const choiceList = yield* Schema.decodeUnknownEffect(
            Schema.Struct({
              status: Schema.Literal('choices'),
              choices: Schema.Array(Schema.Struct({choiceHandle: Schema.String, kind: Schema.String})),
            }),
          )(publicChoices);
          const importChoice = EffectArray.filter(
            choiceList.choices,
            choice => choice.kind === 'source.removeUnusedImports.ts',
          );
          expect(importChoice).toHaveLength(1);
          const publicPreview = yield* runSemanticAgentChangeWith(publicHost, config, {
            ...publicAction,
            choiceHandle: importChoice[0].choiceHandle,
          });
          expect(publicPreview).toMatchObject({
            status: 'ok',
            applicable: false,
            writerAuthorityRequired: true,
            qualification: 'qualified-text-only',
            operationCount: 1,
            targetCount: 1,
          });
          for (const [name, text] of texts)
            expect(Array.from(yield* fs.readFile(path.join(root, name)))).toEqual(
              Array.from(new TextEncoder().encode(text)),
            );
          const request = {
            version: 1 as const,
            worktree: project,
            project,
            uri: basis.uri,
            language: 'typescript' as const,
            profile: sha256HexSync(profileText),
            principal: EffectString.slice(0, -5)(semanticHostProfileName(config, project)),
            action: 'prepare' as const,
            operation: 'rename' as const,
            position: {line: 0, character: 18},
            newName: 'renamed',
            milliseconds: 15000,
            maxBytes: 32768,
          };
          const preview = yield* changes.execute(request);
          expect(preview).toMatchObject({status: 'ok', applicable: false, targetCount: 3});
          const {handle} = yield* Schema.decodeUnknownEffect(
            Schema.Struct({
              handle: Schema.Struct({id: Schema.String, capability: Schema.String, digest: Schema.String}),
            }),
          )(preview);
          const retrieved = yield* changes.execute({...request, action: 'status', handle});
          expect(retrieved).toMatchObject({status: 'ok', applicable: false});
          expect(yield* changes.execute({...request, action: 'preflight', handle})).toMatchObject({
            status: 'ok',
            applicable: false,
            writerAuthorityRequired: true,
            conflicts: [],
          });
          yield* fs.chmod(path.join(root, 'c.ts'), 0o400);
          expect(yield* changes.execute({...request, action: 'preflight', handle})).toMatchObject({
            status: 'conflict',
            applicable: false,
            conflicts: [{uri: project + '/c.ts', reason: 'readonly'}],
          });
          yield* fs.chmod(path.join(root, 'c.ts'), 0o600);
          yield* fs.rename(path.join(root, 'c.ts'), path.join(root, 'original-c.ts'));
          yield* fs.symlink(path.join(root, 'original-c.ts'), path.join(root, 'c.ts'));
          expect(yield* changes.execute({...request, action: 'preflight', handle})).toMatchObject({
            status: 'conflict',
            applicable: false,
            conflicts: [{uri: project + '/c.ts', reason: 'path-conflict'}],
          });
          yield* fs.remove(path.join(root, 'c.ts'));
          yield* fs.rename(path.join(root, 'original-c.ts'), path.join(root, 'c.ts'));
          yield* fs.writeFileString(path.join(root, 'c.ts'), texts.get('c.ts')! + '// changed\n');
          expect(yield* changes.execute({...request, action: 'preflight', handle})).toMatchObject({
            status: 'conflict',
            applicable: false,
            conflicts: [{uri: project + '/c.ts', reason: 'source-changed'}],
          });
          yield* fs.writeFileString(path.join(root, 'c.ts'), texts.get('c.ts')!);
          mutateOnRead = true;
          const current = yield* session.observation(basis.uri);
          expect(current).toBeDefined();
          expect(
            (yield* session.prepare('rename', current!, {line: 0, character: 18}, 'other', 15000).pipe(Effect.exit))
              ._tag,
          ).toBe('Failure');
          const closed = yield* session.close;
          expect(closed).toMatchObject({graceful: true, code: 0, drained: true, stdioClosed: true, forced: false});
          completed = true;
        }).pipe(
          // oxlint-disable-next-line effecttsgo/strict-effect-provide -- Scoped real process/filesystem boundary test.
          Effect.provide(coordinatorIo),
          Effect.provideService(CommandExecutor, versionProbe),
          Effect.provideService(ChildEnvironmentPolicy, {
            sanitizeExternal: env => env,
            preserveIntendedChild: env => env,
          }),
          TestClock.withLive,
        ),
      45000,
    );
  },
);

describe('rename closure project barriers', () => {
  effectIt.effect('preserves JS module languages and refuses absent or changing effective project membership', () =>
    Effect.gen(function* () {
      for (const scenario of [
        'js',
        'mjs',
        'cjs',
        'missing-initiator',
        'missing-target',
        'target-config',
        'closing-membership',
        'closing-config',
      ]) {
        const extension = ['js', 'mjs', 'cjs'].includes(scenario) ? scenario : 'ts';
        const text = 'const target = 1;';
        const a = 'file:///test/a.' + extension;
        const b = 'file:///test/b.' + extension;
        const basis = observation(text, {
          uri: a,
          documentVersion: null,
          view: {kind: 'disk', id: 'disk', owner: 'test', epoch: 0},
        });
        let renames = 0;
        const base = fakeClient(method => {
          if (method !== 'textDocument/rename') return Effect.succeed(null);
          renames++;
          const edit = {range: {start: {line: 0, character: 6}, end: {line: 0, character: 12}}, newText: 'renamed'};
          return Effect.succeed({changes: {[a]: [edit], [b]: [edit]}});
        });
        const session = yield* makeTypeScriptSession(
          {
            ...base,
            request: (method, params, milliseconds) => {
              const project = Schema.Struct({
                arguments: Schema.Tuple([
                  Schema.Literal('projectInfo'),
                  Schema.Struct({file: Schema.String}),
                  Schema.Json,
                ]),
              });
              if (method === 'workspace/executeCommand' && Schema.is(project)(params)) {
                const members = scenario === 'missing-initiator' ? [b] : scenario === 'missing-target' ? [a] : [a, b];
                return Effect.succeed({
                  success: true,
                  body: {
                    configFileName:
                      (scenario === 'target-config' && params.arguments[1].file === b) ||
                      (scenario === 'closing-config' && renames === 2)
                        ? '/test/other.json'
                        : '/test/tsconfig.json',
                    fileNames: EffectArray.map(
                      scenario === 'closing-membership' && renames === 2 ? [a] : members,
                      uri => new URL(uri).pathname,
                    ),
                  },
                });
              }
              return base.request(method, params, milliseconds);
            },
          },
          {
            ...options(basis),
            captureEditSource: uri => Effect.succeed({uri, text, content: sha256HexSync(text), identity: 'inode'}),
          },
        );
        const attached = yield* session.upsert(basis, text, extension === 'ts' ? 'typescript' : 'javascript', 1000);
        const result = yield* session
          .prepare('rename', attached, {line: 0, character: 7}, 'renamed', 1000)
          .pipe(Effect.result);
        if (['js', 'mjs', 'cjs'].includes(scenario)) {
          expect(result).toMatchObject({_tag: 'Success', success: {status: 'ok'}});
          expect(renames).toBe(2);
        } else {
          expect(result._tag === 'Failure' || result.success.status !== 'ok').toBe(true);
        }
      }
    }),
  );
});

describe('qualified TypeScript action selection', () => {
  effectIt.effect('keeps disabled and command choices visible and rejects ambiguous or unqualified selection', () =>
    Effect.gen(function* () {
      const text = 'const value = 1;';
      const basis = observation(text);
      let actions: Schema.Json[] = [
        {title: 'Opaque shell', command: 'shell.exec', arguments: ['danger']},
        {title: 'Disabled', disabled: {reason: 'Unavailable here'}, kind: 'quickfix'},
        {title: 'Unknown family', kind: 'quickfix', edit: {changes: {}}},
        {
          title: 'Sort Imports',
          kind: 'source.sortImports.ts',
          edit: {
            documentChanges: [
              {
                textDocument: {uri: basis.uri, version: 1},
                edits: [{range: {start: {line: 0, character: 0}, end: {line: 0, character: 0}}, newText: 'x'}],
              },
            ],
          },
        },
        {
          title: 'Sort Imports',
          kind: 'source.sortImports.ts',
          edit: {
            documentChanges: [
              {
                textDocument: {uri: basis.uri, version: 1},
                edits: [{range: {start: {line: 0, character: 0}, end: {line: 0, character: 0}}, newText: 'x'}],
              },
            ],
          },
        },
      ];
      const client = fakeClient(method => {
        if (method === 'textDocument/codeAction') return Effect.succeed(actions);
        if (method === 'workspace/executeCommand') return Effect.succeed({success: true, body: []});
        return Effect.die('Unexpected action side effect: ' + method);
      });
      const session = yield* makeTypeScriptSession(client, {
        ...options(basis),
        captureEditSource: () => Effect.die('No denied selection can capture source'),
      });
      const attached = yield* session.upsert(basis, text, 'typescript', 1000);
      const query = {range: {start: {line: 0, character: 0}, end: {line: 0, character: 0}}};
      const listed = yield* session.actions(attached, query, 1000);
      expect(listed.status).toBe('ok');
      if (listed.status !== 'ok') throw new Error('Action listing failed');
      const choices = yield* Schema.decodeUnknownEffect(
        Schema.Array(
          Schema.Struct({
            selector: Schema.String,
            queryDigest: Schema.String,
            qualified: Schema.Boolean,
            blocker: Schema.NullOr(Schema.String),
          }),
        ),
      )(listed.items);
      expect(EffectArray.map(choices, choice => choice.blocker)).toEqual([
        'command',
        'disabled',
        'unqualified-action-family',
        null,
        null,
      ]);
      for (const index of [0, 1, 2]) {
        expect(yield* session.actions(attached, query, 1000, choices[index])).toMatchObject({
          status: 'ok',
          items: expect.arrayContaining([expect.objectContaining({kind: 'action-result', status: 'unsupported'})]),
        });
      }
      expect(yield* session.actions(attached, query, 1000, choices[3])).toMatchObject({
        status: 'ok',
        items: expect.arrayContaining([expect.objectContaining({kind: 'action-result', status: 'ambiguous'})]),
      });
      actions = [];
      expect(yield* session.actions(attached, query, 1000, choices[3])).toMatchObject({
        status: 'ok',
        items: expect.arrayContaining([expect.objectContaining({kind: 'action-result', status: 'no-match'})]),
      });
      expect(
        yield* session.actions(attached, query, 1000, {...choices[3], queryDigest: sha256HexSync('changed')}),
      ).toMatchObject({
        status: 'ok',
        items: expect.arrayContaining([expect.objectContaining({kind: 'action-result', status: 'changed-selection'})]),
      });
      const rawEdits = [{range: query.range, newText: 'x', annotationId: 'a'}];
      const rawChanges: Schema.Json[] = [
        {textDocument: {uri: basis.uri, version: 1}, edits: rawEdits},
        {
          kind: 'rename',
          oldUri: basis.uri,
          newUri: 'file:///test/moved.ts',
          options: {overwrite: false},
          annotationId: 'a',
        },
        {kind: 'delete', uri: 'file:///test/moved.ts', options: {ignoreIfNotExists: false}},
      ];
      const raw = {
        title: 'Move resource',
        kind: 'refactor',
        edit: {
          documentChanges: rawChanges,
          changeAnnotations: {a: {label: 'Review resource effect', needsConfirmation: true}},
        },
      };
      actions = [raw];
      const rawList = yield* session.actions(attached, query, 1000);
      if (rawList.status !== 'ok') throw new Error('Raw action list failed');
      const rawChoice = yield* Schema.decodeUnknownEffect(
        Schema.Struct({selector: Schema.String, queryDigest: Schema.String}),
      )(rawList.items[0]);
      const rawPreview = yield* session.actions(attached, query, 1000, rawChoice);
      expect(rawPreview).toMatchObject({
        status: 'ok',
        items: [
          {
            kind: 'prepared-edit',
            sourceBasis: 'unqualified-operation-sequence-v1',
            qualification: 'unsupported-operation-sequence',
            files: [],
            changeAnnotations: raw.edit.changeAnnotations,
            operations: [
              {kind: 'text', uri: basis.uri, version: 1, edits: rawEdits, target: null},
              raw.edit.documentChanges[1],
              raw.edit.documentChanges[2],
            ],
          },
        ],
      });
      actions = [
        {...raw, edit: {...raw.edit, documentChanges: [raw.edit.documentChanges[0], raw.edit.documentChanges[2]]}},
      ];
      expect(yield* session.actions(attached, query, 1000, rawChoice)).toMatchObject({
        status: 'ok',
        items: expect.arrayContaining([expect.objectContaining({kind: 'action-result', status: 'no-match'})]),
      });
      expect(
        (yield* session
          .actions(attached, {...query, diagnosticIds: [sha256HexSync('unknown')]}, 1000)
          .pipe(Effect.exit))._tag,
      ).toBe('Failure');
    }),
  );
});

effectIt.effect(
  'checks saved native source evidence before the TypeScript same-text return and preserves actual epochs',
  () =>
    Effect.gen(function* () {
      const text = 'const target = 1;';
      const basis = observation(text, {
        documentVersion: null,
        view: {kind: 'disk', id: 'disk', owner: 'host', epoch: 0},
      });
      const events: string[] = [];
      let stale = false;
      const session = yield* makeTypeScriptSession(
        fakeClient(() => Effect.succeed(null)),
        {
          ...options(basis),
          captureEditSource: uri =>
            Effect.sync(() => {
              events.push('capture');
              return {uri, text, content: sha256HexSync(text), identity: 'same-pair'};
            }),
        },
      ).pipe(
        Effect.provideService(SemanticPrivateSourceEvidence, {
          beforeUpsert: (_capture, previous) =>
            Effect.gen(function* () {
              events.push(previous ? 'before-reuse' : 'before-first');
              if (stale) return yield* SemanticSessionFault.make({reason: 'stale'});
            }),
          bind: (_capture, actual) =>
            Effect.sync(() => {
              events.push('bind:' + actual.projectEpoch);
            }),
          prepared: () => Effect.void,
        }),
      );
      const actual = yield* session.upsert(basis, text, 'typescript', 1000);
      events.length = 0;
      const reused = yield* session.upsert({...actual, projectEpoch: 999}, text, 'typescript', 1000);
      expect(events).toEqual(['capture', 'before-reuse', 'bind:' + actual.projectEpoch]);
      expect(reused.projectEpoch).toBe(actual.projectEpoch);
      stale = true;
      expect((yield* session.upsert(actual, text, 'typescript', 1000).pipe(Effect.exit))._tag).toBe('Failure');
      expect(yield* session.available).toBe(false);
    }),
);

effectIt.effect('reuses only retained Windows native rename inputs and checks the closing source', () =>
  Effect.gen(function* () {
    const root = 'file:///C:/test';
    const files = ['C:\\test\\a.ts', 'C:\\test\\b.ts'];
    const configuration = 'C:\\test\\tsconfig.json';
    const unsupported = async () => {
      throw new Error('Unexpected native API request');
    };
    const connection = vi
      .spyOn(NativeTypeScriptRuntime, 'connectNativeTypeScriptLanguageServerSession')
      .mockResolvedValue({
        identity: {},
        ast: TypeScriptAst,
        extractionOptions: {module: 0, jsx: 0},
        diagnosticCategories: DiagnosticCategory,
        withLanguageServerSnapshot: unsupported,
        withSourceFile: unsupported,
        withSourceFileAndTranspile: unsupported,
        transpileModule: unsupported,
        close: async () => {},
      });
    const snapshot = vi
      .spyOn(TypeScriptProviderRuntime, 'inspectNativeTypeScriptProject')
      .mockReturnValue(
        Effect.succeed({configuration, files, fileCount: files.length, configurationFiles: [configuration]}),
      );
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        connection.mockRestore();
        snapshot.mockRestore();
      }),
    );
    for (const failure of [undefined, 'closing-source', 'owner'] as const) {
      const text = 'const target = 1;';
      const basis = nativeObservation(text, {
        worktree: root,
        project: root,
        uri: root + '/a.ts',
        documentVersion: null,
        view: {kind: 'disk', id: 'disk', owner: 'host', epoch: 0},
      });
      const captures: object[] = [];
      const events: string[] = [];
      let associated: unknown;
      let ownerCurrent = true;
      const edits = [{range: {start: {line: 0, character: 6}, end: {line: 0, character: 12}}, newText: 'renamed'}];
      const base = fakeClient(method =>
        method === 'custom/initializeAPISession'
          ? Effect.succeed({sessionId: 'api-session-1', pipe: 'C:\\test\\native'})
          : method === 'textDocument/rename'
            ? Effect.succeed({changes: {[basis.uri]: edits, [root + '/b.ts']: edits}})
            : Effect.succeed(null),
      );
      const session = yield* makeTypeScriptSessionWithPath(
        {
          ...base,
          notify: method => Effect.sync(() => events.push(method)).pipe(Effect.asVoid),
        },
        {
          ...options(basis),
          tsserver: 'C:\\sdk\\tsc.exe',
          compiler: 'C:\\sdk\\tsc.exe',
          sourceRoot: 'C:\\sdk',
          verifyPolicy: Effect.sync(() => events.push('verify')).pipe(Effect.asVoid),
          native: {
            sdkRoot: 'C:\\sdk',
            assertOriginalCurrent: () => {
              events.push('owner');
              if (!ownerCurrent) throw new Error('Original native owner exited');
            },
          },
          captureEditSource: uri =>
            Effect.sync(() => {
              const captured = {uri, text, content: basis.content, identity: uri};
              captures.push(captured);
              return captured;
            }),
        },
      ).pipe(
        Effect.provideService(SemanticPrivateSourceEvidence, {
          beforeUpsert: (_captured, previous) =>
            Effect.sync(() => {
              if (failure === 'owner' && previous) ownerCurrent = false;
            }),
          bind: captured =>
            failure === 'closing-source' && captures.length === 4 && captured === captures[3]
              ? Effect.fail(SemanticSessionFault.make({reason: 'stale'}))
              : Effect.void,
          prepared: (result, rows) =>
            Effect.sync(() => {
              associated = result;
              expect(rows[0].capture).toBe(captures[0]);
            }),
        }),
      );
      const actual = yield* session.upsert(basis, text, 'typescript', 1000);
      events.length = 0;
      const result = yield* session
        .prepare('rename', actual, {line: 0, character: 7}, 'renamed', 1000)
        .pipe(Effect.exit);
      if (failure === 'owner') expect(events).toEqual(['verify', 'owner']);
      else {
        expect(events).toEqual(
          failure === 'closing-source'
            ? ['verify', 'owner', 'verify', 'textDocument/didOpen', 'verify']
            : ['verify', 'owner', 'verify', 'textDocument/didOpen', 'verify', 'verify'],
        );
        expect(captures).toHaveLength(failure === 'closing-source' ? 4 : 5);
      }
      if (failure) {
        expect(result._tag).toBe('Failure');
        expect(associated).toBeUndefined();
        expect(yield* session.available).toBe(false);
      } else {
        expect(result._tag).toBe('Success');
        if (result._tag === 'Success') expect(result.value).toBe(associated);
      }
    }
  }).pipe(
    // oxlint-disable-next-line effecttsgo/strict-effect-provide -- Native ownership and file paths use the Windows protocol model.
    Effect.provide(BunPath.layerWin32),
  ),
);

effectIt.effect.prop(
  'uses Windows absolute paths and decoded URI project membership while refusing drive-relative and sibling paths',
  [Schema.Int.check(Schema.isBetween({minimum: 1, maximum: 24})), Schema.Boolean],
  ([suffix, foreign]) =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const root = `C:\\workspace ${suffix}`;
      const file = path.join(root, 'target é.ts');
      const uri = (yield* path.toFileUrl(file)).href;
      const worktree = (yield* path.toFileUrl(root)).href;
      expect(yield* path.fromFileUrl(new URL(uri))).toBe(file);
      const text = 'const target = 1;';
      const basis = observation(text, {
        worktree,
        project: worktree,
        uri,
        documentVersion: null,
        view: {kind: 'disk', id: 'disk', owner: 'host', epoch: 0},
      });
      const selectedFile = foreign ? path.join(root + '-neighbor', 'target é.ts') : file;
      const qualified = {
        tsserver: 'C:\\SDK\\typescript\\tsserver.js',
        compiler: 'C:\\SDK\\typescript\\typescript.js',
        configuration: EffectString.replaceAll('\\', '/')(path.join(root, 'tsconfig.json')),
        files: [EffectString.replaceAll('\\', '/')(selectedFile)],
      };
      const client = fakeClient(
        method =>
          method === 'textDocument/rename'
            ? Effect.succeed({
                changes: {
                  [uri]: [{range: {start: {line: 0, character: 6}, end: {line: 0, character: 12}}, newText: 'renamed'}],
                },
              })
            : Effect.succeed(null),
        qualified,
      );
      const input = {
        ...options(basis),
        ...qualified,
        sourceRoot: 'C:\\SDK\\typescript',
        captureEditSource: () =>
          Effect.succeed({uri, text, content: basis.content, identity: 'synthetic-windows-path-model'}),
      };
      let policyCalls = 0;
      const invalid = yield* makeTypeScriptSessionWithPath(client, {
        ...input,
        tsserver: 'C:relative\\tsserver.js',
        verifyPolicy: Effect.sync(() => {
          policyCalls++;
        }),
      }).pipe(Effect.result);
      expect(invalid._tag).toBe('Failure');
      expect(policyCalls).toBe(0);
      const session = yield* makeTypeScriptSessionWithPath(client, input);
      const opened = yield* session.upsert(basis, text, 'typescript', 1000).pipe(Effect.result);
      expect(opened._tag).toBe(foreign ? 'Failure' : 'Success');
      if (opened._tag === 'Success') {
        const prepared = yield* session.prepare('rename', opened.success, {line: 0, character: 7}, 'renamed', 1000);
        expect(prepared).toMatchObject({
          status: 'ok',
          items: [{kind: 'prepared-edit', sourceBasis: 'pre-request-synchronized-text-v1'}],
        });
      }
    }).pipe(
      // oxlint-disable-next-line effecttsgo/strict-effect-provide -- Explicit Win32 path-only model, no OS/provider execution.
      Effect.provide(BunPath.layerWin32),
    ),
  {arbitrary: {runs: 24}},
);
