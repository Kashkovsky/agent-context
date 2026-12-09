import * as HostProfile from '../../src/semantic/host_profile.js';
import {ChildEnvironmentPolicy} from '@threadnote/platform/child-environment-policy';
import {CommandExecutor} from '@threadnote/platform/command';
import {cryptoLayer} from '@threadnote/platform/crypto';
import {LspFault} from '../../src/semantic/lsp_transport.js';
import {it} from '@effect/vitest';
import {TestClock} from 'effect/testing';
import {
  changeTimeoutRefusal,
  semanticAgentChangeDefaultMilliseconds,
  semanticAgentChangeLimits,
  SemanticChangeTimeoutObservation,
  SemanticProposalHandle,
} from '../../src/semantic/agent_change_protocol.js';
import {
  Array as EffectArray,
  Deferred,
  Effect,
  Fiber,
  FileSystem,
  Layer,
  Path,
  Schema,
  String as EffectString,
} from 'effect';
import * as BunFileSystem from '@effect/platform-bun/BunFileSystem';
import * as BunPath from '@effect/platform-bun/BunPath';
import {expect, vi} from 'vitest';
import type {RuntimeConfig} from '@threadnote/workspace/config';
import {sha256HexSync} from '@threadnote/platform/sha256';
import {nativeTypeScriptAssetPins} from '@threadnote/graph/typescript_native_asset_pins';
import {canonicalFileUri, type Observation, type QueryOutcome} from '@threadnote/semantic/contracts';
import {SemanticSessionFault, type SemanticSession} from '../../src/semantic/provider.js';
import {makeSemanticAgentChanges, runSemanticAgentChangeWith} from '../../src/semantic/agent_changes.js';
import {semanticHostProfileName} from '../../src/semantic/host_profile.js';
import {semanticProposalStoreLimits} from '../../src/semantic/proposal_store.js';
import type {SemanticAgentQueryHost} from '../../src/semantic/agent_queries.js';
import {TestSystemInfoLayer} from '../helpers/system-layer.js';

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

const io = Layer.mergeAll(
  BunFileSystem.layer,
  BunPath.layer,
  TestSystemInfoLayer,
  cryptoLayer,
  Layer.succeed(ChildEnvironmentPolicy, {sanitizeExternal: env => env, preserveIntendedChild: env => env}),
  Layer.succeed(
    CommandExecutor,
    CommandExecutor.of({
      execute: () => Effect.die('Unexpected command'),
      executeStreaming: () => Effect.die('Unexpected command'),
    }),
  ),
);
const fixture = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directory = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({prefix: 'tn-proposal-auth-'}));
  const root = path.join(directory, 'repository');
  const home = path.join(directory, 'private');
  yield* fs.makeDirectory(root);
  yield* fs.writeFileString(path.join(root, 'a.ts'), 'export const target = 1;');
  yield* fs.makeDirectory(path.join(home, 'semantic', 'profiles'), {recursive: true, mode: 0o700});
  const config: RuntimeConfig = {
    account: 'local',
    user: 'tester',
    agentId: 'test',
    agentContextHome: home,
    manifestPath: path.join(home, 'manifest.json'),
  };
  const worktree = (yield* path.toFileUrl(root)).href;
  yield* trustProtocolProfile(config, worktree);
  const profileFile = path.join(home, 'semantic', 'profiles', semanticHostProfileName(config, worktree));
  const profile = {
    version: 1,
    enabled: true,
    worktree,
    catalog: {
      nativeCandidate: {
        executable: '/fixture/tsc',
        executableDigest: sha256HexSync('native-compiler'),
        version: '7.1.0-beta',
        sdkDirectory: '/fixture/typescript',
        sdkTreeDigest: sha256HexSync('sdk'),
        sourceCommit: '3e9236361fa97a9e6c685f4833ac457ae2d8c50a',
        sourceTree: '2a322d5d8eefb3b2f295c5ed6398de7237f6249a',
        overlaySha256: nativeTypeScriptAssetPins.provenance.overlaySha256,
      },
    },
  };
  yield* fs.writeFileString(profileFile, JSON.stringify(profile), {mode: 0o600});
  const request = {
    version: 1,
    action: 'prepare',
    callerCwd: root,
    file: 'a.ts',
    language: 'typescript',
    operation: 'rename',
    position: {line: 0, character: 13},
    newName: 'renamed',
  };
  return {fs, path, home, worktree, config, request, profile, profileFile};
});
it.effect('rejects caller-supplied authority and unqualified code actions before provider dispatch', () =>
  Effect.gen(function* () {
    const f = yield* fixture;
    let calls = 0;
    const host: SemanticAgentQueryHost = {
      runtimeIdentity: Effect.succeed(sha256HexSync('runtime')),
      connect: () =>
        Effect.sync(() => {
          calls++;
          return {request: () => Effect.succeed({status: 'unexpected'})};
        }),
    };
    for (const extra of [
      {writeAuthorized: true},
      {operations: []},
      {principal: 'administrator'},
      {diagnostic: {origin: 'service'}},
    ]) {
      expect(yield* runSemanticAgentChangeWith(host, f.config, {...f.request, ...extra})).toMatchObject({
        status: 'invalid-request',
        applicable: false,
      });
    }
    expect(yield* runSemanticAgentChangeWith(host, f.config, {...f.request, operation: 'code-action'})).toMatchObject({
      status: 'invalid-request',
      applicable: false,
    });
    expect(calls).toBe(0);
  }).pipe(
    // oxlint-disable-next-line effecttsgo/strict-effect-provide -- Scoped filesystem/profile boundary test.
    Effect.provide(io),
  ),
);
it.effect('explicit saved-disk selector and omitted default dispatch the same canonical request', () =>
  Effect.gen(function* () {
    const f = yield* fixture;
    const requests: unknown[] = [];
    const host: SemanticAgentQueryHost = {
      runtimeIdentity: Effect.succeed(sha256HexSync('runtime')),
      connect: () =>
        Effect.succeed({
          request: body =>
            Effect.sync(() => {
              requests.push(body);
              return {version: 1, status: 'ok'};
            }),
        }),
    };
    expect(yield* runSemanticAgentChangeWith(host, f.config, f.request)).toEqual(
      yield* runSemanticAgentChangeWith(host, f.config, {...f.request, view: 'disk'}),
    );
    expect(requests).toHaveLength(2);
    expect(requests[0]).toEqual(requests[1]);
  }).pipe(
    // oxlint-disable-next-line effecttsgo/strict-effect-provide -- Scoped filesystem/profile boundary test.
    Effect.provide(io),
  ),
);
it.effect('rechecks protected read authorization after retrieval before exposing retained source', () =>
  Effect.gen(function* () {
    const f = yield* fixture;
    const host: SemanticAgentQueryHost = {
      runtimeIdentity: Effect.succeed(sha256HexSync('runtime')),
      connect: () =>
        Effect.succeed({
          request: () =>
            f.fs.writeFileString(f.profileFile, JSON.stringify({...f.profile, enabled: false})).pipe(
              Effect.as({version: 1, status: 'ok', retainedSource: 'PRIVATE_SOURCE_SENTINEL'}),
              Effect.mapError(() => LspFault.make({code: 'protocol'})),
            ),
        }),
    };
    const handle = {
      id: sha256HexSync('id'),
      digest: sha256HexSync('digest'),
      capability: sha256HexSync('read-capability'),
    };
    const result = yield* runSemanticAgentChangeWith(host, f.config, {
      version: 1,
      action: 'status',
      callerCwd: f.request.callerCwd,
      handle,
    });
    expect(result).toMatchObject({applicable: false});
    expect(JSON.stringify(result)).not.toContain('PRIVATE_SOURCE_SENTINEL');
    expect(JSON.stringify(result)).not.toContain(handle.capability);
  }).pipe(
    // oxlint-disable-next-line effecttsgo/strict-effect-provide -- Scoped filesystem/profile boundary test.
    Effect.provide(io),
  ),
);

it.effect.skipIf(process.platform === 'win32')(
  'rolls back failed publication quotas and fences the initiating view after provider use (POSIX protocol fixture)',
  () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      const path = yield* Path.Path;
      const worktree = canonicalFileUri((yield* path.toFileUrl(f.request.callerCwd)).href);
      const uri = canonicalFileUri((yield* path.toFileUrl(path.join(f.request.callerCwd, 'a.ts'))).href);
      const text = 'export const target = 1;';
      const identity = yield* f.fs.stat(path.join(f.request.callerCwd, 'a.ts'));
      if (identity.ino._tag !== 'Some') return yield* Effect.die('Fixture requires an actual file identity');
      const observed: Observation = {
        version: 1,
        repository: 'repo',
        worktree,
        project: worktree,
        uri,
        configuration: sha256HexSync('config'),
        toolchain: sha256HexSync('tools'),
        provider: {id: 'typescript-native', version: '7.1.0-beta', generation: 1},
        view: {kind: 'disk', id: 'disk', owner: 'test', epoch: 0},
        content: sha256HexSync(text),
        documentVersion: null,
        projectEpoch: 0,
      };
      const outcome: QueryOutcome = {
        version: 1,
        status: 'ok',
        evidence: {
          basis: 'semantic',
          observation: observed,
          scope: 'project',
          completeness: 'complete',
          limitations: [],
        },
        items: [
          {
            kind: 'prepared-edit',
            operation: 'rename',
            sourceBasis: 'pre-request-synchronized-text-v1',
            files: [
              {
                observation: observed,
                beforeText: text,
                edits: [{range: {start: {line: 0, character: 13}, end: {line: 0, character: 19}}, newText: 'renamed'}],
                precondition: {
                  sourceKind: 'disk',
                  rawDigest: observed.content,
                  encoding: 'utf-8',
                  physicalIdentity: JSON.stringify([String(identity.dev), String(identity.ino.value)]),
                  owner: 'test',
                  documentVersion: null,
                },
              },
            ],
          },
        ],
      };
      let actionCalls = 0;
      let quickfix = false;
      const blockedChoice = {
        kind: 'action-choice',
        title: 'Opaque command',
        actionKind: 'quickfix',
        disabled: null,
        command: true,
        qualified: false,
        selector: sha256HexSync('command'),
        queryDigest: sha256HexSync('query'),
        blocker: 'command',
      };
      const preparedAction = yield* Schema.decodeUnknownEffect(Schema.Record(Schema.String, Schema.Json))(
        outcome.items[0],
      );
      let preparation: QueryOutcome = outcome;
      const session: SemanticSession = {
        actions: (_observation, _query, _milliseconds, selection) =>
          Effect.sync(() => {
            actionCalls++;
            return {
              ...outcome,
              items: quickfix
                ? selection
                  ? [
                      {
                        ...preparedAction,
                        operation: 'code-action',
                        qualification: 'qualified-text-only',
                        operations: [
                          {
                            kind: 'text',
                            uri,
                            version: null,
                            edits: [
                              {
                                range: {start: {line: 0, character: 13}, end: {line: 0, character: 19}},
                                newText: 'renamed',
                              },
                            ],
                            target: 0,
                          },
                        ],
                      },
                    ]
                  : [{...blockedChoice, title: 'Quickfix', command: false, qualified: true, blocker: null}]
                : selection
                  ? [{kind: 'action-result', status: 'unsupported', reason: 'command'}, blockedChoice]
                  : [blockedChoice],
            };
          }),
        prepare: () => Effect.succeed(preparation),
        upsert: () => Effect.die('Unexpected upsert'),
        query: () => Effect.die('Unexpected query'),
        diagnostics: () => Effect.die('Unexpected diagnostics'),
        project: () => Effect.succeed({configuration: '/unused/tsconfig.json'}),
        observation: () => Effect.succeed(observed),
        available: Effect.succeed(true),
        invalidate: Effect.void,
        close: Effect.succeed({
          code: 0,
          drained: true,
          forced: false,
          stdioClosed: true,
          fault: undefined,
          graceful: true,
        }),
      };
      let stale = false;
      let invalidateAfterUse = false;
      let privateProof = false;
      let rejectPublication = false;
      let finalAssertions = 0;
      let observationPurpose: 'disk-publication' | undefined;
      let closingObservation = () => Effect.succeed(stale ? undefined : observed);
      let profileStat: () => Effect.Effect<void> = () => Effect.void;
      const timedFs: FileSystem.FileSystem = {
        ...f.fs,
        stat: file => (file === f.profileFile ? profileStat() : Effect.void).pipe(Effect.andThen(f.fs.stat(file))),
      };
      const directory = path.join(f.request.callerCwd, 'private-preview');
      const changes = yield* makeSemanticAgentChanges(
        {
          attach: () => Effect.succeed({observation: observed}),
          use: (_observation, _milliseconds, run) =>
            run(session).pipe(
              Effect.tap(() =>
                Effect.sync(() => {
                  if (invalidateAfterUse) stale = true;
                }),
              ),
            ),
          usePrepared: (_observation, _milliseconds, run) =>
            run(session).pipe(
              Effect.map(result => {
                if (!privateProof) return {kind: 'ordinary' as const, outcome: result};
                return {
                  kind: 'writer-prepared' as const,
                  outcome: result,
                  privateSourceRows: [
                    {capture: {uri, text, content: observed.content, identity: 'private-first'}, observation: observed},
                  ],
                  assertCurrentSync: () => {
                    finalAssertions++;
                    if (rejectPublication) throw SemanticSessionFault.make({reason: 'stale'});
                  },
                };
              }),
              Effect.tap(() =>
                Effect.sync(() => {
                  if (invalidateAfterUse) stale = true;
                }),
              ),
            ),
          observe: (_observation, _milliseconds, purpose) =>
            Effect.sync(() => {
              observationPurpose = purpose;
            }).pipe(Effect.andThen(closingObservation)),
        },
        {directory, profileHome: f.home, worktree, runtimeIdentity: sha256HexSync('runtime')},
      ).pipe(Effect.provideService(FileSystem.FileSystem, timedFs));
      const request = {
        version: 1 as const,
        worktree,
        profile: sha256HexSync(JSON.stringify(f.profile)),
        principal: EffectString.slice(0, -5)(semanticHostProfileName(f.config, worktree)),
        action: 'prepare' as const,
        project: worktree,
        uri,
        language: 'typescript' as const,
        operation: 'rename' as const,
        position: {line: 0, character: 14},
        newName: 'renamed',
        milliseconds: 10000,
        maxBytes: 1024,
      };
      const refusal = {
        version: 1,
        status: 'unsupported',
        reason: 'Provider cannot rename this occurrence',
        evidence: outcome.evidence,
      } as const;
      preparation = refusal;
      expect(yield* changes.execute({...request, maxBytes: 8192}, observed)).toEqual({
        ...refusal,
        applicable: false,
        writerAuthorityRequired: true,
      });
      preparation = outcome;
      for (let attempt = 0; attempt < 33; attempt++)
        expect(yield* changes.execute(request, observed)).toMatchObject({status: 'budget-exceeded', applicable: false});
      const blobs = () =>
        f.fs
          .readDirectory(path.join(directory, 'proposals'))
          .pipe(Effect.map(names => EffectArray.filter(names, name => /^[a-f0-9]{64}\.json$/u.test(name))));
      expect(yield* blobs()).toEqual([]);
      invalidateAfterUse = true;
      expect(yield* changes.execute({...request, maxBytes: 8192}, observed)).toMatchObject({
        status: 'stale',
        applicable: false,
      });
      expect(observationPurpose).toBeUndefined();
      expect(yield* blobs()).toEqual([]);
      stale = false;
      invalidateAfterUse = false;
      privateProof = true;
      rejectPublication = true;
      expect(yield* changes.execute({...request, maxBytes: 8192}, observed)).toMatchObject({status: 'stale'});
      expect(finalAssertions).toBe(1);
      expect(yield* blobs()).toEqual([]);
      rejectPublication = false;
      const prepared = yield* changes.execute({...request, maxBytes: 8192}, observed);
      expect(observationPurpose).toBe('disk-publication');
      expect(finalAssertions).toBe(2);
      expect(JSON.stringify(prepared)).not.toContain('private-first');
      privateProof = false;
      expect(prepared).toMatchObject({status: 'ok', applicable: false, writerAuthorityRequired: true});
      const {handle} = yield* Schema.decodeUnknownEffect(
        Schema.Struct({handle: Schema.Struct({id: Schema.String, capability: Schema.String, digest: Schema.String})}),
      )(prepared);
      const otherConfig = {...f.config, user: 'other-user'};
      const otherFile = path.join(f.home, 'semantic', 'profiles', semanticHostProfileName(otherConfig, worktree));
      yield* f.fs.writeFileString(otherFile, JSON.stringify(f.profile), {mode: 0o600});
      yield* trustProtocolProfile(otherConfig, worktree);
      const changeContext = yield* Effect.context<Effect.Services<ReturnType<typeof changes.execute>>>();
      const endpointHost: SemanticAgentQueryHost = {
        runtimeIdentity: Effect.succeed(sha256HexSync('runtime')),
        connect: () =>
          Effect.succeed({
            request: body =>
              body.operation === 'agent-change'
                ? changes.execute(body.request, observed).pipe(
                    Effect.provideContext(changeContext),
                    Effect.flatMap(Schema.decodeUnknownEffect(Schema.Json)),
                    Effect.mapError(() => LspFault.make({code: 'protocol'})),
                  )
                : Effect.die('Unexpected operation'),
          }),
      };
      const foreign = yield* runSemanticAgentChangeWith(endpointHost, otherConfig, {
        version: 1,
        callerCwd: f.request.callerCwd,
        action: 'status',
        handle,
      });
      expect(foreign).toMatchObject({status: 'stale', applicable: false, writerAuthorityRequired: true});
      expect(foreign).not.toHaveProperty('page');
      const action = {
        version: 1,
        callerCwd: f.request.callerCwd,
        action: 'prepare',
        operation: 'code-action',
        file: 'a.ts',
        language: 'typescript',
        range: {start: {line: 0, character: 0}, end: {line: 0, character: 0}},
      };
      const listed = yield* runSemanticAgentChangeWith(endpointHost, f.config, action);
      const {choices} = yield* Schema.decodeUnknownEffect(
        Schema.Struct({choices: Schema.Array(Schema.Struct({choiceHandle: Schema.String}))}),
      )(listed);
      expect(actionCalls).toBe(1);
      const selected = {...action, choiceHandle: choices[0].choiceHandle};
      expect(yield* runSemanticAgentChangeWith(endpointHost, otherConfig, selected)).toMatchObject({status: 'stale'});
      expect(actionCalls).toBe(1);
      expect(yield* runSemanticAgentChangeWith(endpointHost, f.config, selected)).toMatchObject({
        status: 'unsupported',
        reason: 'command',
      });
      expect(actionCalls).toBe(2);
      quickfix = true;
      const quickfixList = yield* runSemanticAgentChangeWith(endpointHost, f.config, action);
      const retained = yield* Schema.decodeUnknownEffect(
        Schema.Struct({choices: Schema.Array(Schema.Struct({choiceHandle: Schema.String}))}),
      )(quickfixList);
      const actionProposal = yield* runSemanticAgentChangeWith(endpointHost, f.config, {
        ...action,
        choiceHandle: retained.choices[0].choiceHandle,
      });
      expect(actionProposal).toMatchObject({status: 'ok', applicable: false, writerAuthorityRequired: true});
      expect(actionProposal).toHaveProperty('handle');
      const actionHandle = yield* Schema.decodeUnknownEffect(
        Schema.Struct({handle: Schema.Struct({id: Schema.String, capability: Schema.String, digest: Schema.String})}),
      )(actionProposal);
      const actionStatus = yield* runSemanticAgentChangeWith(endpointHost, f.config, {
        version: 1,
        callerCwd: f.request.callerCwd,
        action: 'status',
        handle: actionHandle.handle,
      });
      expect(actionStatus).toMatchObject({status: 'ok', applicable: false, writerAuthorityRequired: true});
      expect(actionStatus).toHaveProperty('page');
      expect(
        yield* runSemanticAgentChangeWith(endpointHost, f.config, {
          version: 1,
          callerCwd: f.request.callerCwd,
          action: 'preflight',
          handle: actionHandle.handle,
        }),
      ).toMatchObject({status: 'ok', applicable: false, writerAuthorityRequired: true, conflicts: []});

      expect(yield* blobs()).toHaveLength(2);
      const observing = yield* Deferred.make<void>();
      closingObservation = () => Deferred.succeed(observing, undefined).pipe(Effect.andThen(Effect.never));
      const currentnessTimeout = yield* Effect.forkChild(
        changes.execute({...request, milliseconds: 100, maxBytes: 8192}, observed),
      );
      yield* Deferred.await(observing);
      yield* TestClock.adjust(100);
      expect(yield* Fiber.join(currentnessTimeout)).toMatchObject({
        status: 'timeout',
        applicable: false,
        writerAuthorityRequired: true,
        diagnostic: {origin: 'service', phase: 'source-currentness', cleanup: 'unobserved'},
      });
      expect(yield* blobs()).toHaveLength(2);

      const firstScope = yield* Deferred.make<void>();
      const finalScope = yield* Deferred.make<void>();
      let publicationStarted = false;
      let profileChecks = 0;
      closingObservation = () =>
        Effect.sync(() => {
          publicationStarted = true;
          return observed;
        });
      profileStat = () =>
        Effect.gen(function* () {
          if (!publicationStarted) return;
          profileChecks++;
          if (profileChecks === 1) {
            yield* Deferred.succeed(firstScope, undefined);
            yield* Effect.sleep(20);
          }
          if (profileChecks === 3) {
            yield* Deferred.succeed(finalScope, undefined);
            return yield* Effect.never;
          }
        });
      const publicationTimeout = yield* Effect.forkChild(
        changes.execute({...request, milliseconds: 100, maxBytes: 8192}, observed),
      );
      yield* Deferred.await(firstScope);
      yield* TestClock.adjust(20);
      yield* Deferred.await(finalScope);
      yield* TestClock.adjust(80);
      expect(yield* Fiber.join(publicationTimeout)).toMatchObject({
        status: 'timeout',
        applicable: false,
        writerAuthorityRequired: true,
        diagnostic: {
          origin: 'service',
          phase: 'publication',
          elapsedMilliseconds: 100,
          phaseElapsedMilliseconds: 100,
          budgetMilliseconds: 100,
          remainingMilliseconds: 0,
          cleanup: 'unobserved',
        },
      });
      expect(profileChecks).toBe(3);
      expect(yield* blobs()).toHaveLength(2);
      expect(yield* f.fs.readFileString(path.join(f.request.callerCwd, 'a.ts'))).toBe(text);
    }).pipe(
      // oxlint-disable-next-line effecttsgo/strict-effect-provide -- Narrow publication filesystem and coordinator seam.
      Effect.provide(io),
    ),
);

const proveSavedProposalClosure = (language: 'java' | 'go') =>
  Effect.gen(function* () {
    const f = yield* fixture;
    const isJava = language === 'java';
    const text = isJava ? 'class Target {}' : 'type Target struct{}';
    const names = isJava ? ['A.java', 'B.java'] : ['a.go', 'b.go'];
    const start = isJava ? 6 : 5;
    const targets = yield* Effect.forEach(names, name =>
      Effect.gen(function* () {
        const file = f.path.join(f.request.callerCwd, name);
        yield* f.fs.writeFileString(file, text);
        const stat = yield* f.fs.stat(file);
        if (stat.ino._tag !== 'Some') return yield* Effect.die('Fixture requires a physical source file');
        const observation: Observation = {
          version: 1,
          repository: 'repo',
          worktree: f.worktree,
          project: f.worktree,
          uri: canonicalFileUri((yield* f.path.toFileUrl(file)).href),
          configuration: sha256HexSync('configuration'),
          toolchain: sha256HexSync('tools'),
          provider: isJava
            ? {id: 'jdtls', version: '1.63.0-SNAPSHOT', generation: 1}
            : {id: 'gopls', version: 'v0.24.0', generation: 1},
          view: {kind: 'disk', id: 'disk', owner: 'test', epoch: 0},
          content: sha256HexSync(text),
          documentVersion: null,
          projectEpoch: 0,
        };
        return {
          observation,
          beforeText: text,
          edits: [
            {range: {start: {line: 0, character: start}, end: {line: 0, character: start + 6}}, newText: 'Renamed'},
          ],
          precondition: {
            sourceKind: 'disk',
            rawDigest: observation.content,
            encoding: 'utf-8',
            physicalIdentity: JSON.stringify([String(stat.dev), String(stat.ino.value)]),
            owner: observation.view.owner,
            documentVersion: null,
          },
        };
      }),
    );
    const [initiating, other] = targets;
    const observed = initiating.observation;
    const closingOrder = [other.observation.uri, observed.uri];
    const publicOrder = isJava ? closingOrder : [observed.uri, ...closingOrder];
    const observations: string[] = [];
    let files = targets;
    let rejectInitiating = false;
    const changes = yield* makeSemanticAgentChanges(
      {
        attach: () => Effect.succeed({observation: observed}),
        use: () => Effect.die('Unexpected provider query'),
        usePrepared: () =>
          Effect.succeed({
            kind: 'ordinary',
            outcome: {
              version: 1,
              status: 'ok',
              evidence: {
                basis: 'semantic',
                observation: observed,
                scope: 'project',
                completeness: 'complete',
                limitations: [],
              },
              items: [{kind: 'prepared-edit', operation: 'rename', sourceBasis: 'immutable-provider-input-v1', files}],
            },
          }),
        observe: observation =>
          Effect.suspend(() => {
            observations.push(observation.uri);
            return rejectInitiating && observation.uri === observed.uri
              ? LspFault.make({code: 'rejected'})
              : Effect.succeed(observation);
          }),
      },
      {
        directory: f.path.join(f.home, 'previews'),
        profileHome: f.home,
        worktree: f.worktree,
        runtimeIdentity: sha256HexSync('runtime'),
      },
    );
    const common = {
      version: 1 as const,
      worktree: f.worktree,
      profile: sha256HexSync(JSON.stringify(f.profile)),
      principal: EffectString.slice(0, -5)(semanticHostProfileName(f.config, f.worktree)),
      milliseconds: 10000,
      maxBytes: 8192,
    };
    const prepare = changes
      .execute({
        ...common,
        action: 'prepare',
        project: f.worktree,
        uri: observed.uri,
        language,
        operation: 'rename',
        position: {line: 0, character: 8},
        newName: 'Renamed',
      })
      .pipe(Effect.flatMap(Schema.decodeUnknownEffect(Schema.Struct({handle: SemanticProposalHandle}))));
    const {handle} = yield* prepare;
    const status = {...common, action: 'status' as const, handle};
    observations.length = 0;
    expect(yield* changes.execute(status)).toMatchObject({
      status: 'ok',
      applicable: false,
      writerAuthorityRequired: true,
    });
    expect(observations).toEqual(publicOrder);

    observations.length = 0;
    const preflight = {...status, action: 'preflight' as const};
    expect(yield* changes.execute(preflight)).toMatchObject({
      status: 'ok',
      applicable: false,
      writerAuthorityRequired: true,
    });
    expect(observations).toEqual(publicOrder);

    const resolve = {...status, action: 'resolve-for-writer' as const};
    observations.length = 0;
    expect(yield* changes.execute(resolve)).toMatchObject({status: 'writer-proposal'});
    expect(observations).toEqual(closingOrder);

    observations.length = 0;
    const initiatingFile = f.path.join(f.request.callerCwd, names[0]);
    yield* f.fs.chmod(initiatingFile, 0o400);
    expect(yield* changes.execute(preflight)).toMatchObject({
      status: 'conflict',
      conflicts: [{uri: observed.uri, reason: 'readonly'}],
    });
    expect(observations).toEqual(closingOrder);
    yield* f.fs.chmod(initiatingFile, 0o600);

    observations.length = 0;
    rejectInitiating = true;
    expect(yield* changes.execute(status)).toMatchObject({
      status: 'stale',
      conflicts: [
        {uri: observed.uri, reason: 'source-unavailable'},
        {uri: observed.uri, reason: 'view-stale'},
      ],
    });
    expect(observations).toEqual(isJava ? [...closingOrder, observed.uri] : publicOrder);
    observations.length = 0;
    expect(yield* changes.execute(resolve)).toMatchObject({status: 'stale'});
    expect(observations).toEqual([...closingOrder, observed.uri]);

    rejectInitiating = false;
    files = [other];
    const absent = yield* prepare;
    observations.length = 0;
    expect(yield* changes.execute({...status, handle: absent.handle})).toMatchObject({status: 'ok'});
    expect(observations).toEqual(closingOrder);
    observations.length = 0;
    expect(yield* changes.execute({...resolve, handle: absent.handle})).toMatchObject({status: 'writer-proposal'});
    expect(observations).toEqual(closingOrder);

    yield* f.fs.writeFileString(f.path.join(f.request.callerCwd, names[1]), 'Changed');
    expect(yield* changes.execute(status)).toMatchObject({
      status: 'stale',
      conflicts: [{uri: other.observation.uri, reason: 'source-changed'}],
    });
    expect(yield* changes.execute(resolve)).toMatchObject({status: 'stale'});
    yield* TestClock.adjust(semanticProposalStoreLimits.ttlMilliseconds);
    observations.length = 0;
    expect(yield* changes.execute(status)).toMatchObject({status: 'stale'});
    expect(yield* changes.execute(resolve)).toMatchObject({status: 'stale'});
    expect(observations).toEqual([]);
  }).pipe(
    // oxlint-disable-next-line effecttsgo/strict-effect-provide -- Narrow private-profile, proposal and coordinator test.
    Effect.provide(io),
  );

it.effect.skipIf(process.platform === 'win32')('closes a saved Java proposal with the current initiating target', () =>
  proveSavedProposalClosure('java'),
);
it.effect.skipIf(process.platform === 'win32')(
  'reuses the current Go initiating target only for private writer resolution',
  () => proveSavedProposalClosure('go'),
);

it.effect('retains every ordered raw resource effect, refuses the whole preflight and rejects escaped targets', () =>
  Effect.gen(function* () {
    const f = yield* fixture;
    const uri = f.worktree + '/a.ts';
    const text = yield* f.fs.readFileString(f.path.join(f.request.callerCwd, 'a.ts'));
    const observed: Observation = {
      version: 1,
      repository: 'repo',
      worktree: f.worktree,
      project: f.worktree,
      uri,
      configuration: sha256HexSync('config'),
      toolchain: sha256HexSync('tools'),
      provider: {id: 'typescript-native', version: '7.1.0-beta', generation: 1},
      view: {kind: 'disk', id: 'disk', owner: 'test', epoch: 0},
      content: sha256HexSync(text),
      documentVersion: null,
      projectEpoch: 0,
    };
    const evidence = {
      basis: 'semantic' as const,
      observation: observed,
      scope: 'project',
      completeness: 'partial' as const,
      limitations: [],
    };
    const edit = {
      range: {start: {line: 0, character: 0}, end: {line: 0, character: 0}},
      newText: '// preview\n',
      annotationId: 'review',
    };
    let operations: Schema.Json[] = [
      {kind: 'text', uri, version: 1, edits: [edit], target: null},
      {kind: 'create', uri: f.worktree + '/new.ts', options: {ignoreIfExists: true}, annotationId: 'review'},
      {kind: 'text', uri: f.worktree + '/new.ts', version: null, edits: [edit], target: null},
      {kind: 'rename', oldUri: f.worktree + '/new.ts', newUri: f.worktree + '/renamed.ts', options: {overwrite: false}},
      {kind: 'delete', uri, options: {ignoreIfNotExists: false}},
      {kind: 'text', uri, version: 2, edits: [edit], target: null},
    ];
    const annotation = {review: {label: 'Review complete unsupported effect', needsConfirmation: true}};
    const choice = {
      kind: 'action-choice',
      title: 'Move resource',
      actionKind: 'refactor',
      disabled: null,
      command: false,
      qualified: false,
      selector: sha256HexSync('raw'),
      queryDigest: sha256HexSync('query'),
      blocker: 'unsupported-operation-sequence',
    };
    const session: SemanticSession = {
      actions: (_observation, _query, _milliseconds, selected) =>
        Effect.succeed({
          version: 1,
          status: 'ok',
          evidence,
          items: selected
            ? [
                {
                  kind: 'prepared-edit',
                  operation: 'code-action',
                  sourceBasis: 'unqualified-operation-sequence-v1',
                  qualification: 'unsupported-operation-sequence',
                  files: [],
                  operations,
                  changeAnnotations: annotation,
                },
              ]
            : [choice],
        }),
      prepare: () => Effect.die('Unexpected rename'),
      upsert: () => Effect.die('Unexpected upsert'),
      query: () => Effect.die('Unexpected query'),
      diagnostics: () => Effect.die('Unexpected diagnostics'),
      project: () => Effect.succeed({configuration: observed.configuration}),
      observation: () => Effect.succeed(observed),
      available: Effect.succeed(true),
      invalidate: Effect.void,
      close: Effect.succeed({
        code: 0,
        drained: true,
        forced: false,
        stdioClosed: true,
        fault: undefined,
        graceful: true,
      }),
    };
    const changes = yield* makeSemanticAgentChanges(
      {
        attach: () => Effect.succeed({observation: observed}),
        use: (_observation, _milliseconds, run) => run(session),
        observe: () => Effect.succeed(observed),
      },
      {
        directory: f.path.join(f.home, 'previews'),
        profileHome: f.home,
        worktree: f.worktree,
        runtimeIdentity: sha256HexSync('runtime'),
      },
    );
    const request = {
      version: 1 as const,
      action: 'prepare' as const,
      worktree: f.worktree,
      project: f.worktree,
      uri,
      profile: sha256HexSync(JSON.stringify(f.profile)),
      principal: EffectString.slice(0, -5)(semanticHostProfileName(f.config, f.worktree)),
      operation: 'code-action' as const,
      language: 'typescript' as const,
      position: {line: 0, character: 0},
      range: {start: {line: 0, character: 0}, end: {line: 0, character: 0}},
      milliseconds: 10000,
      maxBytes: 8192,
    };
    const listing = yield* changes.execute(request, observed);
    const {choices} = yield* Schema.decodeUnknownEffect(
      Schema.Struct({choices: Schema.Array(Schema.Struct({choiceHandle: Schema.String}))}),
    )(listing);
    expect(JSON.stringify(listing)).not.toContain('preview\\n');
    const selected = {...request, choiceHandle: choices[0].choiceHandle};
    const prepared = yield* changes.execute(selected, observed);
    expect(prepared).toMatchObject({
      status: 'unsupported',
      qualification: 'unsupported-operation-sequence',
      targetCount: 0,
      operationCount: 6,
      applicable: false,
      writerAuthorityRequired: true,
    });
    const {handle, page} = yield* Schema.decodeUnknownEffect(
      Schema.Struct({
        handle: Schema.Struct({id: Schema.String, capability: Schema.String, digest: Schema.String}),
        page: Schema.Struct({
          chunks: Schema.Array(Schema.Struct({kind: Schema.String, text: Schema.String})),
          next: Schema.NullOr(Schema.Finite),
        }),
      }),
    )(prepared);
    const chunks = [...page.chunks];
    let next = page.next;
    while (next !== null) {
      const result = yield* changes.execute({...request, action: 'status', handle, offset: next});
      const {page} = yield* Schema.decodeUnknownEffect(
        Schema.Struct({
          page: Schema.Struct({
            chunks: Schema.Array(Schema.Struct({kind: Schema.String, text: Schema.String})),
            next: Schema.NullOr(Schema.Finite),
          }),
        }),
      )(result);
      chunks.push(...page.chunks);
      next = page.next;
    }
    const manifest = JSON.parse(
      EffectArray.join(
        EffectArray.map(chunks, chunk => chunk.text),
        '',
      ),
    );
    expect(manifest.operations).toEqual(operations);
    expect(manifest.changeAnnotations).toEqual(annotation);
    expect(EffectArray.every(chunks, chunk => chunk.kind === 'manifest')).toBe(true);
    expect(yield* changes.execute({...request, action: 'preflight', handle})).toMatchObject({
      status: 'unsupported',
      applicable: false,
      writerAuthorityRequired: true,
      conflicts: [{uri, reason: 'unsupported-operation-sequence'}],
    });
    expect(yield* f.fs.readFileString(f.path.join(f.request.callerCwd, 'a.ts'))).toBe(text);
    expect(yield* f.fs.exists(f.path.join(f.request.callerCwd, 'new.ts'))).toBe(false);
    operations = [{kind: 'delete', uri: 'file:///outside.ts'}];
    expect(yield* changes.execute(selected, observed)).toMatchObject({status: 'conflict', applicable: false});
  }).pipe(
    // oxlint-disable-next-line effecttsgo/strict-effect-provide -- Narrow private-profile, proposal and coordinator test.
    Effect.provide(io),
  ),
);

it.layer(io, {buildPerTest: true})(layerIt => {
  layerIt.effect('attributes concurrent host timeouts to their own last entered boundary', () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      const start = (phase: 'endpoint-connect' | 'endpoint-request') =>
        Effect.gen(function* () {
          const entered = yield* Deferred.make<void>();
          const blocked = Deferred.succeed(entered, undefined).pipe(Effect.andThen(Effect.never));
          const host: SemanticAgentQueryHost = {
            runtimeIdentity: Effect.succeed(sha256HexSync('runtime')),
            connect: () => (phase === 'endpoint-connect' ? blocked : Effect.succeed({request: () => blocked})),
          };
          const pending = yield* Effect.forkChild(
            runSemanticAgentChangeWith(host, f.config, {...f.request, milliseconds: 100}),
          );
          yield* Deferred.await(entered);
          return pending;
        });
      const connecting = yield* start('endpoint-connect');
      const requesting = yield* start('endpoint-request');
      yield* TestClock.adjust(100);
      for (const [pending, phase] of [
        [connecting, 'endpoint-connect'],
        [requesting, 'endpoint-request'],
      ] as const) {
        expect(yield* Fiber.join(pending)).toMatchObject({
          status: 'timeout',
          applicable: false,
          writerAuthorityRequired: true,
          diagnostic: {
            origin: 'host',
            phase,
            elapsedMilliseconds: 100,
            phaseElapsedMilliseconds: 100,
            budgetMilliseconds: 100,
            remainingMilliseconds: 0,
            terminal: 'timeout',
            cleanup: 'unobserved',
          },
        });
      }
      // A later invocation has fresh timing/phase state, even after both previous wrappers expired.
      const next = yield* start('endpoint-request');
      yield* TestClock.adjust(100);
      expect(yield* Fiber.join(next)).toMatchObject({
        diagnostic: {phase: 'endpoint-request', elapsedMilliseconds: 100},
      });
    }),
  );

  layerIt.effect('returns the existing service phase before the original host deadline', () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      const entered = yield* Deferred.make<void>();
      const connecting = yield* Deferred.make<void>();
      const sentBudget = yield* Deferred.make<number>();
      const changes = yield* makeSemanticAgentChanges(
        {
          attach: () => Deferred.succeed(entered, undefined).pipe(Effect.andThen(Effect.never)),
          use: () => Effect.die('Unexpected provider use'),
          observe: () => Effect.die('Unexpected publication'),
        },
        {
          directory: f.path.join(f.home, 'changes'),
          profileHome: f.home,
          worktree: f.worktree,
          runtimeIdentity: sha256HexSync('runtime'),
        },
      );
      const testContext = yield* Effect.context<Effect.Services<ReturnType<typeof changes.execute>>>();
      const host: SemanticAgentQueryHost = {
        runtimeIdentity: Effect.succeed(sha256HexSync('runtime')),
        connect: () =>
          Deferred.succeed(connecting, undefined).pipe(
            Effect.andThen(Effect.sleep(300)),
            Effect.as({
              request: (
                input: Parameters<Effect.Success<ReturnType<SemanticAgentQueryHost['connect']>>['request']>[0],
              ) =>
                Effect.gen(function* () {
                  if (input.operation !== 'agent-change') return yield* Effect.die('Unexpected endpoint request');
                  yield* Deferred.succeed(sentBudget, input.request.milliseconds);
                  const result = yield* changes.execute(input.request).pipe(Effect.provide(testContext));
                  const encoded: unknown = JSON.parse(JSON.stringify(result));
                  return yield* Schema.decodeUnknownEffect(Schema.Json)(encoded).pipe(Effect.orDie);
                }),
            }),
          ),
      };
      const pending = yield* Effect.forkChild(
        runSemanticAgentChangeWith(host, f.config, {...f.request, milliseconds: 10000}),
      );
      yield* Deferred.await(connecting);
      yield* TestClock.adjust(300);
      const serviceMilliseconds = yield* Deferred.await(sentBudget);
      expect(serviceMilliseconds).toBe(9450);
      yield* Deferred.await(entered);
      yield* TestClock.adjust(serviceMilliseconds);
      expect(yield* Fiber.join(pending)).toMatchObject({
        status: 'timeout',
        diagnostic: {
          origin: 'service',
          phase: 'source-attach',
          budgetMilliseconds: serviceMilliseconds,
          cleanup: 'unobserved',
        },
      });
    }),
  );

  layerIt.effect.each(['source-attach', 'provider-use'] as const)(
    'attributes the service timeout at %s without claiming owned cleanup',
    phase =>
      Effect.gen(function* () {
        const f = yield* fixture;
        const entered = yield* Deferred.make<void>();
        const blocked = Deferred.succeed(entered, undefined).pipe(Effect.andThen(Effect.never));
        const changes = yield* makeSemanticAgentChanges(
          {
            attach: observation => (phase === 'source-attach' ? blocked : Effect.succeed({observation})),
            use: () => blocked,
            observe: () => Effect.die('Unexpected publication'),
          },
          {
            directory: f.path.join(f.home, 'changes'),
            profileHome: f.home,
            worktree: f.worktree,
            runtimeIdentity: sha256HexSync('runtime'),
          },
        );
        const pending = yield* Effect.forkChild(
          changes.execute({
            version: 1,
            action: 'prepare',
            worktree: f.worktree,
            project: f.worktree,
            profile: sha256HexSync(JSON.stringify(f.profile)),
            principal: EffectString.slice(0, -5)(semanticHostProfileName(f.config, f.worktree)),
            uri: (yield* f.path.toFileUrl(f.path.join(f.request.callerCwd, 'a.ts'))).href,
            language: 'typescript',
            operation: 'rename',
            position: {line: 0, character: 13},
            newName: 'renamed',
            milliseconds: 100,
            maxBytes: 1024,
          }),
        );
        yield* Deferred.await(entered);
        yield* TestClock.adjust(100);
        expect(yield* Fiber.join(pending)).toMatchObject({
          status: 'timeout',
          applicable: false,
          writerAuthorityRequired: true,
          diagnostic: {
            origin: 'service',
            phase,
            elapsedMilliseconds: 100,
            phaseElapsedMilliseconds: 100,
            budgetMilliseconds: 100,
            remainingMilliseconds: 0,
            terminal: 'timeout',
            cleanup: 'unobserved',
          },
        });
      }),
  );

  layerIt.effect('forwards service timeout attribution unchanged rather than relabelling it as a host expiry', () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      const service = changeTimeoutRefusal({
        origin: 'service',
        phase: 'publication',
        elapsedMilliseconds: 20,
        phaseElapsedMilliseconds: 5,
        budgetMilliseconds: 20,
        remainingMilliseconds: 0,
        terminal: 'timeout',
        cleanup: 'unobserved',
      });
      const host: SemanticAgentQueryHost = {
        runtimeIdentity: Effect.succeed(sha256HexSync('runtime')),
        connect: () => Effect.succeed({request: () => Effect.succeed(service)}),
      };
      expect(yield* runSemanticAgentChangeWith(host, f.config, {...f.request, milliseconds: 100})).toEqual(service);
      const largest = changeTimeoutRefusal({
        ...service.diagnostic,
        elapsedMilliseconds: Number.MAX_SAFE_INTEGER,
        phaseElapsedMilliseconds: Number.MAX_SAFE_INTEGER,
        budgetMilliseconds: 45000,
      });
      expect(new TextEncoder().encode(JSON.stringify(largest)).length).toBeLessThanOrEqual(1024);
      const decode = Schema.decodeUnknownResult(SemanticChangeTimeoutObservation, {onExcessProperty: 'error'});
      expect(decode({...service.diagnostic, origin: 'host', phase: 'endpoint-request'})._tag).toBe('Success');
      expect(decode({...service.diagnostic, origin: 'host', phase: 'source-attach'})._tag).toBe('Failure');
      expect(decode({...service.diagnostic, origin: 'service', phase: 'endpoint-request'})._tag).toBe('Failure');
    }),
  );

  layerIt.effect.prop(
    'never extends the host deadline when endpoint connection takes longer',
    {
      firstDelay: Schema.Int.check(Schema.isBetween({minimum: 1, maximum: 1000})),
      extraDelay: Schema.Int.check(Schema.isBetween({minimum: 1, maximum: 1000})),
    },
    ({firstDelay, extraDelay}) =>
      Effect.gen(function* () {
        const f = yield* fixture;
        const sent = (delay: number) =>
          Effect.gen(function* () {
            const connecting = yield* Deferred.make<void>();
            const budget = yield* Deferred.make<number>();
            const host: SemanticAgentQueryHost = {
              runtimeIdentity: Effect.succeed(sha256HexSync('runtime')),
              connect: () =>
                Deferred.succeed(connecting, undefined).pipe(
                  Effect.andThen(Effect.sleep(delay)),
                  Effect.as({
                    request: (
                      input: Parameters<Effect.Success<ReturnType<SemanticAgentQueryHost['connect']>>['request']>[0],
                    ) =>
                      Effect.gen(function* () {
                        if (input.operation !== 'agent-change') return yield* Effect.die('Unexpected endpoint request');
                        yield* Deferred.succeed(budget, input.request.milliseconds);
                        return {
                          version: 1,
                          status: 'unsupported',
                          reason: 'test endpoint',
                          applicable: false,
                          writerAuthorityRequired: true,
                        };
                      }),
                  }),
                ),
            };
            const pending = yield* Effect.forkChild(
              runSemanticAgentChangeWith(host, f.config, {...f.request, milliseconds: 10000}),
            );
            yield* Deferred.await(connecting);
            yield* TestClock.adjust(delay);
            expect(yield* Fiber.join(pending)).toMatchObject({status: 'unsupported'});
            return yield* Deferred.await(budget);
          });
        const early = yield* sent(firstDelay);
        const late = yield* sent(firstDelay + extraDelay);
        expect(late).toBeLessThan(early);
        expect(early + firstDelay).toBeLessThanOrEqual(10000);
        expect(late + firstDelay + extraDelay).toBeLessThanOrEqual(10000);
      }),
    {arbitrary: {runs: 16}},
  );

  layerIt.effect.prop(
    'keeps timeout metadata finite, private and below the existing minimum response budget',
    {
      privateText: Schema.String.check(Schema.isPattern(/^[a-z]{10,30}$/)),
      milliseconds: Schema.Int.check(Schema.isBetween({minimum: 1, maximum: 45000})),
      observation: SemanticChangeTimeoutObservation,
    },
    ({privateText, milliseconds, observation}) =>
      Effect.gen(function* () {
        const f = yield* fixture;
        const secret = 'private-proposal-' + privateText;
        const entered = yield* Deferred.make<void>();
        const host: SemanticAgentQueryHost = {
          runtimeIdentity: Effect.succeed(sha256HexSync('runtime')),
          connect: () =>
            Effect.succeed({request: () => Deferred.succeed(entered, undefined).pipe(Effect.andThen(Effect.never))}),
        };
        const pending = yield* Effect.forkChild(
          runSemanticAgentChangeWith(host, f.config, {
            ...f.request,
            newName: secret,
            milliseconds,
            maxBytes: 1024,
          }),
        );
        yield* Deferred.await(entered);
        yield* TestClock.adjust(milliseconds);
        const result = yield* Fiber.join(pending);
        const decoded = yield* Schema.decodeUnknownEffect(
          Schema.Struct({diagnostic: SemanticChangeTimeoutObservation}),
        )(result);
        expect(decoded.diagnostic).toMatchObject({origin: 'host', phase: 'endpoint-request', cleanup: 'unobserved'});
        expect(decoded.diagnostic.phaseElapsedMilliseconds).toBeLessThanOrEqual(decoded.diagnostic.elapsedMilliseconds);
        expect(decoded.diagnostic.remainingMilliseconds).toBeLessThanOrEqual(milliseconds);
        const decode = Schema.decodeUnknownResult(SemanticChangeTimeoutObservation, {onExcessProperty: 'error'});
        expect(decode(observation)._tag).toBe('Success');
        expect(decode({...observation, origin: observation.origin === 'host' ? 'service' : 'host'})._tag).toBe(
          'Failure',
        );
        const serialized = JSON.stringify(result);
        expect(serialized).not.toContain(secret);
        expect(new TextEncoder().encode(serialized).length).toBeLessThanOrEqual(1024);
        for (const extra of [
          {origin: secret},
          {phase: secret},
          {elapsedMilliseconds: -1},
          {phaseElapsedMilliseconds: NaN},
          {remainingMilliseconds: 45001},
          {cleanup: 'drained'},
          {rawError: secret},
        ])
          expect(
            Schema.decodeUnknownResult(SemanticChangeTimeoutObservation, {onExcessProperty: 'error'})({
              ...decoded.diagnostic,
              ...extra,
            })._tag,
          ).toBe('Failure');
      }),
    {arbitrary: {runs: 16}},
  );
});

// Pure budget selection: a plain example.
it('gives a Java change request without milliseconds the longer default and keeps 10 s for other languages', () => {
  expect(semanticAgentChangeDefaultMilliseconds({language: 'java', action: 'prepare'})).toBe(
    semanticAgentChangeLimits.javaDefaultMilliseconds,
  );
  expect(semanticAgentChangeLimits.javaDefaultMilliseconds).toBeLessThanOrEqual(
    semanticAgentChangeLimits.maxMilliseconds,
  );
  for (const input of [{language: 'go', action: 'prepare'}, {action: 'status'}, null, 'java'])
    expect(semanticAgentChangeDefaultMilliseconds(input)).toBe(semanticAgentChangeLimits.defaultMilliseconds);
});
