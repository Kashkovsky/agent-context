import {isJsonObject} from '@threadnote/platform/json';
import {
  redactCapabilities,
  protocolCapabilities,
  ProviderInputs,
  providerCatalog,
  providerEnvironment,
  assertProviderFixtureBranch,
  assertDisabledJavaSettingsSelection,
  selectedFixture,
  fixtureSymbolPosition,
  readProviderInputs,
  authoredActionFixture,
  runProviderActionPreview,
  runProviderReadiness,
  readFixtureActionListing,
  type QualificationCli,
} from './provider-fixture.js';
import {expectedFixtureSources} from './writer-fixture.js';
import {SemanticAgentQuery} from '../../../src/semantic/agent_query_protocol.js';
import {SemanticAgentChangeRequest} from '../../../src/semantic/agent_change_protocol.js';
import {nativeTypeScriptAssetPins} from '@threadnote/graph/typescript_native_asset_pins';
import {createSemanticProposal, proposalPage, type ProposalPage} from '@threadnote/semantic/proposals';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {StdioClientTransport} from '@modelcontextprotocol/sdk/client/stdio.js';
import {observeCandidateCli, observeCandidateTransport} from './transport-lifecycle.js';
import {selectFixtureProviderWitness, shutdownFixtureProviders} from './provider-shutdown.js';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {describe, expect, it, vi} from 'vitest';
import * as nativePlatform from '@threadnote/platform/system';
import fc from 'fast-check';
import {Array as EffectArray, Record as EffectRecord, Schema, String as EffectString} from 'effect';
import {readFileSync} from 'node:fs';
import {mkdtemp, mkdir, readFile, realpath, rm, writeFile, stat, lstat} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join, dirname} from 'node:path';
import {createHash} from 'node:crypto';
import {Ledger, qualificationInventory} from './inventory.js';
import {
  NAVIGATION_ANSWER_CASE_ORDER,
  navigationAnswersProject,
  readNavigationAnswersManifest,
} from './navigation-answers-fixture.js';
import {
  candidateTargetMatchesHost,
  runCandidateChecks,
  settleProviderShutdown,
  verifyCandidateRelease,
} from './candidate.js';
import {runContextFixture} from './context-fixture.js';
import {checkMissingProfileTransportParity, checkProposalStatusTransportParity} from './transport-oracle.js';

const ledger = Schema.decodeUnknownSync(Ledger)(
  JSON.parse(
    readFileSync(new URL('../../../../../config/semantic-providers/qualification-lock.json', import.meta.url), 'utf8'),
  ),
);
const wrap = (value: unknown) => ({
  structuredContent: value,
  content: [
    {
      type: 'text',
      text: isJsonObject(value) ? `SEMANTIC/1 ${String(value.status)}: ${String(value.reason)}` : '',
    },
  ],
});
describe('final combined qualification preparation', () => {
  it('owns an early shutdown rejection before delayed transport shutdown consumes the result', async () => {
    const result = settleProviderShutdown(Promise.reject(new Error('Unknown fixture coordinator proof')));
    // Promise/OS boundary: let a complete turn pass before the later MCP-close consumer attaches its await.
    await new Promise<void>(resolve => setTimeout(resolve, 0));
    expect(await result).toEqual({status: 'unknown', reason: 'Unknown fixture coordinator proof'});
  });
  it('retains pre-provider slots with signal-zero absent-owner metadata and refuses missing admission proof', async () => {
    const late = {version: 1 as const, nextGeneration: 1, slots: [], tickets: []};
    const witness = {
      endpoint: EffectString.repeat(20)('a'),
      bootstrapDigest: EffectString.repeat(64)('b'),
      admission: {
        ...late,
        slots: [{owner: {pid: 1, identity: 'owner'}, provider: {pid: 2, identity: 'leader'}, quarantined: false}],
      },
    };
    expect(selectFixtureProviderWitness(witness, late, witness.endpoint)).toBe(witness);
    expect(selectFixtureProviderWitness(witness, {...late, nextGeneration: 2}, witness.endpoint)).toBeUndefined();
    const root = await mkdtemp(join(tmpdir(), 'tn-cleanup-ledger-'));
    const home = join(root, 'home'),
      project = join(root, 'project');
    const directory = join(home, 'semantic/admission-v1');
    await mkdir(directory, {recursive: true});
    await mkdir(project);
    const file = join(directory, 'admission-v1.json');
    try {
      if (process.platform === 'win32') {
        const text = JSON.stringify({version: 1, nextGeneration: 1, slots: [], tickets: []});
        await writeFile(file, text);
        await expect(shutdownFixtureProviders(home, project, true)).rejects.toThrow('Unknown fixture admission');
        expect(await readFile(file, 'utf8')).toBe(text);
        return;
      }
      for (const quarantined of [false, true]) {
        // Inert ledger only: there is deliberately no verifier/provider PID or group witness.
        await writeFile(
          file,
          JSON.stringify({
            version: 1,
            slots: [{owner: {pid: 2_000_000_000, identity: 'absent-fixture-owner'}, provider: null, quarantined}],
            tickets: [],
          }),
        );
        const result = await shutdownFixtureProviders(home, project);
        expect(result.drained).toBe(false);
        expect(result.admission).toMatchObject({
          resolved: false,
          retainedSlots: 1,
          preProviderSlots: 1,
          quarantinedSlots: quarantined ? 1 : 0,
          unknownObserved: quarantined,
        });
        expect(result.providers).toEqual([]);
        expect(result.signalledLedgerPids).toBe(false);
        expect(result.workers).toEqual([{pid: 2_000_000_000, absent: true}]);
        expect((await stat(root)).isDirectory()).toBe(true);
      }
      for (const malformed of [
        {version: 1, slots: [{owner: {pid: 2_000_000_000, identity: 'unknown'}, provider: null}], tickets: []},
        {version: 2, slots: [], tickets: []},
        {version: 1, slots: [], tickets: 'missing-owner-proof'},
      ]) {
        const text = JSON.stringify(malformed);
        await writeFile(file, text);
        await expect(shutdownFixtureProviders(home, project)).rejects.toThrow('Unknown fixture admission');
        expect(await readFile(file, 'utf8')).toBe(text);
      }
      await writeFile(file, JSON.stringify({version: 1, slots: [], tickets: []}));
      expect(await shutdownFixtureProviders(home, project)).toMatchObject({
        drained: true,
        admission: {resolved: true, retainedSlots: 0, retainedTickets: 0},
      });
    } finally {
      await rm(root, {recursive: true, force: true});
    }
  });
  it('refuses missing host proof in observed coordinator directories while distinguishing an absent semantic root', async () => {
    const root = await mkdtemp(join(tmpdir(), 'tn-cleanup-host-'));
    const home = join(root, 'home'),
      project = join(root, 'project');
    await mkdir(home);
    await mkdir(project);
    try {
      expect(await shutdownFixtureProviders(home, project)).toMatchObject({
        drained: true,
        admission: {initial: 'absent', final: 'absent'},
      });
      const coordinator = join(home, 'semantic', EffectString.repeat(20)('a'));
      await mkdir(coordinator, {recursive: true});
      if (process.platform === 'win32') {
        await expect(shutdownFixtureProviders(home, project, true)).rejects.toThrow(
          'Unknown fixture coordinator proof',
        );
        await rm(coordinator, {recursive: true});
        expect(await shutdownFixtureProviders(home, project, true)).toMatchObject({
          drained: false,
          admission: {initial: 'absent', final: 'absent', windowsJobReleaseObserved: false},
        });
        return;
      }
      const admission = join(home, 'semantic', 'admission-v1');
      await mkdir(admission);
      const file = join(admission, 'admission-v1.json');
      const text = JSON.stringify({version: 1, slots: [], tickets: []});
      await writeFile(file, text);
      await expect(shutdownFixtureProviders(home, project)).rejects.toThrow('Unknown fixture coordinator proof');
      expect((await stat(coordinator)).isDirectory()).toBe(true);
      expect(await readFile(file, 'utf8')).toBe(text);
      await rm(coordinator, {recursive: true});
      // An exact bootstrap with no admission entry: only the released endpoint lock and socket prove the exit.
      const runtimeIdentity = EffectString.repeat(64)('c');
      const name = EffectString.slice(
        0,
        20,
      )(
        createHash('sha256')
          .update(JSON.stringify([home, pathToFileURL(project).href, runtimeIdentity]))
          .digest('hex'),
      );
      const endpoint = join(home, 'semantic', name);
      const bootstrap = JSON.stringify({dataHome: home, worktree: pathToFileURL(project).href, runtimeIdentity});
      for (const held of [false, true]) {
        await mkdir(endpoint, {recursive: true});
        await writeFile(join(endpoint, 'host.json'), bootstrap);
        if (held) await writeFile(join(endpoint, 'worker.lock'), 'held');
        const result = await shutdownFixtureProviders(home, project);
        expect(result).toMatchObject({drained: !held, endpointsReleased: !held, coordinatorObserved: !held});
        await rm(endpoint, {recursive: true});
      }
    } finally {
      await rm(root, {recursive: true, force: true});
    }
  });
  it('accepts only native 7.1 asset inputs for TypeScript and JavaScript', () => {
    const notice = {component: 'typescript-native', file: '/fixture/notice', sha256: EffectString.repeat(64)('a')};
    for (const language of ['typescript', 'javascript'] as const)
      expect(
        Schema.decodeSync(ProviderInputs)({
          version: 1,
          language,
          providerVersion: '7.1.0-beta',
          assetDirectory: '/fixture/runtime/typescript',
          notices: [notice],
        }),
      ).toMatchObject({language, assetDirectory: '/fixture/runtime/typescript'});
    // The product refuses the legacy TypeScript Language Server candidate, so the runner cannot select it.
    expect(() =>
      Schema.decodeUnknownSync(ProviderInputs, {onExcessProperty: 'error'})({
        version: 1,
        language: 'typescript',
        runtime: '/fixture/node',
        runtimeDigest: EffectString.repeat(64)('a'),
        runtimeVersion: '24.19.0',
        serverDirectory: '/fixture/server',
        serverTreeDigest: EffectString.repeat(64)('a'),
        sdkDirectory: '/fixture/sdk',
        sdkTreeDigest: EffectString.repeat(64)('a'),
        notices: [notice],
      }),
    ).toThrow();
  });
  it('awaits one explicit source-bound startup and cancels a failed job before existing owned shutdown', async () => {
    const inputs = Schema.decodeSync(ProviderInputs)({
      version: 1,
      language: 'go',
      providerVersion: 'v0.24.0',
      goVersion: '1.27.3',
      executable: '/fixture/gopls',
      executableDigest: EffectString.repeat(64)('a'),
      goExecutableDigest: EffectString.repeat(64)('a'),
      sdkDirectory: '/fixture/sdk',
      sdkTreeDigest: EffectString.repeat(64)('a'),
      notices: [{component: 'fixture', file: '/fixture/notice', sha256: EffectString.repeat(64)('a')}],
    });
    const job = {id: EffectString.repeat(64)('b'), capability: EffectString.repeat(64)('c')};
    const limits = {
      stage: 'checking-ready',
      sequence: 1,
      elapsedMilliseconds: 20,
      startupMilliseconds: 120000,
      queryMilliseconds: 10000,
      maxQueryMilliseconds: 45000,
    };
    for (const failed of [false, true]) {
      const requests: unknown[] = [];
      const results: unknown[] = [];
      const timeouts: number[] = [];
      const run: QualificationCli = async (args, request) => {
        expect(args).toEqual(['semantic', 'readiness', '--json']);
        expect(request).toEqual({
          action: 'start',
          callerCwd: '/fixture/project',
          file: '/fixture/project/b.go',
          language: 'go',
        });
        requests.push(request);
        return {
          pid: 1,
          code: 0,
          stdout: '',
          stderr: '',
          value: {version: 1, status: 'ok', job, progress: {...limits, state: 'accepted', cleanup: 'not-started'}},
        };
      };
      const client = new Client({name: 'inert-readiness-boundary', version: '1'});
      client.callTool = async request => {
        expect(request.name).toBe('semantic_readiness');
        const body = request.arguments?.request;
        expect(body).toMatchObject({callerCwd: '/fixture/project', job});
        requests.push(body);
        const cancelling = Schema.decodeUnknownSync(Schema.Struct({action: Schema.String}))(body).action === 'cancel';
        const value = {
          version: 1,
          status: 'ok',
          progress: {
            ...limits,
            state: cancelling ? 'cancelled' : failed ? 'failed' : 'ready',
            cleanup: cancelling || failed ? 'unknown' : 'retained',
          },
        };
        return {structuredContent: value, content: [{type: 'text' as const, text: 'READINESS/1'}]};
      };
      const operation = runProviderReadiness(
        inputs,
        '/fixture/project',
        {'a.go': 'package demo', 'b.go': 'package demo'},
        run,
        client,
        async (promise, milliseconds) => {
          timeouts.push(milliseconds);
          return promise;
        },
        Date.now() + 1000,
        results,
      );
      if (failed) await expect(operation).rejects.toThrow('Startup terminal failure');
      else await operation;
      expect(requests).toHaveLength(failed ? 3 : 2);
      expect(results).toHaveLength(1);
      expect(JSON.stringify(results)).not.toContain(job.capability);
      expect(results[0]).toMatchObject({operation: 'explicit-saved-disk-readiness', fullScenarioQualified: false});
      if (failed) {
        expect(requests[2]).toMatchObject({action: 'cancel'});
        expect(timeouts.at(-1)).toBe(250);
      }
    }
  });
  it('records the context attempt and prior graph readiness when a stale retry fails before a response', async () => {
    const directory = await realpath(await mkdtemp(join(tmpdir(), 'tn11-context-attempt-')));
    const sources = {
      'a.ts': 'export const UnsavedName = 1;\r\n',
      'b.ts': 'export {UnsavedName} from "./a";\r\n',
    };
    const input = Schema.decodeSync(ProviderInputs)({
      version: 1,
      language: 'typescript',
      providerVersion: nativeTypeScriptAssetPins.version,
      assetDirectory: '/inert',
      notices: [{component: 'inert', file: '/inert', sha256: EffectString.repeat(64)('a')}],
    });
    try {
      for (const [file, text] of EffectRecord.toEntries(sources)) await writeFile(join(directory, file), text);
      const results: unknown[] = [];
      let contextCalls = 0;
      const run: QualificationCli = async (args, request) => {
        if (args[0] === 'graph') {
          expect(args).toEqual(['graph', 'index', '--cwd', directory, '--no-vectors', '--json']);
          return {
            pid: 1,
            code: 0,
            stdout: '',
            stderr: '',
            value: {type: 'code-graph-index', version: 1, snapshot: {state: 'ready'}},
          };
        }
        expect(args).toEqual(['semantic', 'query', '--json']);
        expect(request).toMatchObject({operation: 'context', milliseconds: 15000});
        contextCalls++;
        expect(results[0]).toMatchObject({
          contextAttempt: {
            subcase: 'no-applicable-memory',
            attempt: contextCalls === 1 ? 'initial' : 'stale-retry',
            previousGraphReady: true,
          },
        });
        if (contextCalls === 2) throw new Error('Inert context transport failed');
        return {pid: 1, code: 0, stdout: '', stderr: '', value: {status: 'stale', evidence: null}};
      };
      await expect(runContextFixture(input, directory, sources, run, results)).rejects.toThrow(
        'Inert context transport failed',
      );
      expect(contextCalls).toBe(2);
      expect(results[0]).toMatchObject({status: 'observing', fullScenarioQualified: false});
      expect(await readFile(join(directory, 'a.ts'), 'utf8')).toBe(sources['a.ts']);
    } finally {
      await rm(directory, {recursive: true, force: true});
    }
  });

  it('authors finite actions and refuses invalid or unsafe public listings', () => {
    const expected = {
      typescript: ['action_case.ts', 'export const result = 1;\n'],
      javascript: ['action_case.js', 'export const result = 1;\n'],
      python: ['action_case.py', 'def selected() -> int:\n    return 1\n\n_ = selected()\n'],
      go: ['action_case.go', 'package demo\n\nfunc actionCase() {\n\tx := 1\n\t_ = x\n}\n'],
      rust: [
        'src/action_case.rs',
        'fn keep_reference(_value: &i32) {}\npub fn action_total() { keep_reference(&37_i32); }\n',
      ],
      java: ['src/main/java/demo/ActionCase.java', 'package demo;\nimport java.util.Map;\nclass ActionCase {}\n'],
    } as const;
    for (const language of ['typescript', 'javascript', 'python', 'go', 'rust', 'java'] as const) {
      const action = authoredActionFixture(language);
      expect([action.file, action.after]).toEqual(expected[language]);
      expect(action.before).not.toBe(action.after);
    }
    expect(authoredActionFixture('typescript').kind).toBe('source.removeUnusedImports.ts');
    expect(authoredActionFixture('javascript').kind).toBe('source.removeUnusedImports.ts');
    const go = authoredActionFixture('go');
    expect(go).toMatchObject({id: 'declare-local-with-colon', line: 3});
    expect(go.before).toBe('package demo\n\nfunc actionCase() {\n\tx = 1\n\t_ = x\n}\n');
    expect(go.after).toBe(EffectString.replace('x = 1', 'x := 1')(go.before));
    const choice = {
      choiceHandle: EffectString.repeat(64)('a'),
      title: 'An engine title',
      kind: 'quickfix',
      qualified: true,
      command: false,
      disabled: null,
      blocker: null,
    };
    const listing = {
      status: 'choices',
      applicable: false,
      writerAuthorityRequired: true,
      observation: {uri: 'file:///fixture/a.py', content: EffectString.repeat(64)('b')},
      choices: [choice],
    };
    expect(readFixtureActionListing(listing).choices[0].choiceHandle).toBe(choice.choiceHandle);
    const sourceKind = 'source.removeUnusedImports.ts';
    const sourceListing = {...listing, choices: [{...choice, kind: sourceKind}]};
    expect(readFixtureActionListing(sourceListing, sourceKind).choices[0].kind).toBe(sourceKind);
    expect(() => readFixtureActionListing(listing, sourceKind)).toThrow('Unexpected action choice kind');
    expect(() => readFixtureActionListing(sourceListing)).toThrow('Unexpected action choice kind');
    for (const choices of [
      [],
      [choice, choice],
      [{...choice, command: true}],
      [{...choice, disabled: 'disabled'}],
      [{...choice, qualified: false}],
      [{...choice, blocker: 'resource-operation'}],
      [{...choice, kind: 'source.organizeImports'}],
    ])
      expect(() => readFixtureActionListing({...listing, choices})).toThrow();
    const settingsChoice = {
      ...choice,
      choiceHandle: EffectString.repeat(64)('c'),
      title: 'Ignore compiler problem(s)',
      qualified: false,
      disabled: 'This complete action requires an unqualified source or resource operation',
      blocker: 'disabled',
    };
    expect(
      readFixtureActionListing({...listing, choices: [choice, settingsChoice]}, 'quickfix', true).choices,
    ).toHaveLength(2);
    expect(() => readFixtureActionListing(listing, 'quickfix', true)).toThrow('One disabled Java settings choice');
    expect(() =>
      readFixtureActionListing(
        {...listing, choices: [choice, {...settingsChoice, title: choice.title}]},
        'quickfix',
        true,
      ),
    ).toThrow();
    expect(() => readFixtureActionListing({...listing, choices: [choice, settingsChoice]})).toThrow();
    const refusal = {
      ...listing,
      status: 'unsupported',
      reason: 'disabled',
      choices: [choice, settingsChoice],
      supportedAlternatives: {qualifiedInline: [choice]},
    };
    expect(() => assertDisabledJavaSettingsSelection(refusal)).not.toThrow();
    for (const extra of [
      {handle: {capability: choice.choiceHandle}},
      {page: {}},
      {writer: {capability: choice.choiceHandle}},
      {other: {choiceHandle: choice.choiceHandle}},
    ])
      expect(() => assertDisabledJavaSettingsSelection({...refusal, ...extra})).toThrow(
        'Disabled Java settings choice must refuse selection without a proposal',
      );
    expect(protocolCapabilities(listing)).toEqual([choice.choiceHandle]);
    expect(JSON.stringify(redactCapabilities(listing))).not.toContain(choice.choiceHandle);
    expect(expectedFixtureSources({'a.py': 'UnsavedName'})).toEqual({'a.py': 'RenamedName'});
    expect(expectedFixtureSources({'a.py': 'before'}, {'a.py': 'after'})).toEqual({'a.py': 'after'});
    expect(() => expectedFixtureSources({'a.py': 'before'}, {})).toThrow('cover every authored source');
    expect(() => expectedFixtureSources({'a.py': 'before'}, {'foreign.py': 'after'})).toThrow();
  });

  it('selects the single complete authored action independently on both transports', async () => {
    const directory = await realpath(await mkdtemp(join(tmpdir(), 'tn11-action-preview-')));
    const action = authoredActionFixture('python');
    const hash = (text: string) => createHash('sha256').update(text).digest('hex');
    const sources = {[action.file]: action.before};
    const input = Schema.decodeSync(ProviderInputs)({
      version: 1,
      language: 'python',
      runtime: '/inert',
      runtimeDigest: EffectString.repeat(64)('a'),
      runtimeVersion: '24.19.0',
      serverDirectory: '/inert',
      serverTreeDigest: EffectString.repeat(64)('b'),
      notices: [{component: 'inert', file: '/inert', sha256: EffectString.repeat(64)('c')}],
    });
    try {
      await writeFile(join(directory, action.file), action.before);
      const info = await lstat(join(directory, action.file), {bigint: true});
      const uri = pathToFileURL(join(directory, action.file)).href;
      const observation = {
        version: 1,
        repository: 'fixture',
        worktree: pathToFileURL(directory).href,
        project: pathToFileURL(directory).href,
        configuration: hash('configuration'),
        toolchain: hash('toolchain'),
        provider: {id: 'basedpyright', version: '1.40.2', generation: 1},
        view: {kind: 'disk', id: 'fixture', owner: 'fixture', epoch: 0},
        uri,
        content: hash(action.before),
        documentVersion: null,
        projectEpoch: 0,
      };
      const range = {start: {line: 3, character: 0}, end: {line: 3, character: 10}};
      let selections = 0,
        wrongAfter = false,
        alternativeMatches = false,
        malformedAlternative = false,
        mismatchedAfter = false;
      const retained = new Map<string, ProposalPage>();
      const respond = (channel: 'cli' | 'mcp', stage: string, request: Record<string, unknown>): unknown => {
        if (stage === 'query') Schema.decodeUnknownSync(SemanticAgentQuery, {onExcessProperty: 'error'})(request);
        else if (stage !== 'apply')
          Schema.decodeUnknownSync(SemanticAgentChangeRequest, {onExcessProperty: 'error'})({
            ...request,
            action: stage,
          });
        const ownChoice = EffectString.repeat(64)(channel === 'cli' ? '1' : '2');
        const ownProposal = EffectString.repeat(64)(channel === 'cli' ? '3' : '4');
        const alternativeChoice = EffectString.repeat(64)(channel === 'cli' ? '5' : '6');
        const alternativeProposal = EffectString.repeat(64)(channel === 'cli' ? '7' : '8');
        if (stage === 'query')
          return {
            status: 'ok',
            next: null,
            evidence: {observation},
            items: [{id: EffectString.repeat(64)('d'), range}],
          };
        if (stage === 'prepare' && !request.choiceHandle) {
          const choice = (choiceHandle: string) => ({
            choiceHandle,
            title: 'Resolve unused call result',
            kind: 'quickfix',
            command: false,
            disabled: null,
            qualified: true,
            blocker: null,
          });
          return {
            status: 'choices',
            applicable: false,
            writerAuthorityRequired: true,
            observation,
            choices:
              channel === 'cli'
                ? [choice(alternativeChoice), choice(ownChoice)]
                : [choice(ownChoice), choice(alternativeChoice)],
          };
        }
        if (stage === 'prepare') {
          selections++;
          expect([ownChoice, alternativeChoice]).toContain(request.choiceHandle);
          expect(request.diagnosticIds).toEqual([EffectString.repeat(64)('d')]);
          expect(request.only).toEqual(['quickfix']);
          const main = request.choiceHandle === ownChoice;
          const id = main ? ownProposal : alternativeProposal;
          const replacement = (main ? !wrongAfter : alternativeMatches)
            ? '_ = selected()'
            : 'selected()  # pyright: ignore';
          const edits = [{range, newText: replacement}];
          const proposal = createSemanticProposal(
            {
              version: 2,
              operation: 'code-action',
              qualification: 'qualified-text-only',
              evidence: {observation, basis: 'semantic', scope: 'fixture', completeness: 'complete', limitations: []},
              operations: [{kind: 'text', uri, target: 0, version: null, edits}],
              targets: [
                {
                  observation,
                  beforeText: action.before,
                  edits,
                  precondition: {
                    rawDigest: hash(action.before),
                    sourceKind: 'disk',
                    encoding: 'utf-8',
                    owner: observation.view.owner,
                    documentVersion: null,
                    physicalIdentity: JSON.stringify([String(info.dev), String(info.ino)]),
                  },
                },
              ],
            },
            hash,
          );
          const page = proposalPage(proposal, {maxBytes: 8192});
          const after = page.chunks.at(-1)!;
          expect(page.next).toBeNull();
          expect(after.kind).toBe('after');
          const offset = page.chunks.length - 1;
          retained.set(id, {
            ...page,
            offset,
            chunks: [mismatchedAfter && !main ? {...after, text: action.after} : after],
          });
          return {
            status: 'ok',
            applicable: false,
            writerAuthorityRequired: true,
            targetCount: 1,
            handle: {id, capability: id, digest: proposal.digest},
            page: {...page, next: offset, chunks: page.chunks.slice(0, offset)},
          };
        }
        if (stage === 'status') {
          const handle = Schema.decodeUnknownSync(Schema.Struct({id: Schema.String}))(request.handle);
          expect([ownProposal, alternativeProposal]).toContain(handle.id);
          const page = retained.get(handle.id)!;
          expect(request.offset).toBe(page.offset);
          return {
            status: 'ok',
            applicable: false,
            writerAuthorityRequired: true,
            page: {
              ...page,
              chunkCount:
                malformedAlternative && channel === 'mcp' && handle.id === alternativeProposal
                  ? page.chunkCount + 1
                  : page.chunkCount,
            },
          };
        }
        expect(request.handle).toMatchObject({id: ownProposal});
        return {status: stage === 'apply' ? 'invalid-request' : 'ok', applicable: false, writerAuthorityRequired: true};
      };
      const run: QualificationCli = async (args, request) => ({
        pid: 1,
        code: 0,
        stdout: '',
        stderr: '',
        value: respond('cli', args[1] === 'query' ? 'query' : args[2], {...request}),
      });
      const client = new Client({name: 'inert-action-boundary', version: '1'});
      client.callTool = async request => {
        const stage =
          request.name === 'semantic_query' ? 'query' : EffectString.slice('semantic_change_'.length)(request.name);
        const value = respond(
          'mcp',
          stage,
          Schema.decodeUnknownSync(Schema.Record(Schema.String, Schema.Unknown))(request.arguments?.request),
        );
        return {
          structuredContent: Schema.decodeUnknownSync(Schema.Record(Schema.String, Schema.Unknown))(value),
          content: [{type: 'text' as const, text: JSON.stringify(value)}],
        };
      };
      const results: unknown[] = [];
      const preview = (records: unknown[] = []) =>
        runProviderActionPreview(
          input,
          directory,
          sources,
          action,
          run,
          client,
          promise => promise,
          Date.now() + 10000,
          records,
        );
      const prepared = await preview(results);
      expect(prepared.handle.id).toBe(EffectString.repeat(64)('3'));
      expect(selections).toBe(4);
      expect(results).toMatchObject([{status: 'passed', fullScenarioQualified: false}]);
      expect(JSON.stringify(results)).not.toContain(EffectString.repeat(64)('1'));
      expect(await readFile(join(directory, action.file), 'utf8')).toBe(action.before);
      wrongAfter = true;
      await expect(preview()).rejects.toThrow('No action matches the complete authored preview');
      wrongAfter = false;
      alternativeMatches = true;
      await expect(preview()).rejects.toThrow('More than one action matches the complete authored preview');
      alternativeMatches = false;
      malformedAlternative = true;
      await expect(preview()).rejects.toThrow('Stable proposal digest and contiguous pages');
      malformedAlternative = false;
      wrongAfter = true;
      mismatchedAfter = true;
      await expect(preview()).rejects.toThrow('stored after-image does not match derived image');
      expect(await readFile(join(directory, action.file), 'utf8')).toBe(action.before);
    } finally {
      await rm(directory, {recursive: true, force: true});
    }
  });
  it('verifies independent Go provider, tool, complete SDK and notice bytes without launching them', async () => {
    const directory = await realpath(await mkdtemp(join(tmpdir(), 'tn11-go-inputs-')));
    const hash = (text: string) => createHash('sha256').update(text).digest('hex');
    try {
      const sdkDirectory = join(directory, 'sdk');
      await mkdir(join(sdkDirectory, 'bin'), {recursive: true});
      const executable = join(directory, 'gopls');
      const toolMember = process.platform === 'win32' ? 'bin/go.exe' : 'bin/go';
      const providerNotice = join(directory, 'gopls-LICENSE');
      const sdkNotice = join(sdkDirectory, 'LICENSE');
      const version = 'go1.27.3\ntime fixed\n';
      await writeFile(executable, 'inert provider bytes');
      await writeFile(join(sdkDirectory, toolMember), 'inert Go tool bytes');
      await writeFile(join(sdkDirectory, 'VERSION'), version);
      await writeFile(providerNotice, 'provider notice fixture');
      await writeFile(sdkNotice, 'SDK notice fixture');
      // Independent known four-entry image; no production traversal used to generate the expected digest.
      const sdkTreeDigest = hash(
        JSON.stringify([
          ['bin', 'directory'],
          [toolMember, hash('inert Go tool bytes')],
          ['LICENSE', hash('SDK notice fixture')],
          ['VERSION', hash(version)],
        ]),
      );
      const input = {
        version: 1,
        language: 'go',
        providerVersion: 'v0.24.0',
        executable,
        executableDigest: hash('inert provider bytes'),
        goVersion: '1.27.3',
        goExecutableDigest: hash('inert Go tool bytes'),
        sdkDirectory,
        sdkTreeDigest,
        notices: [
          {component: 'gopls', file: providerNotice, sha256: hash('provider notice fixture')},
          {component: 'go-sdk', file: sdkNotice, sha256: hash('SDK notice fixture')},
        ],
      };
      const file = join(directory, 'inputs.json');
      await writeFile(file, JSON.stringify(input));
      const verified = await readProviderInputs(file);
      expect(verified.input).toEqual(input);
      expect(await providerCatalog(verified.input, directory)).toEqual({
        catalog: {go: {executable, executableDigest: input.executableDigest, sdkDirectory, sdkTreeDigest}},
        environment: undefined,
      });
      expect(verified.licenseDisposition).toContain('review remain required');
      expect(verified.sdkProofDisposition).toContain('remain unqualified');
      const fixture = selectedFixture(verified.input);
      expect(fixtureSymbolPosition(fixture.sources['a.go'])).toEqual({line: 1, character: 16});
      expect(fixtureSymbolPosition(fixture.sources['b.go'], 'UnsavedName', 'last')).toEqual({line: 1, character: 15});
      expect(fixture.projectFiles['go.mod']).toContain('go 1.27.0');
      expect(() =>
        Schema.decodeUnknownSync(ProviderInputs, {onExcessProperty: 'error'})({...input, runtime: '/node'}),
      ).toThrow();
      await writeFile(sdkNotice, 'changed SDK notice');
      await expect(readProviderInputs(file)).rejects.toThrow('Complete Go SDK tree');
      await writeFile(sdkNotice, 'SDK notice fixture');
      await writeFile(providerNotice, 'changed provider notice');
      await expect(readProviderInputs(file)).rejects.toThrow('Exact local notice bytes');
      await writeFile(providerNotice, 'provider notice fixture');
      await writeFile(join(sdkDirectory, toolMember), 'changed Go tool');
      await expect(readProviderInputs(file)).rejects.toThrow('Pinned Go tool bytes');
    } finally {
      await rm(directory, {recursive: true, force: true});
    }
  });

  it('verifies inert Rust inputs and authors the locked offline project without launching tools', async () => {
    const directory = await realpath(await mkdtemp(join(tmpdir(), 'tn11-rust-inputs-')));
    const hash = (text: string) => createHash('sha256').update(text).digest('hex');
    try {
      const sdkDirectory = join(directory, 'sdk');
      await mkdir(join(sdkDirectory, 'bin'), {recursive: true});
      const executable = join(directory, 'rust-analyzer');
      await writeFile(executable, 'inert Rust provider');
      const sdkFiles = {
        'bin/cargo': 'inert cargo',
        'bin/rustc': 'inert rustc',
        'bin/rustdoc': 'inert rustdoc',
        'CARGO-LICENSE': 'Cargo notice fixture',
        COPYRIGHT: 'Rust SDK notice fixture',
      };
      for (const [name, text] of EffectRecord.toEntries(sdkFiles)) await writeFile(join(sdkDirectory, name), text);
      const mit = join(directory, 'ra-MIT'),
        apache = join(directory, 'ra-APACHE');
      await writeFile(mit, 'RA MIT source fixture');
      await writeFile(apache, 'RA Apache source fixture');
      // Independent known directory image, rather than computing the expectation with the production walker.
      const sdkTreeDigest = hash(
        JSON.stringify([
          ['bin', 'directory'],
          ['bin/cargo', hash(sdkFiles['bin/cargo'])],
          ['bin/rustc', hash(sdkFiles['bin/rustc'])],
          ['bin/rustdoc', hash(sdkFiles['bin/rustdoc'])],
          ['CARGO-LICENSE', hash(sdkFiles['CARGO-LICENSE'])],
          ['COPYRIGHT', hash(sdkFiles.COPYRIGHT)],
        ]),
      );
      const input = {
        version: 1,
        language: 'rust',
        providerVersion: '0.3.3097-standalone (0c4d74686b 2026-10-22)',
        executable,
        executableDigest: hash('inert Rust provider'),
        rustVersion: '1.99.1',
        rustcExecutableDigest: hash(sdkFiles['bin/rustc']),
        cargoExecutableDigest: hash(sdkFiles['bin/cargo']),
        rustdocExecutableDigest: hash(sdkFiles['bin/rustdoc']),
        sdkDirectory,
        sdkTreeDigest,
        notices: [
          {component: 'rust-analyzer-source-mit', file: mit, sha256: hash('RA MIT source fixture')},
          {component: 'rust-analyzer-source-apache', file: apache, sha256: hash('RA Apache source fixture')},
          {component: 'rust-sdk-copyright', file: join(sdkDirectory, 'COPYRIGHT'), sha256: hash(sdkFiles.COPYRIGHT)},
          {
            component: 'cargo-third-party',
            file: join(sdkDirectory, 'CARGO-LICENSE'),
            sha256: hash(sdkFiles['CARGO-LICENSE']),
          },
        ],
      };
      const file = join(directory, 'inputs.json');
      await writeFile(file, JSON.stringify(input));
      const verified = await readProviderInputs(file);
      expect(verified.input).toEqual(input);
      expect(await providerCatalog(verified.input, directory)).toEqual({
        catalog: {rust: {executable, executableDigest: input.executableDigest, sdkDirectory, sdkTreeDigest}},
        environment: undefined,
      });
      const fixture = selectedFixture(verified.input);
      expect(fixture.projectFiles['Cargo.lock']).toBe(
        'version = 4\n[[package]]\nname = "semantic-fixture"\nversion = "0.1.0"\n',
      );
      expect(fixture.sources['src/lib.rs']).toContain('UnsavedName');
      await writeFile(join(sdkDirectory, 'bin/rustdoc'), 'changed rustdoc');
      await expect(readProviderInputs(file)).rejects.toThrow('Pinned Rust rustdoc bytes');
    } finally {
      await rm(directory, {recursive: true, force: true});
    }
  });

  it('seals an inert Java model from existing fixture bytes and verifies both SDKs without executing Java', async () => {
    const directory = await realpath(await mkdtemp(join(tmpdir(), 'tn11-java-inputs-')));
    const hash = (text: string) => createHash('sha256').update(text).digest('hex');
    const nativeTarget = vi.spyOn(nativePlatform, 'runtimeNativePlatformTarget').mockReturnValue('linux-arm64');
    try {
      const homes = [join(directory, 'runtime-sdk'), join(directory, 'project-sdk')];
      const sdkDigests: string[] = [];
      for (const [index, home] of homes.entries()) {
        await mkdir(join(home, 'bin'), {recursive: true});
        await mkdir(join(home, 'lib'));
        const release = 'JAVA_RUNTIME_VERSION="' + (index === 0 ? '25.0.5+8' : '21.0.13+9') + '-LTS"\n';
        await writeFile(join(home, 'bin/java'), 'inert Java executable');
        await writeFile(join(home, 'lib/jrt-fs.jar'), 'inert JRT image');
        await writeFile(join(home, 'lib/src.zip'), 'inert source image');
        await writeFile(join(home, 'release'), release);
        await writeFile(join(home, 'NOTICE'), 'SDK notice fixture');
        // Complete known seven-entry image, independent of the production SDK walker.
        sdkDigests.push(
          hash(
            JSON.stringify([
              ['bin', 'directory'],
              ['bin/java', hash('inert Java executable')],
              ['lib', 'directory'],
              ['lib/jrt-fs.jar', hash('inert JRT image')],
              ['lib/src.zip', hash('inert source image')],
              ['NOTICE', hash('SDK notice fixture')],
              ['release', hash(release)],
            ]),
          ),
        );
      }
      const serverDirectory = join(directory, 'jdtls');
      await mkdir(join(serverDirectory, 'config_linux_arm'), {recursive: true});
      await writeFile(join(serverDirectory, 'config_linux_arm/config.ini'), 'inert JDT config');
      const sourceNotice = join(directory, 'jdt-LICENSE');
      await writeFile(sourceNotice, 'JDT source notice fixture');
      const input = Schema.decodeSync(ProviderInputs)({
        version: 1,
        language: 'java',
        providerVersion: '1.63.0-202610191322',
        serverDirectory,
        serverTreeDigest: hash(
          JSON.stringify([
            ['config_linux_arm', 'directory'],
            ['config_linux_arm/config.ini', hash('inert JDT config')],
          ]),
        ),
        configurationDigest: hash('inert JDT config'),
        runtimeVersion: '25.0.5+8',
        runtimeJavaHome: homes[0],
        runtimeSdkDigest: sdkDigests[0],
        runtimeExecutableDigest: hash('inert Java executable'),
        projectVersion: '21.0.13+9',
        projectJavaHome: homes[1],
        projectSdkDigest: sdkDigests[1],
        projectExecutableDigest: hash('inert Java executable'),
        notices: [
          {component: 'jdtls-source', file: sourceNotice, sha256: hash('JDT source notice fixture')},
          {component: 'java-runtime-sdk', file: join(homes[0], 'NOTICE'), sha256: hash('SDK notice fixture')},
          {component: 'java-project-sdk', file: join(homes[1], 'NOTICE'), sha256: hash('SDK notice fixture')},
        ],
      });
      expect(input.language).toBe('java');
      const file = join(directory, 'inputs.json');
      await writeFile(file, JSON.stringify(input));
      const verified = await readProviderInputs(file);
      expect(verified.input).toEqual(input);
      expect(verified.sdkProofDisposition).toContain('remain unqualified');
      expect(() => assertProviderFixtureBranch(input, false)).toThrow('Java read fixture prerequisite');
      expect(() => assertProviderFixtureBranch(input, true)).not.toThrow();
      expect(() => assertProviderFixtureBranch(input, true, true)).toThrow(
        'verified production Gradle inputs required',
      );
      expect(providerEnvironment(input)).toEqual({environment: 'p11-synthetic-java-environment'});
      const fixture = selectedFixture(input, true);
      expect(fixtureSymbolPosition(fixture.sources['src/main/java/demo/Subject.java'])).toEqual({
        line: 1,
        character: 17,
      });
      const project = join(directory, 'project');
      for (const [name, text] of EffectRecord.toEntries({...fixture.sources, ...fixture.projectFiles})) {
        await mkdir(dirname(join(project, name)), {recursive: true});
        await writeFile(join(project, name), text);
      }
      const selected = await providerCatalog(input, directory, fixture.sources);
      const environment = selected.environment;
      expect(environment?.id).toBe('p11-synthetic-java-environment');
      const metadataFile = join(directory, 'java-artifacts/model.json');
      const text = await readFile(metadataFile, 'utf8');
      expect(environment?.metadataDigest).toBe(hash(text));
      expect((await stat(metadataFile)).mode & 0o777).toBe(0o600);
      expect((await stat(dirname(metadataFile))).mode & 0o777).toBe(0o700);
      const model = JSON.parse(text);
      expect(model.project).toBe(project);
      expect(model.javaSdkDigest).toBe(sdkDigests[1]);
      expect(model.libraries).toEqual([]);
      expect(model.sourceEncoding.sourceCount).toBe(3);
      expect(await readFile(join(project, 'src/main/java/demo/ActionCase.java'), 'utf8')).toBe(
        'package demo;\nimport java.util.List;\nimport java.util.Map;\nclass ActionCase {}\n',
      );
      const names = EffectRecord.keys(fixture.sources).sort();
      expect(model.sourceEncoding.sourceDigest).toBe(
        hash(
          'threadnote-java-source-encoding-v1\n' +
            EffectArray.join(
              EffectArray.map(names, name => name.length + ':' + name + hash(fixture.sources[name])),
              '',
            ),
        ),
      );
      expect(model.resolvedClasspath[1].path).toBe(join(homes[1], 'lib/jrt-fs.jar'));
      for (const [name, source] of EffectRecord.toEntries(fixture.sources))
        expect(await readFile(join(project, name), 'utf8')).toBe(source);
      await writeFile(join(homes[1], 'lib/jrt-fs.jar'), 'changed JRT image');
      await expect(readProviderInputs(file)).rejects.toThrow('Complete Java SDK tree');
      nativeTarget.mockReturnValue(undefined);
      await expect(readProviderInputs(file)).rejects.toThrow('No reviewed JDT configuration for this native host');
    } finally {
      nativeTarget.mockRestore();
      await rm(directory, {recursive: true, force: true});
    }
  });

  it('locates authored symbols across CRLF lines using UTF-16 coordinates', () => {
    fc.assert(
      fc.property(
        fc.array(fc.constantFrom('x', ' ', '🧵', 'é'), {maxLength: 30}),
        fc.integer({min: 0, max: 12}),
        (prefixParts, line) => {
          const prefix = EffectArray.join(prefixParts, '');
          const text = EffectString.repeat(line)('comment\r\n') + prefix + 'UnsavedName suffix\r\n';
          const position = fixtureSymbolPosition(text);
          // JS string.length is the independent UTF-16 model, rather than code-point count.
          expect(position).toEqual({line, character: prefix.length + 2});
          expect(
            EffectString.slice(
              position.character - 2,
              position.character + 9,
            )(EffectString.split('\n')(text)[position.line]),
          ).toBe('UnsavedName');
        },
      ),
      {numRuns: 50},
    );
    expect(fixtureSymbolPosition('import UnsavedName\r\nuse UnsavedName()\r\n', 'UnsavedName', 'last')).toEqual({
      line: 1,
      character: 6,
    });
    expect(() => fixtureSymbolPosition('no authored symbol')).toThrow('Missing authored fixture symbol');
  });

  it('accepts only the exact canonical host release target, including Windows and libc/baseline boundaries', () => {
    const targets = [
      ['darwin-arm64', 'bun-darwin-arm64'],
      ['darwin-x64', 'bun-darwin-x64'],
      ['linux-arm64', 'bun-linux-arm64'],
      ['linux-arm64-musl', 'bun-linux-arm64-musl'],
      ['linux-x64-baseline', 'bun-linux-x64-baseline'],
      ['linux-x64-baseline-musl', 'bun-linux-x64-baseline-musl'],
      ['windows-arm64', 'bun-windows-arm64'],
      ['windows-x64-baseline', 'bun-windows-x64-baseline'],
    ] as const;
    for (const [host, accepted] of targets) {
      expect(candidateTargetMatchesHost(accepted, host)).toBe(true);
      for (const [, selected] of targets)
        if (selected !== accepted) expect(candidateTargetMatchesHost(selected, host)).toBe(false);
    }
    for (const host of [undefined, 'linux-x64', 'win32-arm64', 'windows-x64', 'linux-arm64-unknown'])
      for (const [, selected] of targets) expect(candidateTargetMatchesHost(selected, host)).toBe(false);
    expect(candidateTargetMatchesHost('bun-windows-x64', 'windows-x64-baseline')).toBe(false);
    expect(candidateTargetMatchesHost('bun-linux-x64-baseline-extra', 'linux-x64-baseline')).toBe(false);
  });

  it('binds packaged release metadata and only uses the suffix when the build identity is absent', () => {
    const candidate = {sourceCommit: EffectString.repeat(40)('a'), sourceTree: EffectString.repeat(40)('b')};
    const release = {version: '6.0.0', runtime: 'bun-1.4.4', target: 'bun-windows-x64-baseline'};
    const identity = {
      version: 1,
      commit: candidate.sourceCommit,
      tree: candidate.sourceTree,
      bun: '1.4.4',
      target: release.target,
    };
    const packaged = {...release, sourceIdentity: identity};
    expect(verifyCandidateRelease(packaged, candidate)).toEqual(packaged);
    expect(() => verifyCandidateRelease(release, candidate)).toThrow('Candidate source/release binding mismatch');
    const local = {...release, version: `6.0.0-local.g${candidate.sourceCommit}`};
    expect(verifyCandidateRelease(local, candidate)).toEqual(local);
    for (const sourceIdentity of [
      null,
      {...identity, version: 2},
      {...identity, commit: candidate.sourceTree},
      {...identity, tree: candidate.sourceCommit},
      {...identity, target: 'bun-windows-arm64'},
      {...identity, bun: '1.4.3'},
    ]) {
      expect(() => verifyCandidateRelease({...local, sourceIdentity}, candidate)).toThrow();
    }
  });

  it('preserves missing selected cells independently of historical qualification labels', () => {
    const inventory = qualificationInventory({
      ...ledger,
      providers: EffectArray.map(ledger.providers, provider => ({...provider, productionQualified: true})),
    });
    expect(inventory.counts).toEqual({familyPlatformCells: 40, activeClientCells: 80, qualifiedCells: 0});
    expect(inventory.productionQualified).toBe(false);
    const tsJsCells = EffectArray.filter(inventory.cells, cell => cell.languages[0] === 'typescript');
    expect(EffectArray.map(tsJsCells, cell => cell.provider)).toEqual(
      EffectArray.map(ledger.requiredPlatforms, () => ({
        id: 'typescript-native',
        version: nativeTypeScriptAssetPins.version,
      })),
    );
    expect(inventory.scenarios).toHaveLength(43);
    expect(new Set(EffectArray.map(inventory.scenarios, scenario => scenario.id)).size).toBe(43);
    expect(EffectArray.some(inventory.scenarios, scenario => scenario.id === 'S39')).toBe(false);
    expect(EffectArray.every(inventory.cells, cell => cell.status === 'unqualified' && !cell.productionQualified)).toBe(
      true,
    );
    expect(
      EffectArray.every(inventory.cells, cell =>
        EffectArray.every(cell.clients, client => client.outcome === 'missing'),
      ),
    ).toBe(true);
    expect(
      EffectArray.map(
        EffectArray.filter(inventory.scenarios, scenario => scenario.outcome === 'deferred'),
        scenario => scenario.id,
      ),
    ).toEqual(['S29', 'S30', 'S31', 'S32']);
    expect(EffectArray.findFirst(inventory.scenarios, scenario => scenario.id === 'S43')).toMatchObject({
      value: {outcome: 'missing'},
    });
  });
  it('rejects omitted or duplicate release matrix entries', () => {
    expect(() => qualificationInventory({...ledger, requiredPlatforms: ledger.requiredPlatforms.slice(1)})).toThrow();
    expect(() => qualificationInventory({...ledger, releaseLanguages: [...ledger.releaseLanguages, 'java']})).toThrow();
    const {selectedProviders} = ledger.candidateQualification;
    expect(() =>
      qualificationInventory({
        ...ledger,
        candidateQualification: {selectedProviders: {...selectedProviders, python: selectedProviders.typescript}},
      }),
    ).toThrow();
  });
  it('is deterministic under ledger order permutations and does not mutate source evidence', () => {
    const expected = qualificationInventory(ledger);
    fc.assert(
      fc.property(
        fc.shuffledSubarray([...ledger.requiredPlatforms], {minLength: 8, maxLength: 8}),
        fc.shuffledSubarray([...ledger.providers], {
          minLength: ledger.providers.length,
          maxLength: ledger.providers.length,
        }),
        (platforms, providers) => {
          const source = {...ledger, requiredPlatforms: platforms, providers};
          const before = JSON.stringify(source);
          expect(qualificationInventory(source)).toEqual(expected);
          expect(JSON.stringify(source)).toBe(before);
        },
      ),
      {numRuns: 50},
    );
  });
  it('keeps original CLI exit witnesses when a later request producer reports the same PID', async () => {
    const pid = process.pid;
    const initialExit = Promise.withResolvers<number>();
    const laterExit = Promise.withResolvers<number>();
    const first = observeCandidateCli({pid, exited: initialExit.promise, kill: vi.fn()});
    const second = observeCandidateCli({pid, exited: laterExit.promise, kill: vi.fn()});

    initialExit.resolve(1);
    await first.exited;
    expect(first.exitObserved).toBe(true);
    expect(second.exitObserved).toBe(false);

    laterExit.reject(new Error('Wait failed'));
    await expect(second.exited).rejects.toThrow('Wait failed');
    expect(second.exitObserved).toBe(false);
  });
  it('retains the owned child and awaits the original SDK auto-close after invalid initialize', async () => {
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [fileURLToPath(new URL('./invalid-initialize.cjs', import.meta.url))],
      stderr: 'pipe',
    });
    const lifecycle = observeCandidateTransport(transport);
    const client = new Client({name: 'qualification-cleanup-regression', version: '1'});
    try {
      await expect(client.connect(transport)).rejects.toThrow();
      expect(transport.pid).toBeNull();
      const pid = lifecycle.pid;
      expect(pid).toBeGreaterThan(0);
      let closed = false;
      const closing = lifecycle.close().then(() => {
        closed = true;
      });
      await Promise.resolve();
      expect(closed).toBe(false);
      expect(lifecycle.closeObserved).toBe(false);
      await closing;
      await lifecycle.waitForCloseIfStarted(AbortSignal.timeout(1000));
      expect(lifecycle.closeObserved).toBe(true);
      expect(lifecycle.pid).toBe(pid);
    } finally {
      await lifecycle.close();
      await lifecycle.waitForCloseIfStarted(AbortSignal.timeout(1000));
    }
  }, 10000);
  it('retains a failed receipt and refuses executable hash mismatch before launching any candidate', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'tn11-receipt-test-'));
    try {
      const output = join(directory, 'receipt.json');
      const manifest = join(directory, 'candidate.json');
      await writeFile(join(directory, 'threadnote'), 'must never execute');
      await writeFile(join(directory, 'release.json'), '{}');
      await writeFile(
        manifest,
        JSON.stringify({
          binary: join(directory, 'threadnote'),
          binarySha256: EffectString.repeat(64)('0'),
          releaseSha256: EffectString.repeat(64)('0'),
          sourceCommit: EffectString.repeat(40)('0'),
          sourceTree: EffectString.repeat(40)('0'),
        }),
      );
      const report = await runCandidateChecks(manifest, output);
      expect(report).toMatchObject({
        status: 'failed',
        failure: 'Candidate hash mismatch',
        fullScenarioQualified: false,
        provider: {started: false},
        cleanup: {ownedProcesses: [], ownedProcessesGone: true},
      });
      expect(JSON.parse(await readFile(output, 'utf8'))).toEqual(report);
      const previous = await readFile(output, 'utf8');
      await expect(runCandidateChecks(manifest, output)).rejects.toThrow();
      expect(await readFile(output, 'utf8')).toBe(previous);
    } finally {
      await rm(directory, {recursive: true, force: true});
    }
  });
  it('rejects transport error wrappers and canonical status/evidence changes', () => {
    const value = {version: 1, status: 'unavailable', reason: 'missing-profile', evidence: null};
    expect(checkMissingProfileTransportParity(value, wrap(value))).toBe(true);
    expect(checkMissingProfileTransportParity(value, {...wrap(value), content: [{type: 'text', text: '{}'}]})).toBe(
      false,
    );
    expect(checkMissingProfileTransportParity(value, {...wrap(value), isError: true})).toBe(false);
    expect(checkMissingProfileTransportParity(value, wrap({...value, status: 'ok'}))).toBe(false);
    expect(checkMissingProfileTransportParity(value, wrap({...value, evidence: {}}))).toBe(false);
  });
  it('redacts protocol credentials at every nested object boundary without mutating source evidence', () => {
    const value = {
      writer: {operation: 'receipt-id', capability: 'writer-secret'},
      content: [{token: 'bootstrap-secret'}],
    };
    const before = JSON.stringify(value);
    expect(protocolCapabilities(value)).toEqual(['writer-secret', 'bootstrap-secret']);
    expect(redactCapabilities(value)).toEqual({
      writer: {operation: 'receipt-id', capability: '<redacted>'},
      content: [{token: '<redacted>'}],
    });
    expect(JSON.stringify(value)).toBe(before);
  });
  it('bounds sampled status timestamps while retaining every proposal field in parity', () => {
    const value = {version: 1, status: 'ok', checkedAt: 11, page: {digest: 'fixed', chunks: []}};
    expect(checkProposalStatusTransportParity(value, {...value, checkedAt: 12}, 10, 13)).toBe(true);
    expect(checkProposalStatusTransportParity(value, {...value, checkedAt: 9}, 10, 13)).toBe(false);
    expect(checkProposalStatusTransportParity(value, {...value, checkedAt: 14}, 10, 13)).toBe(false);
    expect(
      checkProposalStatusTransportParity(
        value,
        {...value, checkedAt: 12, page: {digest: 'changed', chunks: []}},
        10,
        13,
      ),
    ).toBe(false);
  });
  it('compares complete nested canonical fields without depending on object key order or mutating inputs', () => {
    fc.assert(
      fc.property(fc.jsonValue(), extra => {
        const canonical = {
          version: 1,
          status: 'unavailable',
          reason: 'missing-profile',
          evidence: null,
          // CLI and MCP compare decoded JSON; JSON canonicalizes JavaScript -0 to 0.
          detail: [JSON.parse(JSON.stringify(extra))],
        };
        const reordered = EffectRecord.fromEntries(EffectRecord.toEntries(canonical).reverse());
        const before = JSON.stringify(canonical);
        expect(checkMissingProfileTransportParity(canonical, wrap(reordered))).toBe(true);
        expect(checkMissingProfileTransportParity(canonical, wrap({...reordered, detail: {changed: extra}}))).toBe(
          false,
        );
        expect(JSON.stringify(canonical)).toBe(before);
      }),
      {numRuns: 50},
    );
  });
});

describe('NAV05 navigation-answer branch', () => {
  it('runs every frozen case once, in an order that keeps the provider states apart', async () => {
    const {manifest, sha256} = await readNavigationAnswersManifest();
    expect(sha256).toMatch(/^[a-f0-9]{64}$/u);
    expect([...NAVIGATION_ANSWER_CASE_ORDER].sort()).toEqual(EffectArray.map(manifest.cases, entry => entry.id).sort());
    // Navigate only attaches to a running provider, so the not-running case precedes the explicit startup.
    expect(NAVIGATION_ANSWER_CASE_ORDER[0]).toBe('N4-not-running');
    // Provider states only move forward, so the runner starts and disables the provider once each.
    const states = new Map(EffectArray.map(manifest.cases, entry => [entry.id, entry.run.providerState] as const));
    const phases = EffectArray.map(NAVIGATION_ANSWER_CASE_ORDER, id =>
      ['not-running', 'branch', 'disabled'].indexOf(states.get(id) ?? ''),
    );
    expect(phases).toEqual([...phases].sort());
    const project = navigationAnswersProject(manifest, 'rust');
    expect(EffectRecord.keys(project.projectFiles)).toEqual(['Cargo.toml', 'Cargo.lock']);
    expect(() => navigationAnswersProject(manifest, 'kotlin')).toThrow('No navigation-answer project');
  });
});
