import {Array as EffectArray, Effect, FileSystem, Option, Path, Schema} from 'effect';
import {canonicalFileUri} from '@threadnote/semantic/contracts';
import type {RuntimeConfig} from '@threadnote/workspace/config';
import {
  inspectSemanticHostProfile,
  SemanticHostProfile,
  type SemanticHostProfileScope,
  SemanticHostProfileFault,
  semanticSetupHint,
  writeSemanticHostProfile,
} from './host_profile.js';
import {
  makeSemanticAdmission,
  semanticSessionLimits,
  SemanticCompatibilityFault,
  verifyJavaSemanticCandidate,
  verifyNativeSemanticCandidate,
  verifySemanticNodeCandidate,
  inspectSemanticEndpoint,
} from './coordinator.js';
import {bundledNativeTypeScriptCandidate, verifyNativeTypeScriptCandidate} from './providers/typescript_runtime.js';
import {SemanticLanguage, SemanticSetupFault} from './provider.js';
import {semanticHostSelection, semanticSetupGap, type NativeTypeScriptHostCandidate} from './host_catalog.js';
import {semanticAgentQueryHost} from './agent_queries.js';
import {resolveSemanticRepository} from './repository_scope.js';
import {resolveWorktreeRoot} from './worktree_root.js';

const RuntimeStatus = Schema.Struct({
  sessions: Schema.Number.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(0), Schema.isLessThanOrEqualTo(8)),
  failures: Schema.Array(
    Schema.Struct({
      attempts: Schema.Number.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(0)),
      cause: Schema.optional(Schema.String),
    }),
  ).check(Schema.isMaxLength(256)),
});

const Request = Schema.Struct({
  version: Schema.Literal(1),
  callerCwd: Schema.String,
  language: Schema.optional(SemanticLanguage),
  profile: Schema.optional(SemanticHostProfile),
  expectedDigest: Schema.optional(Schema.String),
  apply: Schema.optional(Schema.Boolean),
});
const actions = {
  missing: `No semantic provider is configured for this worktree or its repository. To turn on TypeScript analysis, ${semanticSetupHint}`,
  // Setup itself found nothing to verify, so pointing back at setup would be circular.
  missingDuringSetup:
    'Configure an explicit private host profile with already installed, pinned provider and SDK artifacts; preview semantic setup first',
  disabled:
    'Graph and memory remain available; explicitly enable the known profile with semantic setup when analysis is wanted',
  incompatible:
    'Use a client supporting the retained state version, or restore a separately verified compatible configuration; do not remove recovery records',
  invalid: 'Correct the private host profile schema without discarding unknown configuration or recovery records',
  untrusted:
    'Check canonical paths, account ownership, private permissions and ACL proof; setup never repairs permissions automatically',
  'unsupported-platform':
    'Private profile ACL and descriptor proof is unavailable on this platform; use a qualified host. Graph and memory remain independent',
  indeterminate:
    'Setup publication is indeterminate; inspect the retained profile with a qualified client before retrying. Do not assume no write or remove recovery evidence',
} as const;
const staleBundledPinAction = `The saved profile pins a TypeScript compiler that fails verification and is not the one this Threadnote release ships, for example after an update. To pin the shipped compiler, ${semanticSetupHint}`;
const sameNativeCandidate = (a: NativeTypeScriptHostCandidate, b: NativeTypeScriptHostCandidate) =>
  a.executable === b.executable &&
  a.executableDigest === b.executableDigest &&
  a.sdkDirectory === b.sdkDirectory &&
  a.sdkTreeDigest === b.sdkTreeDigest;
const privateStorageAction =
  'Another account can read or write the Threadnote data home or one of its private directories. Run threadnote install to restrict the data home to its owner, or remove the group and other permissions yourself. The data home may also be on a volume that ignores ownership (on macOS, "Ignore ownership on this volume", mount option noowners). Files cannot stay private there. Move the data home to a volume that enforces ownership, or turn that option off. Setup never repairs permissions automatically';

/** The saved catalog without a legacy Node TypeScript candidate, which a native candidate replaces. */
const withoutLegacyTypeScript = (catalog: typeof SemanticHostProfile.Type.catalog | undefined) => {
  if (!catalog) return {};
  const {candidate: _legacy, ...rest} = catalog;
  return rest;
};

/** Local operational projection. No source, host paths, provider stderr or private capabilities enter the response. */
export const runSemanticDoctor = Effect.fn('semantic.doctor')(function* <R = never>(
  config: RuntimeConfig,
  input: unknown,
  action: 'doctor' | 'status' | 'setup' | 'disable' = 'doctor',
  /** Setup without a profile selects this compiler. Tests replace it; production uses the release's bundled asset. */
  bundledTypeScript?: Effect.Effect<Option.Option<NativeTypeScriptHostCandidate>, never, R>,
) {
  let javaImportPolicy = 'not-assessed';
  let javaImportMode: string | undefined;
  // Which saved profile applies (status, doctor, disable) or which one setup writes.
  let profileScope: SemanticHostProfileScope | undefined;
  const result = (state: string, nextAction: string, details: object = {}) => ({
    version: 1 as const,
    action,
    state,
    nextAction,
    graphAndMemory: 'available-independently' as const,
    versions: {profile: 1, bootstrap: 1, admission: 1, proposal: 1, journal: 1, writer: 'threadnote-writer-v1'},
    limits: semanticSessionLimits,
    policy: {
      automaticDownload: false,
      repositoryBuildPermission: false,
      javaImport: {
        state: javaImportPolicy,
        execution:
          javaImportMode === 'trusted-java-build-import-unconfined-v1'
            ? 'explicit-unconfined-grant-owned-build-support-required'
            : 'independent-pinned-importer-enforcement-required',
      },
      sourceReplay: false,
      productionQualified: false,
    },
    ...(profileScope === undefined ? {} : {profileScope}),
    ...details,
  });
  // A language that no shipped setup path configures gets its honest reason instead of a pointer back to setup.
  const language = typeof input === 'object' && input !== null && 'language' in input ? input.language : undefined;
  const setupGap = action === 'disable' ? undefined : semanticSetupGap(language);
  if (setupGap !== undefined && !Schema.is(SemanticLanguage)(language)) return result('unsupported-language', setupGap);
  const parsed = yield* Schema.decodeUnknownEffect(Request, {onExcessProperty: 'error'})(input).pipe(Effect.result);
  if (parsed._tag === 'Failure')
    return result(
      'invalid-request',
      action === 'setup'
        ? 'Run threadnote semantic setup without --json for guided setup, or provide bounded version:1 JSON with an absolute callerCwd on stdin'
        : 'Provide bounded version:1 JSON with an absolute callerCwd and only the selected operation fields',
    );
  const request = parsed.success;
  if (
    (action !== 'setup' && request.profile !== undefined) ||
    (!['setup', 'disable'].includes(action) && (request.apply !== undefined || request.expectedDigest !== undefined))
  )
    return result('invalid-request', 'Profile and apply fields are limited to explicit local setup or disable');
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  if (!path.isAbsolute(request.callerCwd))
    return result('invalid-request', 'callerCwd must be an absolute worktree root');
  const execute = Effect.gen(function* () {
    if ((yield* fs.stat(yield* fs.realPath(request.callerCwd))).type !== 'Directory')
      return result('invalid-request', 'callerCwd must identify a worktree directory');
    const root = yield* resolveWorktreeRoot(request.callerCwd);
    const worktree = canonicalFileUri((yield* path.toFileUrl(root)).href);
    const currentBundled =
      bundledTypeScript ?? bundledNativeTypeScriptCandidate().pipe(Effect.orElseSucceed(Option.none));
    // Setup without a profile selects the compiler bundled with this release for TypeScript.
    const bundled =
      action === 'setup' &&
      request.profile === undefined &&
      (request.language === undefined || semanticHostSelection[request.language].provider === 'typescript-native')
        ? Option.getOrUndefined(yield* currentBundled)
        : undefined;
    const existing = yield* inspectSemanticHostProfile(config, worktree).pipe(Effect.result);
    if (
      setupGap !== undefined &&
      !request.profile &&
      (existing._tag === 'Success'
        ? !existing.success.profile.catalog.java
        : Schema.is(SemanticHostProfileFault)(existing.failure) && existing.failure.reason === 'missing')
    )
      return result('missing', setupGap);
    if (
      existing._tag === 'Failure' &&
      !(
        action === 'setup' &&
        (request.profile || bundled) &&
        Schema.is(SemanticHostProfileFault)(existing.failure) &&
        existing.failure.reason === 'missing'
      )
    )
      return yield* existing.failure;
    const selected = existing._tag === 'Success' ? existing.success : undefined;
    javaImportPolicy = selected?.profile.javaImport ? (selected.profile.enabled ? 'configured' : 'disabled') : 'absent';
    javaImportMode = selected?.profile.javaImport?.mode;
    const bundledProfile: typeof SemanticHostProfile.Type | undefined = bundled && {
      version: 1 as const,
      enabled: true,
      worktree,
      catalog: {...withoutLegacyTypeScript(selected?.profile.catalog), nativeCandidate: bundled},
      ...(selected?.profile.javaImport ? {javaImport: selected.profile.javaImport} : {}),
    };
    const profile = action === 'setup' ? (request.profile ?? bundledProfile ?? selected?.profile) : selected?.profile;
    // Setup shares one catalog-only profile across the worktrees of a repository. A worktree that holds a Java import
    // policy, or a directory outside a resolvable Git repository, keeps its own profile. An existing worktree profile
    // without a policy is promoted: setup saves it as the repository profile and removes the worktree copy.
    const setupScope: SemanticHostProfileScope =
      action === 'setup' &&
      profile?.javaImport === undefined &&
      Option.isSome(yield* resolveSemanticRepository(worktree))
        ? 'repository'
        : 'worktree';
    profileScope = action === 'setup' ? setupScope : selected?.scope;
    // What applying this setup would do to the saved profile: guided setup reports it before asking.
    const profileChange = !selected
      ? 'create'
      : JSON.stringify(profile) === JSON.stringify(selected.profile) &&
          (action !== 'setup' || selected.scope === setupScope)
        ? 'none'
        : 'update';
    const missingAction = action === 'setup' ? actions.missingDuringSetup : actions.missing;
    if (!profile) return result('missing', missingAction);
    if (profile.worktree !== worktree) return result('incompatible', actions.incompatible);
    if (action === 'setup' && JSON.stringify(profile.javaImport) !== JSON.stringify(selected?.profile.javaImport))
      return result(
        'incompatible',
        'Use explicit local semantic import policy controls to establish, change or revoke Java import policy',
      );
    if (action === 'disable') {
      if (!request.apply)
        return result(
          'preview',
          'Pass apply:true and the current profileDigest to disable analysis; user content and recovery records are retained',
          {profileDigest: selected?.digest},
        );
      if (!selected || request.expectedDigest !== selected.digest) return result('incompatible', actions.incompatible);
      // Disable acts on the profile that applies: an inherited repository profile is disabled for every worktree
      // that inherits it; a worktree's own profile only for that worktree.
      const written = yield* writeSemanticHostProfile(
        config,
        worktree,
        {...profile, enabled: false},
        selected.digest,
        selected.scope,
      );
      javaImportPolicy = profile.javaImport ? 'disabled' : 'absent';
      javaImportMode = profile.javaImport?.mode;
      return result('disabled', actions.disabled, {profileDigest: written.digest, changed: written.changed});
    }
    if (!profile.enabled && action !== 'setup')
      return result('disabled', actions.disabled, {profileDigest: selected?.digest});
    const catalog = profile.catalog;
    const providers: {id: string; state: string; cause?: string; nextAction: string; productionQualified: false}[] = [];
    // A legacy Node TypeScript candidate refuses only the TypeScript slot; every other provider is still assessed.
    if (
      catalog.candidate &&
      (!request.language || semanticHostSelection[request.language].provider === 'typescript-native')
    )
      providers.push({
        id: 'typescript-language-server',
        state: 'incompatible',
        cause: 'legacy-candidate',
        nextAction: 'TypeScript analysis requires a host-owned native 7.1 candidate; other providers are unaffected',
        productionQualified: false,
      });
    const checks = [
      ...(catalog.nativeCandidate
        ? [
            {
              id: 'typescript-native',
              verify: verifyNativeTypeScriptCandidate(catalog.nativeCandidate),
              pin: catalog.nativeCandidate,
            },
          ]
        : []),
      ...(catalog.python ? [{id: 'basedpyright', verify: verifySemanticNodeCandidate(catalog.python, true)}] : []),
      ...(catalog.go ? [{id: 'gopls', verify: verifyNativeSemanticCandidate(catalog.go, 'gopls')}] : []),
      ...(catalog.rust
        ? [{id: 'rust-analyzer', verify: verifyNativeSemanticCandidate(catalog.rust, 'rust-analyzer')}]
        : []),
      ...(catalog.java ? [{id: 'jdtls', verify: verifyJavaSemanticCandidate(catalog.java)}] : []),
    ];
    for (const check of checks) {
      if (action !== 'setup' && request.language && semanticHostSelection[request.language].provider !== check.id)
        continue;
      if (action === 'status') {
        providers.push({
          id: check.id,
          state: 'not-assessed',
          nextAction: 'Run semantic doctor to verify exact pinned artifacts without starting an analysis provider',
          productionQualified: false,
        });
        continue;
      }
      const verified = yield* check.verify.pipe(Effect.timeoutOption(15000), Effect.result);
      const okay = verified._tag === 'Success' && verified.success._tag === 'Some';
      // A failing saved pin that differs from the compiler this release ships is stale (or custom): setup replaces
      // it. A pin equal to the shipped compiler that fails is a damaged artifact.
      const pin = 'pin' in check ? check.pin : undefined;
      const current =
        !okay && verified._tag === 'Failure' && pin !== undefined && request.profile === undefined
          ? Option.getOrUndefined(yield* currentBundled)
          : undefined;
      const stale = current !== undefined && pin !== undefined && !sameNativeCandidate(current, pin);
      providers.push({
        id: check.id,
        state: okay ? 'pinned-candidate' : 'unavailable',
        ...(okay
          ? {}
          : {
              cause: stale
                ? 'stale-bundled-pin'
                : verified._tag === 'Success'
                  ? 'deadline'
                  : Schema.is(SemanticSetupFault)(verified.failure)
                    ? verified.failure.reason
                    : 'incompatible-or-unreadable',
            }),
        nextAction: okay
          ? 'Experimental host candidate only; license, distribution and platform release qualification remain gated'
          : stale
            ? staleBundledPinAction
            : verified._tag === 'Failure' && Schema.is(SemanticSetupFault)(verified.failure)
              ? verified.failure.nextAction
              : check.id === 'typescript-native'
                ? 'Verify the host-prepared native TypeScript asset against its reviewed pins; the asset and every parent directory must be owned by you or root and not group- or other-writable (chmod g-w <dir>); no download is performed'
                : 'Verify the configured exact provider, SDK and runtime versions and SHA-256 digests, permissions and artifact bounds; no download is performed',
        productionQualified: false,
      });
    }
    // Reactivate only an existing, exact-preserved policy-only bootstrap. Nonempty catalogs still need verification.
    const policyOnlyReactivation =
      action === 'setup' &&
      request.language === undefined &&
      request.profile !== undefined &&
      selected?.profile.javaImport !== undefined &&
      !selected.profile.enabled &&
      profile.enabled &&
      JSON.stringify(selected.profile.catalog) === '{}' &&
      JSON.stringify(catalog) === '{}';
    if ((checks.length === 0 && !policyOnlyReactivation) || (request.language && providers.length === 0))
      return result('missing', missingAction, {providers});
    const unavailable = EffectArray.filter(providers, provider => provider.state === 'unavailable');
    if (unavailable.length > 0)
      return result(
        'unavailable',
        EffectArray.every(unavailable, provider => provider.cause === 'stale-bundled-pin')
          ? staleBundledPinAction
          : 'Correct the pinned host artifacts and retry; prior configuration is retained',
        {providers, profileDigest: selected?.digest},
      );
    if (action === 'setup') {
      if (!request.apply)
        return result(
          'preview',
          'Pass apply:true to save this exact private host profile; replacement also requires the current expectedDigest',
          {
            providers,
            profileDigest: selected?.digest,
            profileChange,
            ...(bundledProfile ? {providerSource: 'bundled'} : {}),
          },
        );
      // A setup that only refreshes the bundled compiler (no caller profile) applies to the profile read in this call:
      // the write below still compares against it under the lock. A caller-supplied profile replaces a different saved
      // one only against the digest the caller observed.
      const expectedDigest = request.expectedDigest ?? (bundledProfile ? selected?.digest : undefined);
      if (selected && profileChange === 'update' && expectedDigest !== selected.digest)
        return result(
          'incompatible',
          `The saved profile differs from this request. To replace it, rerun with apply:true and expectedDigest:"${selected.digest}", or run setup without a profile to refresh the bundled compiler`,
          {providers, profileDigest: selected.digest, profileChange},
        );
      const written = yield* writeSemanticHostProfile(config, worktree, profile, expectedDigest, setupScope);
      javaImportPolicy = profile.javaImport ? (profile.enabled ? 'configured' : 'disabled') : 'absent';
      javaImportMode = profile.javaImport?.mode;
      return result(
        profile.enabled ? 'configured' : 'disabled',
        profile.enabled
          ? policyOnlyReactivation
            ? 'Java import policy re-enabled; positive import still requires independently established pinned-importer enforcement'
            : 'Start an explicit semantic query; no analysis process was started by setup'
          : actions.disabled,
        {providers, profileDigest: written.digest, changed: written.changed},
      );
    }
    const directory = path.join(selected!.home, 'semantic', 'admission-v1');
    const admission = (yield* fs.exists(directory))
      ? yield* (yield* makeSemanticAdmission({directory, readOnly: true})).status
      : {
          providers: 0,
          imports: 0,
          queued: 0,
          quarantined: 0,
          nextAction: 'No semantic admission state; analysis starts only on an explicit query',
        };
    const runtime = yield* Effect.gen(function* () {
      const runtimeIdentity = yield* semanticAgentQueryHost.runtimeIdentity;
      const raw = yield* inspectSemanticEndpoint({dataHome: selected!.home, worktree, runtimeIdentity});
      if (raw === undefined) return {state: 'not-running' as const};
      const status = yield* Schema.decodeUnknownEffect(RuntimeStatus)(raw);
      return {
        state: 'running' as const,
        sessions: status.sessions,
        failures: EffectArray.map(status.failures, failure => ({
          attempts: failure.attempts,
          cause: ['exit', 'write', 'protocol', 'timeout', 'shutdown', 'prerequisite', 'capacity', 'rejected'].includes(
            failure.cause ?? '',
          )
            ? failure.cause
            : 'unknown',
          nextAction:
            failure.attempts >= 2
              ? 'Correct prerequisites; restart only after the coordinator is idle and owned cleanup is confirmed'
              : 'Reattach an explicit view once prerequisites are ready',
        })),
      };
    }).pipe(
      Effect.catch(error =>
        Effect.succeed({
          state: Schema.is(SemanticCompatibilityFault)(error) ? ('incompatible' as const) : ('not-assessed' as const),
        }),
      ),
    );
    return result('configured', admission.nextAction, {
      providers,
      profileDigest: selected?.digest,
      admission,
      runtime,
      recovery:
        'Unknown or undrained processes retain occupied reservations; inspect owned processes, then explicitly restart an idle coordinator. Writer recovery uses semantic change recover and never replays source writes',
      enforcement:
        'Admission counts and sampled registered-provider-leader RSS; no OS hard memory limit or detached-descendant containment claim',
    });
  });
  return yield* execute.pipe(
    Effect.catch(error => {
      if (Schema.is(SemanticHostProfileFault)(error))
        // The check names the failed native proof without a path or value, so the user knows what to correct.
        return Effect.succeed(
          error.writerReason === undefined
            ? result(error.reason, actions[error.reason])
            : result(
                error.reason,
                error.writerReason === 'private-storage' ? privateStorageAction : actions[error.reason],
                {check: error.writerReason},
              ),
        );
      if (Schema.is(SemanticCompatibilityFault)(error))
        return Effect.succeed(result('incompatible', actions.incompatible, {component: error.component}));
      return Effect.succeed(
        result(
          'unavailable',
          'Check host filesystem permissions, pinned artifacts and bounded process availability; existing state is retained',
        ),
      );
    }),
  );
});
