import {semanticActionChoiceLimits} from '../semantic/action_choices.js';
import {semanticProposalLimits} from '@threadnote/semantic/proposals';
import {semanticSessionLimits} from '../semantic/coordinator.js';
import {semanticAgentChangeLimits} from '../semantic/agent_change_protocol.js';
import {semanticProposalStoreLimits} from '../semantic/proposal_store.js';
import {typeScriptEditClosureLimits} from '../semantic/providers/typescript.js';
import {
  runSemanticAgentChange,
  runSemanticLocalWriterAdmission,
  runSemanticLocalWriterRetirement,
} from '../semantic/agent_changes.js';
import type {CliRuntimeRunner} from './cli_runtime_contract.js';
import {runSemanticAgentQuery, runSemanticAgentView} from '../semantic/agent_queries.js';
import {runSemanticReadiness} from '../semantic/readiness.js';
import {formatSemanticAgentQuery, formatSemanticAgentView, formatSemanticReadiness} from '../semantic/agent_text.js';
import {
  SemanticAgentReadOperation,
  semanticAgentBufferLimits,
  semanticReadinessLimits,
} from '../semantic/agent_query_protocol.js';
import {LspFault} from '../semantic/lsp_transport.js';
import {Array as EffectArray, Console, Effect, Schema, Stdio, Stream, String as EffectString} from 'effect';
import {Command} from 'effect/cli';
import {Identifier} from '@threadnote/semantic/contracts';
import {
  runtimePlatform,
  runtimeArchitecture,
  runtimeNativePlatformSupport,
  SystemInfo,
} from '@threadnote/platform/system';
import {boolean, optionalString} from './cli/flags.js';
import {runSemanticDoctor} from '../semantic/doctor.js';
import {runSemanticGuidedSetup} from './semantic_setup_cli.js';
import {runSemanticJavaImport} from '../semantic/java_import.js';
import {semanticSetupGap} from '../semantic/host_catalog.js';

const CapabilityRequest = Schema.Struct({language: Schema.optionalKey(Identifier)});

// Small reviewed runtime projection. Tests bind these selections to the qualification ledger;
// research evidence, host paths and pilot-only platform claims are not runtime capabilities.
const candidates: readonly {
  readonly id: string;
  readonly candidateVersion: string;
  readonly languages: readonly string[];
}[] = [
  {
    id: 'typescript-native',
    candidateVersion: '7.1.0-beta',
    languages: ['typescript', 'javascript', 'typescriptreact', 'javascriptreact'],
  },
  {id: 'basedpyright', candidateVersion: '1.40.2', languages: ['python']},
  {id: 'gopls', candidateVersion: 'v0.24.0', languages: ['go']},
  {id: 'rust-analyzer', candidateVersion: '2026-10-26', languages: ['rust']},
  {id: 'jdtls', candidateVersion: '1.63.0-202610191322', languages: ['java']},
];

/**
 * The reviewed production qualification of the provider that serves a language, from the same projection that
 * capability discovery reports. False for every provider until a release qualifies one.
 */
export function semanticLanguageProductionQualified(language: string): boolean {
  return EffectArray.some(semanticCapabilities({language}).providers, provider => provider.productionQualified);
}

/** Distribution evidence only. Discovery neither probes nor launches a provider. */
export function semanticCapabilities(input: unknown = {}) {
  const {language} = Schema.decodeUnknownSync(CapabilityRequest, {onExcessProperty: 'error'})(input);
  const deferred = language === 'kotlin';
  const setupGap = semanticSetupGap(language);
  const providers = EffectArray.flatMap(candidates, provider => {
    const languages = EffectArray.filter(provider.languages, value => language === undefined || language === value);
    return languages.length > 0
      ? [
          {
            ...provider,
            languages,
            productionQualified: false,
            qualification: 'pending' as const,
            license: {disposition: 'release-gated' as const},
          },
        ]
      : [];
  });
  return structuredClone({
    version: 1 as const,
    scope: 'distribution-catalog' as const,
    status: providers.length > 0 ? ('ok' as const) : deferred ? ('deferred' as const) : ('unsupported' as const),
    requestedLanguage: language ?? null,
    readiness: {
      installation: 'not-assessed' as const,
      project: 'not-assessed' as const,
      queries: 'requires-host-profile' as const,
      savedDisk: {
        command: 'semantic readiness',
        tool: 'semantic_readiness',
        actions: ['start', 'status', 'cancel'],
        limits: semanticReadinessLimits,
      },
      ownedBufferStartup: 'explicit-readiness-then-open' as const,
      // Policy controls alone do not make positive import ready; preserve the public readiness contract.
      authorizedJvmImport: 'unimplemented' as const,
    },
    readSurface: {
      scope: 'api-operations' as const,
      operations: [...SemanticAgentReadOperation.literals, 'context'],
      view: 'disk' as const,
      views: ['disk', 'buffer'] as const,
      bufferLimits: semanticAgentBufferLimits,
      providerCapabilities: 'assessed-per-project' as const,
      changeSurface: {
        version: 1,
        operations: ['rename', 'code-action'],
        actions: ['prepare', 'status', 'preflight', 'apply', 'recover'],
        readOnly: false,
        writerAuthorityRequired: true,
        writer: {
          admission: 'local-cli-only-task-and-closed-disk-assertion',
          authorization: 'distinct-secret-writer-capability',
          source: 'closed-disk-only-qualified-host',
          editor: 'qualified-integration-required',
          recovery: 'observational-no-source-replay',
          qualification: 'host-platform-and-runtime-proof-required',
          host: {
            platform: runtimePlatform,
            architecture: runtimeArchitecture,
            readiness: runtimeNativePlatformSupport().writer
              ? 'native-candidate-requires-qualification'
              : 'unsupported-host-writer',
          },
        },
        codeActions: {
          listing: 'retained-expiring-choice-capability',
          qualifiedInlineFamilies: [
            'source.organizeImports.ts',
            'source.sortImports.ts',
            'source.removeUnusedImports.ts',
          ],
          candidateInlineFamilies: {
            basedpyright: ['quickfix'],
            gopls: ['quickfix'],
            'rust-analyzer': ['quickfix'],
            jdtls: ['quickfix'],
          },
          resolution: 'unqualified-denied',
          candidateResources: 'whole-selected-action-refusal',
          candidateResolution: {
            gopls: 'advertised-read-only-same-deadline',
            'rust-analyzer': 'advertised-read-only-same-deadline',
            basedpyright: 'denied',
            jdtls: 'denied',
          },
          commands: 'default-deny',
          resources: 'complete-ordered-unsupported-preview',
        },
        resources: 'unsupported',
        providers: ['typescript-native', 'basedpyright', 'gopls', 'rust-analyzer', 'jdtls'],
        qualification: 'experimental-source-closure',
        limits: {
          request: semanticAgentChangeLimits,
          choices: semanticActionChoiceLimits,
          store: semanticProposalStoreLimits,
          proposal: semanticProposalLimits,
          closure: typeScriptEditClosureLimits,
          session: semanticSessionLimits,
          effectiveTargetCount: typeScriptEditClosureLimits.maxFiles,
        },
        continuation: {
          handle: 'private-read-capability-bound-to-host-profile-worktree-runtime',
          offset: 'pass-page.next-to-status; null-means-complete',
          budget: 'maxBytes-bounds-whole-response; indivisible-next-chunk-may-refuse',
          lifetime: 'absolute-ttl; retrieval-does-not-renew; restart-is-stale',
          failedPublication: 'initial-page-or-view-fence-failure-rolls-back-retention',
        },
      },
      pending: ['qualified-action-resolution', 'resource-application', 'qualified-editor-writer'],
    },
    providers,
    reason: setupGap ?? (providers.length === 0 ? 'No selected provider for this language' : null),
    nextAction:
      setupGap ??
      'Saved-disk navigation, diagnostics and document-linked context require an enabled private host profile and standalone runtime. Context requires task and position. Owned buffers require an explicit capability and documentVersion; graph and memory remain available.',
  });
}

export type SemanticCapabilities = ReturnType<typeof semanticCapabilities>;

export function formatSemanticCapabilities(result: SemanticCapabilities): string {
  return EffectArray.join(
    [
      `Semantic providers: ${result.status} (distribution catalog; installation and project not assessed)`,
      ...EffectArray.map(
        result.providers,
        provider =>
          `${EffectArray.join(provider.languages, '/')}: ${provider.id} ${provider.candidateVersion}; production qualification: ${provider.productionQualified ? 'qualified' : 'pending'}; license review: release-gated`,
      ),
      ...(result.reason && result.reason !== result.nextAction ? [result.reason] : []),
      result.nextAction,
    ],
    '\n',
  );
}

/** `whenAbsent` answers a terminal or empty stdin; malformed, oversized or late input stays null. */
export const readSemanticAgentQueryInputWithLimit = (maxBytes: number, whenAbsent: unknown = null) =>
  Effect.gen(function* () {
    // A terminal is not a request: answer at once instead of waiting for input that never comes.
    if ((yield* SystemInfo).stdinIsTTY) return whenAbsent;
    const stdio = yield* Stdio.Stdio;
    const decoder = new TextDecoder('utf-8', {fatal: true});
    const raw = yield* stdio.stdin.pipe(
      Stream.runFoldEffect(
        () => ({bytes: 0, text: ''}),
        (previous, chunk) =>
          Effect.try({
            try: () => {
              const bytes = previous.bytes + chunk.byteLength;
              if (bytes > maxBytes) throw LspFault.make({code: 'protocol'});
              return {bytes, text: previous.text + decoder.decode(chunk, {stream: true})};
            },
            catch: () => LspFault.make({code: 'protocol'}),
          }),
      ),
    );
    const text = raw.text + decoder.decode();
    if (EffectString.trim(text) === '') return whenAbsent;
    return yield* Effect.try({
      try: (): unknown => JSON.parse(text),
      catch: () => LspFault.make({code: 'protocol'}),
    });
  }).pipe(
    Effect.timeoutOption(5000),
    Effect.map(result => (result._tag === 'Some' ? result.value : null)),
    Effect.orElseSucceed(() => null),
  );

export const readSemanticAgentQueryInput = readSemanticAgentQueryInputWithLimit(65536);

/** Read-only inspection defaults to the current folder, so `semantic status` works with no stdin request. */
const readSemanticInspectionInput = Effect.gen(function* () {
  const callerCwd = (yield* SystemInfo).currentDirectory();
  // Only absent input means "this folder"; malformed input still reaches the doctor as an invalid request.
  const input = yield* readSemanticAgentQueryInputWithLimit(65536, {version: 1, callerCwd});
  return typeof input === 'object' && input !== null && !EffectArray.isArray(input) && !('callerCwd' in input)
    ? {...input, callerCwd}
    : input;
});

export function makeSemanticCommand(withRuntime: CliRuntimeRunner) {
  const capabilities = Command.make(
    'capabilities',
    {
      language: optionalString('language', 'Filter selected providers by language; Kotlin is not supported'),
      json: boolean('json', 'Print the canonical capability catalog as JSON'),
    },
    ({language, json}) => {
      const result = semanticCapabilities(language === undefined ? {} : {language});
      return Console.log(json ? JSON.stringify(result) : formatSemanticCapabilities(result));
    },
  ).pipe(Command.withDescription('List the semantic providers in this release by language; inspects no project'));
  const query = Command.make('query', {json: boolean('json', 'Print versioned semantic evidence JSON')}, ({json}) =>
    withRuntime(config =>
      Effect.gen(function* () {
        const input = yield* readSemanticAgentQueryInput;
        const result = yield* runSemanticAgentQuery(config, input);
        return yield* Console.log(json ? JSON.stringify(result) : formatSemanticAgentQuery(result));
      }),
    ),
  ).pipe(
    Command.withDescription(
      'Read saved-disk or explicitly owned buffer evidence; provide bounded request JSON on stdin',
    ),
  );
  const view = Command.make('view', {json: boolean('json', 'Print versioned owned-view JSON')}, ({json}) =>
    withRuntime(config =>
      Effect.gen(function* () {
        const result = yield* runSemanticAgentView(
          config,
          yield* readSemanticAgentQueryInputWithLimit(2 * 1024 * 1024),
        );
        return yield* Console.log(json ? JSON.stringify(result) : formatSemanticAgentView(result));
      }),
    ),
  );
  const changeDescriptions = {
    prepare: 'Preview a rename or code action as a read-only proposal; request JSON on stdin',
    status: 'Read one page of a prepared proposal by its private handle; request JSON on stdin',
    preflight: 'Check a whole prepared proposal for conflicts without writing; request JSON on stdin',
    apply: 'Apply a locally admitted proposal to closed files on disk; request JSON on stdin',
    recover: 'Reconcile an interrupted apply against the actual source without replay; request JSON on stdin',
  } as const;
  const change = Command.make('change').pipe(
    Command.withSubcommands([
      ...EffectArray.map(['prepare', 'status', 'preflight', 'apply', 'recover'] as const, action =>
        Command.make(action, {json: boolean('json', 'Print versioned proposal JSON')}, () =>
          withRuntime(config =>
            Effect.gen(function* () {
              const raw = yield* readSemanticAgentQueryInput;
              const input = typeof raw === 'object' && raw !== null ? {...raw, action} : raw;
              const result = yield* runSemanticAgentChange(config, input);
              return yield* Console.log(JSON.stringify(result));
            }),
          ),
        ).pipe(Command.withDescription(changeDescriptions[action])),
      ),
      Command.make('admit', {json: boolean('json', 'Print private writer admission JSON')}, () =>
        withRuntime(config =>
          Effect.gen(function* () {
            const result = yield* runSemanticLocalWriterAdmission(config, yield* readSemanticAgentQueryInput);
            return yield* Console.log(JSON.stringify(result));
          }),
        ),
      ).pipe(
        Command.withDescription(
          'Locally assert existing task authority and exact closed-disk ownership; private proposal input and issued capability use stdin/stdout, never argv',
        ),
      ),
      Command.make('retire', {json: boolean('json', 'Print private recovery retirement JSON')}, () =>
        withRuntime(config =>
          Effect.gen(function* () {
            const result = yield* runSemanticLocalWriterRetirement(config, yield* readSemanticAgentQueryInput);
            return yield* Console.log(JSON.stringify(result));
          }),
        ),
      ).pipe(
        Command.withDescription(
          'Explicit local terminal cleanup or discard of private recovery evidence; never writes source',
        ),
      ),
    ]),
    Command.withDescription('Preview, check and apply compiler-backed source changes such as rename'),
  );
  const operationalDescriptions = {
    doctor:
      'Check the private semantic host profile for this folder (or callerCwd in version:1 JSON on stdin); never downloads or starts a provider',
    status:
      'Show whether semantic analysis is set up for this folder (or callerCwd in version:1 JSON on stdin); read-only',
    disable: 'Turn off semantic analysis for the worktree named by callerCwd in version:1 JSON on stdin',
  } as const;
  const importDescriptions = {
    preview: 'Show the import policy for this Java build without running it; request JSON on stdin',
    apply: 'Save the previewed Java import policy; needs --authorize-import and the exact preview digests',
    revoke: 'Remove a recorded Java build import authorization',
    run: 'Run the authorized Java build import; request JSON on stdin',
  } as const;
  return Command.make('semantic').pipe(
    Command.withSubcommands([
      Command.make(
        'setup',
        {
          json: boolean('json', 'Read a version:1 JSON request on stdin and print JSON, for agents and scripts'),
          yes: boolean('yes', 'Confirm guided setup without a prompt'),
        },
        ({json, yes}) =>
          withRuntime(config =>
            Effect.gen(function* () {
              if (!json) return yield* runSemanticGuidedSetup(config, {yes});
              const result = yield* runSemanticDoctor(config, yield* readSemanticAgentQueryInput, 'setup');
              return yield* Console.log(JSON.stringify(result));
            }),
          ),
      ).pipe(
        Command.withDescription(
          'Turn on TypeScript analysis for this project with the bundled compiler; asks before it saves. --json reads a request on stdin. Java and Kotlin analysis are not available in this release',
        ),
      ),
      ...EffectArray.map(['doctor', 'status', 'disable'] as const, action =>
        Command.make(action, {json: boolean('json', 'Print bounded operational JSON')}, () =>
          withRuntime(config =>
            Effect.gen(function* () {
              const input =
                action === 'disable' ? yield* readSemanticAgentQueryInput : yield* readSemanticInspectionInput;
              const result = yield* runSemanticDoctor(config, input, action);
              return yield* Console.log(JSON.stringify(result));
            }),
          ),
        ).pipe(Command.withDescription(operationalDescriptions[action])),
      ),
      Command.make('import').pipe(
        Command.withSubcommands([
          ...EffectArray.map(['preview', 'apply', 'revoke', 'run'] as const, action =>
            Command.make(
              action,
              {
                json: boolean('json', 'Print local import policy or result JSON'),
                authorizeImport: boolean(
                  'authorize-import',
                  'Assert local host intent for this exact import policy; no human authentication or writer grant',
                ),
                acknowledgeUnconfinedBuildImport: boolean(
                  'acknowledge-unconfined-build-import',
                  'Acknowledge OS-user file access, programs and network/data disclosure for this exact trusted build import',
                ),
              },
              ({authorizeImport, acknowledgeUnconfinedBuildImport}) =>
                withRuntime(config =>
                  Effect.gen(function* () {
                    const result = yield* runSemanticJavaImport(
                      config,
                      yield* readSemanticAgentQueryInput,
                      action,
                      authorizeImport,
                      acknowledgeUnconfinedBuildImport,
                    );
                    return yield* Console.log(JSON.stringify(result));
                  }),
                ),
            ).pipe(Command.withDescription(importDescriptions[action])),
          ),
        ]),
        Command.withDescription('Preview, authorize, run or revoke a trusted Java build import for analysis'),
      ),
      capabilities,
      query,
      Command.make(
        'readiness',
        {json: boolean('json', 'Print explicit disk or owned-buffer startup progress JSON')},
        ({json}) =>
          withRuntime(config =>
            Effect.gen(function* () {
              const result = yield* runSemanticReadiness(config, yield* readSemanticAgentQueryInput);
              return yield* Console.log(json ? JSON.stringify(result) : formatSemanticReadiness(result));
            }),
          ),
      ).pipe(
        Command.withDescription(
          'Explicit provider startup: disk or owned buffer; start, status or cancel; no query warmup or writer grant',
        ),
      ),
      change,
      view.pipe(
        Command.withDescription(
          'Manage volatile owned buffers: open, update or close using JSON on stdin; no disk writes',
        ),
      ),
    ]),
    Command.withDescription(
      'Set up and query compiler-backed code intelligence (definitions, references, diagnostics)',
    ),
  );
}
