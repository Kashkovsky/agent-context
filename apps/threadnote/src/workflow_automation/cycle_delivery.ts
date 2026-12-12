import {Cause, Context, Effect, Option, Schema, Array as EffectArray, String as EffectString} from 'effect';
import {runCommandEffect} from '@threadnote/platform/command';
import {SystemInfo} from '@threadnote/platform/system';
import {normalizeGitRemoteUrl} from '@threadnote/remote-memory/git/canonical_store';
import {WorkflowAutomationError} from '@threadnote/workflow-automations/contracts';
import {
  NativeCycleDeliverySchema,
  nativeCycleEffectiveParents,
  type NativeCycleDelivery,
  type NativeCycleState,
} from '@threadnote/workflow-automations/cycle';
import {nativeCycleCoverage, type NativeCycleRuntime} from '@threadnote/workflow-automations/cycle-runtime';
import {nativeWatchPullRequest, observeNativeWatchPullIdentity} from './watch_provider.js';
import {hasMergedWatchProofMarker} from './task_watched_merge_proof.js';
import {stableJson} from '../workflow_memory/protocol.js';

const invalid = (reason = 'the base reference could not be verified') =>
  WorkflowAutomationError.make({
    code: 'base-ref-unverified',
    message: `PR base requires an unambiguous standard remote-tracking ref in the same GitHub repository: ${reason}.`,
  });
const fail = (code: string, message: string) => WorkflowAutomationError.make({code, message});
/** Supplied by the task watch path while its exact terminal readback is locked. */
export const CurrentNativeTerminalDeliveryWatch = Context.Reference<
  ((delivery: NativeCycleDelivery) => Effect.Effect<void, WorkflowAutomationError>) | undefined
>('threadnote/NativeTerminalDeliveryWatch', {defaultValue: () => undefined});

/** Allows the native closeout route to promote the exact stored open receipt. */
export const CurrentNativeCloseoutMerge = Context.Reference<boolean>('threadnote/NativeCloseoutMerge', {
  defaultValue: () => false,
});

export const hasCanonicalNativeMergeProof = (receipt: NativeCycleDelivery | undefined) =>
  receipt?.pr?.state === 'merged' &&
  (receipt.mergedSource !== undefined ||
    (receipt.watch?.state === 'terminal' && hasMergedWatchProofMarker(receipt.watch.evidence)));

export const requireCanonicalNativeCloseoutMerges = (
  cycle: NativeCycleState,
  source: {readonly repo: string; readonly head: string; readonly tree: string},
  legacyAdmission = false,
) =>
  Effect.gen(function* () {
    if (cycle.plan.delivery !== 'pr') return;
    for (const phase of cycle.plan.phases) {
      const receipt = cycle.phases[phase.id]?.delivery;
      let merge = receipt?.mergedSource;
      if (!hasCanonicalNativeMergeProof(receipt)) {
        if (!legacyAdmission || receipt?.pr?.state !== 'merged')
          return yield* fail(
            'finish-scope',
            `Phase ${phase.id} needs a verified merged PR receipt. Use task finish to check delivery.`,
          );
        merge = (yield* verifyNativeCloseoutMerge(source.repo, cycle, receipt)).source;
      }
      if (merge) yield* requireNativeCloseoutSource(cycle, phase.id, merge, source);
    }
  });

export const requireNativeCloseoutSource = (
  cycle: NativeCycleState,
  phaseId: string,
  merge: NonNullable<NativeCycleDelivery['mergedSource']>,
  source: {readonly repo: string; readonly head: string; readonly tree: string},
) =>
  Effect.gen(function* () {
    if (merge.advancedTree) {
      if (source.tree === merge.advancedTree && (source.head === merge.headSha || source.head === merge.mergeCommit))
        return;
      // An earlier merge can be part of the current source of a later, separately delivered phase.
      if (
        phaseId !== cycle.plan.phases.at(-1)?.id &&
        (yield* nativeCommitDescends(source.repo, merge.mergeCommit, source.head))
      )
        return;
    } else if (
      (yield* nativeCommitDescends(source.repo, merge.headSha, source.head)) ||
      (yield* nativeCommitDescends(source.repo, merge.mergeCommit, source.head))
    )
      return;
    return yield* fail('closeout-source-drift', `Use the exact verified merged source of phase ${phaseId}.`);
  });

/** Internal authority prepared from canonical maintenance validation, never from a cycle request. */
export const CurrentNativeMaintenanceProof = Context.Reference<
  {readonly head: string; readonly tree: string; readonly marker: string} | undefined
>('threadnote/NativeMaintenanceProof', {defaultValue: () => undefined});

export const nativeMaintenanceProofError = (message: string) => fail('maintenance-proof-unverified', message);

const gitObjectId = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u;
const remoteName = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;
const supportedURL =
  /^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/?$/u;
const sshAliasURL =
  /^(?:git@([A-Za-z0-9][A-Za-z0-9.-]{0,252}):|ssh:\/\/git@([A-Za-z0-9][A-Za-z0-9.-]{0,252})\/)([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+?)(?:\.git)?\/?$/u;
const githubSshHosts = new Set(['github.com', 'ssh.github.com']);

const readGit = (repo: string, args: readonly string[]) =>
  runCommandEffect('git', ['--no-optional-locks', '-c', 'core.warnAmbiguousRefs=true', '-C', repo, ...args], {
    timeoutMs: 30_000,
    maxOutputBytes: 16_384,
  }).pipe(
    Effect.flatMap(result =>
      EffectString.trim(result.stderr) ? Effect.fail(undefined) : Effect.succeed(EffectString.trim(result.stdout)),
    ),
    Effect.mapError(() => invalid(`git ${args[0]} failed or printed a warning in this checkout`)),
  );

/** Absent configuration is an empty value; any other failure is unverified. */
const readGitConfig = (repo: string, args: readonly string[]) =>
  runCommandEffect('git', ['--no-optional-locks', '-C', repo, 'config', ...args], {
    timeoutMs: 30_000,
    maxOutputBytes: 16_384,
    allowFailure: true,
  }).pipe(
    Effect.flatMap(result =>
      EffectString.trim(result.stderr) || (result.exitCode !== 0 && result.exitCode !== 1)
        ? Effect.fail(undefined)
        : Effect.succeed(result.exitCode === 0 ? EffectString.trim(result.stdout) : ''),
    ),
    Effect.mapError(() => invalid('git config failed or printed a warning in this checkout')),
  );

const fetchMappingFix = (remote: string) =>
  `remote ${remote} must fetch with the standard mapping or none; run git config --replace-all remote.${remote}.fetch '+refs/heads/*:refs/remotes/${remote}/*'`;

const fetchMappingIsStandard = (remote: string, mapping: string) => {
  const standard = `refs/heads/*:refs/remotes/${remote}/*`;
  return mapping === '' || mapping === standard || mapping === '+' + standard;
};

/**
 * The lowercase https GitHub repository a fetch URL reaches, or undefined. An SSH host alias counts only when
 * ssh's own resolved configuration names a GitHub host and no custom ssh command could connect elsewhere.
 */
const githubRepositoryOf = Effect.fn('workflowAutomation.cycle.githubRepositoryOf')(function* (
  repo: string,
  url: string,
) {
  if (supportedURL.test(url)) return EffectString.toLowerCase(`https://${normalizeGitRemoteUrl(url)}`);
  const alias = sshAliasURL.exec(url);
  if (!alias) return undefined;
  const environment = (yield* SystemInfo).environment();
  if (environment.GIT_SSH || environment.GIT_SSH_COMMAND || (yield* readGitConfig(repo, ['--get', 'core.sshCommand'])))
    return undefined;
  const resolved = yield* runCommandEffect('ssh', ['-G', alias[1] ?? alias[2]], {
    timeoutMs: 10_000,
    maxOutputBytes: 65_536,
  }).pipe(Effect.option);
  const hostname = Option.flatMap(resolved, result =>
    Option.fromNullishOr(/^hostname (\S+)$/mu.exec(result.stdout)?.[1]),
  );
  return Option.isSome(hostname) && githubSshHosts.has(EffectString.toLowerCase(hostname.value))
    ? EffectString.toLowerCase(`https://github.com/${alias[3]}`)
    : undefined;
});

const observe = Effect.fn('workflowAutomation.cycle.observeBaseBinding')(function* (
  repo: string,
  comparisonRef: string,
  pr: NonNullable<NativeCycleDelivery['pr']>,
  absentRef?: string,
) {
  const target = yield* Effect.try({
    try: () => nativeWatchPullRequest(pr.url),
    catch: () => invalid('the PR URL is not a GitHub pull request'),
  });
  const repository = EffectString.toLowerCase(`https://github.com/${target.owner}/${target.repo}`);
  const remotes = EffectString.split(yield* readGit(repo, ['remote']), '\n');
  if (remotes.length > 16 || !EffectArray.every(remotes, name => remoteName.test(name)))
    return yield* invalid('this checkout has more than 16 remotes or a remote name that cannot be verified');
  const ref =
    absentRef ??
    (yield* readGit(repo, ['rev-parse', '--symbolic-full-name', '--verify', '--end-of-options', comparisonRef]));
  const candidates = EffectArray.filter(
    remotes,
    remote =>
      ref === `refs/remotes/${remote}/${pr.baseBranch}` &&
      (comparisonRef === `${remote}/${pr.baseBranch}` || comparisonRef === ref),
  );
  if (candidates.length !== 1)
    return yield* invalid(
      `${comparisonRef} must name exactly one remote-tracking branch refs/remotes/<remote>/${pr.baseBranch}`,
    );
  const remote = candidates[0];
  const mappings: string[] = [];
  for (const name of remotes) {
    const mapping = yield* readGitConfig(repo, ['--get-all', `remote.${name}.fetch`]);
    if (!fetchMappingIsStandard(name, mapping)) return yield* invalid(fetchMappingFix(name));
    mappings.push(mapping);
  }
  const url = yield* readGit(repo, ['remote', 'get-url', '--all', remote]);
  if ((yield* githubRepositoryOf(repo, url)) !== repository)
    return yield* invalid(
      `Remote ${remote} must fetch from a single github.com URL, or an SSH alias whose HostName is github.com, for ${target.owner}/${target.repo}`,
    );
  const commit = absentRef
    ? undefined
    : yield* readGit(repo, ['rev-parse', '--verify', '--end-of-options', ref + '^{commit}']);
  if (commit !== undefined && !gitObjectId.test(commit)) return yield* invalid(`${ref} is not a commit`);
  return {binding: {ref, remote, repository}, witness: JSON.stringify({ref, remotes, mappings, url, commit})};
});

const observeStableBase = Effect.fn('workflowAutomation.cycle.observeStableBase')(function* (
  repo: string,
  comparisonRef: string,
  pr: NonNullable<NativeCycleDelivery['pr']>,
  absentRef?: string,
) {
  return yield* Effect.gen(function* () {
    const before = yield* observe(repo, comparisonRef, pr, absentRef);
    const after = yield* observe(repo, comparisonRef, pr, absentRef);
    if (before.witness !== after.witness)
      return yield* invalid('the remote configuration changed while it was being verified; retry');
    return before.binding;
  }).pipe(
    Effect.timeout('30 seconds'),
    Effect.catchIf(Cause.isTimeoutError, () => Effect.fail(invalid('verifying the remote configuration timed out'))),
  );
});

/** Verify a supplied PR URL belongs to a repository declared by this checkout. */
export const verifyNativeCycleDeliveryRepository = Effect.fn('workflowAutomation.cycle.verifyDeliveryRepository')(
  function* (repo: string, input: unknown) {
    const delivery = yield* Schema.decodeUnknownEffect(NativeCycleDeliverySchema)(input, {
      onExcessProperty: 'error',
    }).pipe(
      Effect.mapError(() =>
        WorkflowAutomationError.make({code: 'invalid-cycle', message: 'Invalid delivery receipt.'}),
      ),
    );
    const pr = delivery.pr;
    if (!pr) return yield* invalid('the delivery has no PR');
    return yield* verifyNativePrRepository(repo, pr.url);
  },
);

/** New receipts receive proof here; stored exact merged replay uses the immutable domain path. */
export const bindNativeCycleDeliveryBase = Effect.fn('workflowAutomation.cycle.bindDeliveryBase')(function* (
  repo: string,
  comparisonRef: string,
  input: unknown,
) {
  const delivery = yield* Schema.decodeUnknownEffect(NativeCycleDeliverySchema)(input, {
    onExcessProperty: 'error',
  }).pipe(
    Effect.mapError(() => WorkflowAutomationError.make({code: 'invalid-cycle', message: 'Invalid delivery receipt.'})),
  );
  const pr = delivery.pr;
  if (pr?.baseRefBinding) return yield* invalid('a base binding cannot be supplied by the caller');
  if (!pr) return delivery;
  if (comparisonRef === pr.baseBranch) {
    const resolved = yield* readGit(repo, [
      'rev-parse',
      '--symbolic-full-name',
      '--verify',
      '--end-of-options',
      comparisonRef,
    ]);
    if (resolved !== `refs/heads/${pr.baseBranch}`)
      return yield* invalid(`${pr.baseBranch} must resolve to the local branch refs/heads/${pr.baseBranch}`);
    return delivery;
  }
  const baseRefBinding = yield* observeStableBase(repo, comparisonRef, pr);
  return {...delivery, pr: {...pr, baseRefBinding}};
});

/** Preserve the canonical original binding when GitHub retargeted and the exact ref was pruned. */
export const verifyNativeRetargetedBaseBinding = Effect.fn('workflowAutomation.cycle.verifyRetargetedBaseBinding')(
  function* (repo: string, comparisonRef: string, receipt: NativeCycleDelivery) {
    const pr = receipt.pr;
    if (!pr) return yield* invalid('the delivery has no PR');
    const binding = pr.baseRefBinding;
    const ref = binding?.ref ?? `refs/heads/${pr.baseBranch}`;
    const verify = (args: readonly string[]) =>
      runCommandEffect('git', ['--no-optional-locks', '-C', repo, ...args], {
        timeoutMs: 30_000,
        maxOutputBytes: 4096,
        allowFailure: true,
      }).pipe(Effect.mapError(() => invalid('the historical PR base reference could not be checked')));
    const exists = yield* verify(['show-ref', '--verify', '--quiet', '--', ref]);
    if (exists.exitCode === 0 && !EffectString.trim(exists.stderr)) {
      const {baseRefBinding: _baseRefBinding, ...unboundPr} = pr;
      const rebound = yield* bindNativeCycleDeliveryBase(repo, comparisonRef, {...receipt, pr: unboundPr});
      if (stableJson(rebound.pr?.baseRefBinding) !== stableJson(binding))
        return yield* invalid('the historical PR base no longer matches its canonical receipt');
      return;
    }
    if (exists.exitCode !== 1 || EffectString.trim(exists.stderr))
      return yield* invalid('the historical PR base reference could not be checked');
    const shadow = yield* verify([
      '-c',
      'core.warnAmbiguousRefs=true',
      'rev-parse',
      '--symbolic-full-name',
      '--verify',
      '--quiet',
      '--end-of-options',
      comparisonRef,
    ]);
    if (shadow.exitCode !== 1 || EffectString.trim(shadow.stdout) || EffectString.trim(shadow.stderr))
      return yield* invalid('another reference now resolves the historical PR base');
    if (binding) {
      const verified = yield* observeStableBase(repo, comparisonRef, pr, ref);
      if (stableJson(verified) !== stableJson(binding))
        return yield* invalid('the historical PR base no longer matches its canonical receipt');
    } else if (comparisonRef !== pr.baseBranch) {
      return yield* invalid('the historical PR base no longer matches its canonical receipt');
    }
  },
);

export const verifyNativeHistoricalDeliveryBase = (
  repo: string,
  comparisonRef: string,
  delivery: NativeCycleDelivery,
  retargeted: boolean,
) =>
  Effect.gen(function* () {
    const pr = delivery.pr;
    if (!pr) return;
    if (retargeted) return yield* verifyNativeRetargetedBaseBinding(repo, comparisonRef, delivery);

    const {baseRefBinding, ...unboundPr} = pr;
    const rebound = yield* bindNativeCycleDeliveryBase(repo, comparisonRef, {...delivery, pr: unboundPr});
    if (stableJson(rebound.pr?.baseRefBinding) !== stableJson(baseRefBinding))
      return yield* fail('base-ref-unverified', 'The historical PR base no longer matches its canonical receipt.');
  });

/** A published open PR advances only to its exact merged receipt with the same source, authority and watch consumer. */
export const decodeNativeHistoricalMergeReceipt = (
  prior: NativeCycleDelivery | undefined,
  input: unknown,
  publishedHead: string,
) =>
  Effect.gen(function* () {
    const priorPr = prior?.pr;
    if (prior?.delivery !== 'pr' || priorPr?.state !== 'open')
      return yield* fail('delivery-conflict', 'Historical PR completion needs its prior canonical open receipt.');
    const incoming = yield* Schema.decodeUnknownEffect(NativeCycleDeliverySchema, {onExcessProperty: 'error'})(
      input,
    ).pipe(Effect.mapError(() => fail('invalid-cycle', 'Invalid historical PR completion receipt.')));
    const incomingPr = incoming.pr;
    if (!incomingPr || incoming.delivery !== 'pr' || incomingPr.state !== 'merged')
      return yield* fail('delivery-conflict', 'A published PR can only advance with its exact merged receipt.');
    const identity = (receipt: NativeCycleDelivery, pr: NonNullable<NativeCycleDelivery['pr']>) =>
      stableJson({...receipt, pr: {...pr, state: 'open' as const}, watch: undefined});
    if (
      identity(prior, priorPr) !== identity(incoming, incomingPr) ||
      prior.watch?.state !== 'active' ||
      incoming.watch?.state !== 'terminal' ||
      prior.watch.prUrl !== priorPr.url ||
      prior.watch.headSha !== publishedHead ||
      incoming.watch.prUrl !== priorPr.url ||
      incoming.watch.consumerId !== prior.watch.consumerId ||
      incoming.watch.stateDir !== prior.watch.stateDir ||
      incoming.watch.consumerKind !== prior.watch.consumerKind
    )
      return yield* fail(
        'delivery-conflict',
        'Historical PR completion must preserve the exact published source, authority, and watch consumer.',
      );
    return {...incoming, watch: incoming.watch};
  });

/** Bind a monitor to a repository without requiring a workflow delivery receipt. */
export const verifyNativePrRepository = Effect.fn('workflowAutomation.verifyPrRepository')(function* (
  repo: string,
  prUrl: string,
) {
  const target = yield* Effect.try({
    try: () => nativeWatchPullRequest(prUrl),
    catch: () => invalid('the PR URL is not a GitHub pull request'),
  });
  const repository = EffectString.toLowerCase(`https://github.com/${target.owner}/${target.repo}`);
  const remotes = EffectString.split(yield* readGit(repo, ['remote']), '\n');
  if (remotes.length > 16 || !EffectArray.every(remotes, name => remoteName.test(name)))
    return yield* invalid('this checkout has more than 16 remotes or a remote name that cannot be verified');
  let matchedRemote: string | undefined;
  for (const remote of remotes) {
    const urls = EffectString.split(yield* readGit(repo, ['remote', 'get-url', '--all', remote]), '\n');
    const matchingUrls: string[] = [];
    for (const url of urls) if ((yield* githubRepositoryOf(repo, url)) === repository) matchingUrls.push(url);
    if (matchingUrls.length > 0) {
      if (urls.length !== 1 || matchingUrls.length !== 1)
        return yield* invalid(`Remote ${remote} must have exactly one fetch URL`);
      matchedRemote = remote;
    }
    const mapping = yield* readGitConfig(repo, ['--get-all', `remote.${remote}.fetch`]);
    if (!fetchMappingIsStandard(remote, mapping)) return yield* invalid(fetchMappingFix(remote));
  }
  if (!matchedRemote)
    return yield* invalid(
      `no remote fetches from github.com/${target.owner}/${target.repo}, directly or through an SSH alias whose HostName is github.com`,
    );
  return {repository, remote: matchedRemote};
});

/** Read commit objects directly, without grafts, replacements, a commit-graph cache or lazy fetching. */
export const readNativeCycleGitProof = (
  checkout: string,
  args: readonly string[],
  input?: Uint8Array,
  maxOutputBytes = 4096,
) =>
  Effect.gen(function* () {
    const system = yield* SystemInfo;
    return yield* runCommandEffect(
      'git',
      [
        '--no-optional-locks',
        '--no-replace-objects',
        '-c',
        'core.commitGraph=false',
        '-c',
        'advice.graftFileDeprecated=false',
        '-C',
        checkout,
        ...args,
      ],
      {
        timeoutMs: 30_000,
        maxOutputBytes,
        allowFailure: true,
        // Git for Windows maps /dev/null to NUL. An empty path can warn during commit parsing.
        env: {...system.environment(), GIT_NO_LAZY_FETCH: '1', GIT_GRAFT_FILE: '/dev/null', GIT_TEST_COMMIT_GRAPH: '0'},
        ...(input ? {input} : {}),
      },
    );
  });

/**
 * Fetch exactly the named commits that this checkout lacks, so closeout does not need a manual `git fetch`.
 * It writes objects only: no ref, tag or FETCH_HEAD changes. A failure is left to the proof that needs the commit.
 */
export const fetchMissingNativeMergeCommits = Effect.fn('workflowAutomation.cycle.fetchMergeCommits')(function* (
  checkout: string,
  remote: string,
  commits: readonly string[],
) {
  const missing: string[] = [];
  for (const commit of new Set(commits))
    if ((yield* readNativeCycleGitProof(checkout, ['cat-file', '-e', `${commit}^{commit}`])).exitCode !== 0)
      missing.push(commit);
  if (missing.length === 0) return;
  const system = yield* SystemInfo;
  yield* runCommandEffect(
    'git',
    [
      '-C',
      checkout,
      'fetch',
      '--quiet',
      '--no-tags',
      '--no-write-fetch-head',
      '--no-recurse-submodules',
      remote,
      ...missing,
    ],
    {
      timeoutMs: 60_000,
      maxOutputBytes: 4096,
      allowFailure: true,
      env: {...system.environment(), GIT_TERMINAL_PROMPT: '0'},
    },
  ).pipe(Effect.ignore);
});

/**
 * Fetch missing commits of a stored PR receipt from its verified remote. If the remote cannot be verified, it does
 * nothing, so the proof that needs the commits reports what is missing.
 */
export const fetchMissingNativeReceiptCommits = Effect.fn('workflowAutomation.cycle.fetchReceiptCommits')(function* (
  checkout: string,
  receipt: unknown,
  commits: readonly string[],
) {
  const verified = yield* Effect.option(verifyNativeCycleDeliveryRepository(checkout, receipt));
  if (Option.isNone(verified)) return;
  yield* fetchMissingNativeMergeCommits(
    checkout,
    verified.value.remote,
    EffectArray.filter(commits, id => gitObjectId.test(id)),
  );
});

/** Whether `ancestor` is `descendant` or one of its ancestors. This check never fetches a missing commit. */
export const nativeCommitDescends = Effect.fn('workflowAutomation.cycle.commitDescends')(function* (
  checkout: string,
  ancestor: string,
  descendant: string,
) {
  if (ancestor === descendant) return true;
  const shallow = yield* readNativeCycleGitProof(checkout, ['rev-parse', '--is-shallow-repository']);
  if (shallow.exitCode !== 0 || EffectString.trim(shallow.stdout) !== 'false')
    return yield* fail(
      'merged-head-unavailable',
      'This checkout is shallow, so its commit ancestry is incomplete. Run git fetch --unshallow from the PR remote, then retry.',
    );
  for (const commit of [ancestor, descendant])
    if ((yield* readNativeCycleGitProof(checkout, ['cat-file', '-e', `${commit}^{commit}`])).exitCode !== 0)
      return yield* fail(
        'merged-head-unavailable',
        `Commit ${commit} of the merged PR is not in this checkout. Fetch commit ${commit} from the PR remote, then retry.`,
      );
  const {exitCode} = yield* readNativeCycleGitProof(checkout, ['merge-base', '--is-ancestor', ancestor, descendant]);
  if (exitCode > 1)
    return yield* fail('merged-head-unavailable', 'git merge-base could not compare the phase and merged PR heads.');
  return exitCode === 0;
});

/** Read the tree or first parent of a commit; a missing commit is unavailable, with its fetch hint. */
const readNativeCommitObject = Effect.fn('workflowAutomation.cycle.readCommitObject')(function* (
  checkout: string,
  commit: string,
  suffix: '^{tree}' | '^1',
) {
  const result = yield* readNativeCycleGitProof(checkout, [
    'rev-parse',
    '--verify',
    '--end-of-options',
    `${commit}^{commit}${suffix}`,
  ]);
  const object = EffectString.trim(result.stdout);
  if (result.exitCode !== 0 || EffectString.trim(result.stderr) || !gitObjectId.test(object))
    return yield* fail(
      'merged-head-unavailable',
      `Git could not read ${commit}${suffix} in this checkout. Fetch commit ${commit} from the PR remote, then retry.`,
    );
  return object;
});

/** NUL-separated changed paths between two commits; names that are not valid UTF-8 are unavailable. */
const readNativeChangedPaths = Effect.fn('workflowAutomation.cycle.readChangedPaths')(function* (
  checkout: string,
  from: string,
  to: string,
) {
  const result = yield* readNativeCycleGitProof(
    checkout,
    ['diff', '--name-only', '-z', '--no-renames', '--no-ext-diff', '--ignore-submodules=none', from, to, '--'],
    undefined,
    16 * 1024 * 1024,
  );
  if (result.exitCode !== 0 || EffectString.trim(result.stderr) || EffectString.includes('\uFFFD')(result.stdout))
    return yield* fail('merged-head-unavailable', `Git could not list the paths changed from ${from} to ${to}.`);
  return EffectArray.filter(EffectString.split(result.stdout, '\0'), Boolean);
});

/** A later phase of the same PR: its delivered head and the pinned baseline its accepted snapshot reviewed from. */
export interface NativeLaterPhaseWitness {
  readonly head: string;
  readonly baselineHead: string;
  readonly baselineTree: string;
}

/** What a rebased earlier phase head needs to reach the merged head; see `nativePhaseHeadReaches`. */
export interface NativeRebasedPhaseEvidence {
  readonly phaseId: string;
  readonly mergeCommit: string | undefined;
  readonly laterPhases: readonly NativeLaterPhaseWitness[];
}

/** Later phases of the same PR with a clean review, no blocker, of their own snapshot of the delivered tree. */
export const nativeLaterPhaseWitnesses = (
  runtime: NativeCycleRuntime,
  phaseId: string,
  prUrl: string,
): readonly NativeLaterPhaseWitness[] => {
  const index = EffectArray.findFirstIndex(runtime.state.plan.phases, phase => phase.id === phaseId);
  if (Option.isNone(index)) return [];
  return EffectArray.flatMap(runtime.state.plan.phases.slice(index.value + 1), phase => {
    const delivery = runtime.state.phases[phase.id]?.delivery;
    const baseline = runtime.baselines[phase.id];
    // A waiver, a waived blocker, or a review of another snapshot is no content evidence.
    const reviewed = EffectArray.some(runtime.snapshots, ({snapshot}) => {
      if (
        snapshot.phaseId !== phase.id ||
        snapshot.tree !== delivery?.validatedTree ||
        snapshot.baseTree !== baseline?.tree
      )
        return false;
      const coverage = nativeCycleCoverage(runtime, snapshot);
      return coverage._tag === 'reviewed' && coverage.match === 'exact' && !coverage.blocked;
    });
    return delivery?.pr?.url === prUrl && baseline && reviewed
      ? [{head: delivery.headSha, baselineHead: baseline.head, baselineTree: baseline.tree}]
      : [];
  });
};

/**
 * A merged PR can end above a phase's own delivered head when later phases or reviewed maintenance pushed to the
 * same PR. The merged head must descend from the delivered head in this checkout, or, after a rebase of the PR branch,
 * reach it through a later phase as `nativePhaseHeadReaches` says.
 */
export const verifyNativeMergedPhaseHead = Effect.fn('workflowAutomation.cycle.verifyMergedPhaseHead')(function* (
  checkout: string,
  deliveredHead: string,
  mergedHead: string,
  rebased?: NativeRebasedPhaseEvidence,
) {
  if (!(yield* nativePhaseHeadReaches(checkout, deliveredHead, mergedHead, rebased)))
    return yield* fail(
      'merged-head-mismatch',
      `The phase head ${deliveredHead} is not an ancestor of the merged PR head ${mergedHead}.`,
    );
});

/**
 * Whether `head` descends to `target`. A rebase of the PR branch rewrites earlier phase heads. Such a head also
 * reaches the target when a later phase head of the same PR descends to the target, Git reads that phase's pinned
 * baseline commit with its recorded tree, and the head is that baseline or one of its ancestors. Every path changed
 * from merge-base(head, M^1) to the head must also be in M^1..M, the diff that merge M applied. The range is
 * cumulative from where the branch meets the base, so integration merges from main drop out. This check does not
 * support a rebase-merge: M^1..M is then only the diff of M itself, so the check usually refuses it.
 *
 * The content authority is the later phase's full review after rebase recovery. Git proves ancestry, the baseline
 * tree and path coverage, not containment at line level: a dropped phase still passes when later phases changed the
 * same paths.
 */
export const nativePhaseHeadReaches = Effect.fn('workflowAutomation.cycle.phaseHeadReaches')(function* (
  checkout: string,
  head: string,
  target: string,
  rebased?: NativeRebasedPhaseEvidence,
) {
  if (yield* nativeCommitDescends(checkout, head, target)) return true;
  if (!rebased?.mergeCommit) return false;
  let carried = false;
  for (const later of rebased.laterPhases) {
    carried =
      (yield* nativeCommitDescends(checkout, later.head, target)) &&
      (yield* readNativeCommitObject(checkout, later.baselineHead, '^{tree}')) === later.baselineTree &&
      (yield* nativeCommitDescends(checkout, head, later.baselineHead));
    if (carried) break;
  }
  if (!carried) return false;
  const parent = yield* readNativeCommitObject(checkout, rebased.mergeCommit, '^1');
  const meet = yield* readNativeCycleGitProof(checkout, ['merge-base', head, parent]);
  const base = EffectString.trim(meet.stdout);
  if (meet.exitCode !== 0 || !gitObjectId.test(base))
    return yield* fail('merged-head-unavailable', `Git could not find where phase head ${head} meets ${parent}.`);
  const merged = new Set(yield* readNativeChangedPaths(checkout, parent, rebased.mergeCommit));
  const missing = EffectArray.filter(yield* readNativeChangedPaths(checkout, base, head), path => !merged.has(path));
  if (missing.length > 0)
    return yield* fail(
      'merged-head-mismatch',
      `Phase ${rebased.phaseId} head ${head} reaches the merged PR head only through a later phase, but the diff that merge ${rebased.mergeCommit} applied (from its first parent) lacks ${missing.length} of the phase paths: ${EffectArray.join(missing.slice(0, 5), ', ')}.`,
    );
  return true;
});

/** Caller fields and opaque refs are evidence to compare, never proof that this observation occurred. */
const observeDeliveryIdentity = (
  checkout: string,
  receipt: NativeCycleDelivery | undefined,
  options: {
    readonly allowMerged?: boolean;
    readonly requireEvidence?: boolean;
    readonly allowRetarget?: boolean;
    readonly expectedMergedHead?: string;
    readonly laterPhases?: readonly NativeLaterPhaseWitness[];
  },
) =>
  Effect.gen(function* () {
    const allowMerged = options.allowMerged === true;
    const laterPhases = options.laterPhases ?? [];
    if (!receipt?.pr) return yield* fail('invalid-pr-receipt', 'PR delivery evidence is missing.');
    if (
      options.requireEvidence &&
      (!receipt.userAuthority || !EffectString.trim(receipt.userAuthority) || !receipt.providerIdentity)
    )
      return yield* fail(
        'user-authority-required',
        'A first canonical PR delivery requires actual userAuthority and provider evidence, followed by fresh runtime verification.',
      );
    const {remote} = yield* verifyNativeCycleDeliveryRepository(checkout, receipt);
    const observation = yield* observeNativeWatchPullIdentity(receipt.pr.url);
    const {identity} = observation;
    // Only closeout sets an expected merged head. It reads these commits from this checkout.
    if (options.expectedMergedHead !== undefined && identity.state === 'merged')
      yield* fetchMissingNativeMergeCommits(
        checkout,
        remote,
        EffectArray.filter(
          [
            identity.headSha,
            observation.mergeCommit ?? '',
            ...EffectArray.flatMap(laterPhases, later => [later.head, later.baselineHead]),
          ],
          id => gitObjectId.test(id),
        ),
      );
    const retargeted = identity.baseBranch !== receipt.pr.baseBranch;
    const target = nativeWatchPullRequest(receipt.pr.url);
    const mayRetarget = options.allowRetarget && identity.state === 'merged' && receipt.pr.state === 'merged';

    // The direct verifier checks the actual same-base head against reviewed ancestry and its merge tree.
    // Other routes must match the exact expected head, including retargeted PRs.
    const verifySameBaseAdvance =
      allowMerged && identity.state === 'merged' && options.expectedMergedHead !== undefined && !retargeted;
    const expectedHead =
      allowMerged && identity.state === 'merged'
        ? (options.expectedMergedHead ??
          receipt.mergedSource?.headSha ??
          (receipt.watch?.state === 'terminal' ? receipt.watch.headSha : receipt.headSha))
        : receipt.headSha;
    if (
      EffectString.toLowerCase(identity.baseRepository) !==
        EffectString.toLowerCase(`${target.owner}/${target.repo}`) ||
      EffectString.toLowerCase(identity.headRepository) !== EffectString.toLowerCase(identity.baseRepository) ||
      (!verifySameBaseAdvance && identity.headSha !== expectedHead) ||
      identity.headBranch !== receipt.pr.branch ||
      (retargeted && !mayRetarget) ||
      (identity.state !== receipt.pr.state && !(allowMerged && identity.state === 'merged'))
    )
      return yield* fail(
        'pr-source-mismatch',
        'The remote PR repository, branches, state and exact head must match the validated phase.',
      );
    if (identity.headSha !== receipt.headSha)
      yield* verifyNativeMergedPhaseHead(checkout, receipt.headSha, identity.headSha, {
        phaseId: receipt.phaseId,
        mergeCommit: observation.mergeCommit,
        laterPhases,
      });
    const retainedIdentity = receipt.providerIdentity;
    if (
      retainedIdentity &&
      stableJson({
        ...identity,
        baseBranch: receipt.pr.baseBranch,
        headSha: receipt.headSha,
        state: allowMerged ? retainedIdentity.state : identity.state,
      }) !== stableJson(retainedIdentity)
    )
      return yield* fail('pr-source-mismatch', 'The provider identity changed from its exact provisional evidence.');
    return {...observation, retargeted};
  });

const unverifiedRetarget = (reason: string) =>
  fail('pr-source-mismatch', `The merged PR's retargeted base could not be verified: ${reason}.`);

const mergedObject = (value: string | undefined) =>
  value !== undefined && gitObjectId.test(value) ? value : undefined;

/** Check a base-only tree advance without running Git merge drivers or changing the checkout. */
export const verifyNativeMergeTreeOnAdvancedBase = Effect.fn('workflowAutomation.cycle.verifyMergeTreeOnAdvancedBase')(
  function* (checkout: string, head: string, mergeCommit: string) {
    const mismatch = fail('pr-source-mismatch', 'The merge result tree does not preserve the verified PR changes.');
    const read = (args: readonly string[], maxOutputBytes = 4096) =>
      readNativeCycleGitProof(checkout, args, undefined, maxOutputBytes).pipe(
        Effect.flatMap(result =>
          result.exitCode === 0 && !EffectString.trim(result.stderr)
            ? Effect.succeed(
                EffectString.endsWith('\n')(result.stdout) ? EffectString.slice(0, -1)(result.stdout) : result.stdout,
              )
            : Effect.fail(mismatch),
        ),
      );
    if ((yield* read(['rev-parse', '--is-shallow-repository'])) !== 'false') return yield* mismatch;
    const target = mergedObject(yield* read(['rev-parse', '--verify', '--end-of-options', `${mergeCommit}^1`]));
    if (!target) return yield* mismatch;
    const base = mergedObject(yield* read(['merge-base', '--all', target, head]));
    if (!base) return yield* mismatch;
    // NUL-separated names are lossless; a name that is not valid UTF-8 fails closed.
    const paths = (from: string, to: string) =>
      read(
        [
          'diff',
          '--name-only',
          '-z',
          '--no-renames',
          '--no-ext-diff',
          '--no-textconv',
          '--ignore-submodules=none',
          from,
          to,
          '--',
        ],
        64_000,
      ).pipe(
        Effect.flatMap(value =>
          EffectString.includes('\uFFFD')(value)
            ? Effect.fail(mismatch)
            : Effect.succeed(EffectArray.filter(EffectString.split(value, '\0'), Boolean)),
        ),
      );
    const prPaths = new Set(yield* paths(base, head));
    const changedFromTarget = yield* paths(target, mergeCommit);
    if (EffectArray.some(changedFromTarget, path => !prPaths.has(path))) return yield* mismatch;
    const overlap = EffectArray.filter(yield* paths(head, mergeCommit), path => prPaths.has(path));
    if (!overlap.length) return;
    // The target also changed these PR files, so they differ from the PR head. Accept the merge only when both sides
    // of the merge square agree on them: the merge applies exactly the PR's changed lines to the target, and exactly
    // the target's changed lines to the PR head. Zero-context patches ignore line offsets and nearby edits of the
    // other side; the second comparison refuses a PR change that the merge moved to another place in the file.
    // A verbatim patch ID keeps whitespace significant; binary files change only by object ID and fail closed.
    const patchId = (from: string, to: string) =>
      Effect.gen(function* () {
        const patch = yield* readNativeCycleGitProof(
          checkout,
          [
            '--literal-pathspecs',
            'diff',
            '-U0',
            '--binary',
            '--no-renames',
            '--no-ext-diff',
            '--no-textconv',
            '--no-color',
            '--ignore-submodules=none',
            from,
            to,
            '--',
            ...overlap,
          ],
          undefined,
          64 * 1024 * 1024,
        );
        // Decoding replaces invalid UTF-8 with U+FFFD, which would make different bytes compare equal.
        if (
          patch.exitCode !== 0 ||
          EffectString.trim(patch.stderr) ||
          !patch.stdout ||
          EffectString.includes('\uFFFD')(patch.stdout)
        )
          return yield* mismatch;
        const id = yield* readNativeCycleGitProof(
          checkout,
          ['patch-id', '--verbatim'],
          new TextEncoder().encode(patch.stdout),
        );
        const value = /^([a-f0-9]{40}|[a-f0-9]{64}) /u.exec(id.stdout)?.[1];
        if (id.exitCode !== 0 || EffectString.trim(id.stderr) || !value) return yield* mismatch;
        return value;
      }).pipe(Effect.mapError(() => mismatch));
    if (
      (yield* patchId(base, head)) !== (yield* patchId(target, mergeCommit)) ||
      (yield* patchId(base, target)) !== (yield* patchId(head, mergeCommit))
    )
      return yield* mismatch;
  },
);

const requireRetargetCommit = (checkout: string, commit: string) =>
  readNativeCycleGitProof(
    checkout,
    ['cat-file', '--batch-check=%(objectname) %(objecttype)'],
    new TextEncoder().encode(commit + '\n'),
  ).pipe(
    Effect.flatMap(result =>
      result.exitCode === 0 &&
      !EffectString.trim(result.stderr) &&
      EffectString.trim(result.stdout) === `${commit} commit`
        ? Effect.void
        : Effect.fail(
            unverifiedRetarget(`Git could not read commit ${commit} in this checkout; run git fetch, then retry`),
          ),
    ),
  );

const readMergeObject = Effect.fn('workflowAutomation.cycle.readMergeObject')(function* (
  checkout: string,
  commit: string,
  suffix: '^{tree}' | '^1',
) {
  const result = yield* readNativeCycleGitProof(checkout, [
    'rev-parse',
    '--verify',
    '--end-of-options',
    commit + suffix,
  ]);
  const object = mergedObject(EffectString.trim(result.stdout));
  if (result.exitCode !== 0 || EffectString.trim(result.stderr) || !object)
    return yield* unverifiedRetarget(
      `Git could not read ${commit}${suffix} in this checkout; run git fetch, then retry`,
    );
  return object;
});

const mergedPredecessor = (state: NativeCycleState, current: NativeCycleDelivery) => {
  const parents = nativeCycleEffectiveParents(state.plan, current.phaseId);
  const matching = EffectArray.filter(
    state.plan.phases,
    // The child PR base names the parent by its local branch or by the remote head branch of its PR.
    phase =>
      parents.includes(phase.id) &&
      (phase.branch === current.pr?.baseBranch ||
        state.phases[phase.id]?.delivery?.pr?.branch === current.pr?.baseBranch),
  );
  if (matching.length !== 1)
    return Effect.fail(unverifiedRetarget('the original PR base does not name one declared predecessor'));
  const predecessor = state.phases[matching[0].id];
  const {delivery} = predecessor;
  if (predecessor.status !== 'merged' || delivery?.pr?.state !== 'merged' || delivery.pr.url === current.pr?.url)
    return Effect.fail(unverifiedRetarget(`predecessor ${matching[0].id} has no distinct canonical merged PR receipt`));
  return Effect.succeed({...delivery, pr: delivery.pr});
};

export const verifyNativeCyclePrDelivery = (
  checkout: string,
  receipt: NativeCycleDelivery | undefined,
  options: {
    readonly allowMerged?: boolean;
    readonly requireEvidence?: boolean;
    readonly maintenance?: {readonly head: string; readonly tree: string};
    readonly expectedMerge?: {readonly headSha: string; readonly tree: string};
    /** Canonical state, supplied only while closing a previously published PR. */
    readonly historicalState?: NativeCycleState;
    readonly laterPhases?: readonly NativeLaterPhaseWitness[];
  } = {},
) =>
  Effect.gen(function* () {
    const state = options.historicalState;
    const observed = yield* observeDeliveryIdentity(checkout, receipt, {
      ...options,
      allowRetarget: !!state,
      expectedMergedHead: options.expectedMerge?.headSha,
    });
    const {identity} = observed;
    if (options.expectedMerge && !observed.retargeted) {
      let expectedTree = options.expectedMerge.tree;
      if (identity.headSha !== options.expectedMerge.headSha) {
        if (options.expectedMerge.headSha !== receipt?.headSha)
          yield* verifyNativeMergedPhaseHead(checkout, options.expectedMerge.headSha, identity.headSha);
        expectedTree = yield* readNativeCommitObject(checkout, identity.headSha, '^{tree}');
      }
      const commit = mergedObject(observed.mergeCommit);
      if (!commit) return yield* fail('pr-source-mismatch', 'GitHub did not return the exact merge commit.');
      const tree = yield* readNativeCycleGitProof(checkout, [
        'rev-parse',
        '--verify',
        '--end-of-options',
        `${commit}^{commit}^{tree}`,
      ]);
      if (tree.exitCode !== 0 || EffectString.trim(tree.stderr))
        return yield* fail(
          'merged-head-unavailable',
          `Git could not read merge commit ${commit}. Fetch commit ${commit} from the PR remote, then retry.`,
        );
      const advancedTree = expectedTree !== options.expectedMerge.tree ? expectedTree : undefined;
      if (EffectString.trim(tree.stdout) !== expectedTree) {
        // Also covers a PR head that advanced after delivery: the base may have moved before the squash.
        yield* verifyNativeMergeTreeOnAdvancedBase(checkout, identity.headSha, commit);
      }
      return {...observed, advancedTree};
    }
    if (!receipt?.pr || !state || !observed.retargeted) {
      if (options.maintenance)
        return yield* nativeMaintenanceProofError(
          'Maintenance evidence applies only to terminal retargeted PR delivery.',
        );
      return observed;
    }
    const targetBranch = identity.baseBranch;
    const targetRepository = EffectString.toLowerCase(identity.baseRepository);
    const commit = mergedObject(observed.mergeCommit);
    if (!commit) return yield* unverifiedRetarget('GitHub did not return the merge commit');
    yield* requireRetargetCommit(checkout, commit);
    const mergeTree = yield* readMergeObject(checkout, commit, '^{tree}');
    if (options.maintenance) {
      if (
        mergeTree === receipt.validatedTree ||
        options.maintenance.head !== identity.headSha ||
        options.maintenance.tree !== mergeTree
      )
        return yield* nativeMaintenanceProofError(
          'The retargeted merge result must match the exact reviewed maintenance head and tree and differ from the original tree.',
        );
    } else if (mergeTree !== (options.expectedMerge?.tree ?? receipt.validatedTree)) {
      return yield* unverifiedRetarget('the merge result tree differs from the validated phase tree');
    }

    const predecessor = yield* mergedPredecessor(state, receipt);
    const previous = yield* observeDeliveryIdentity(checkout, predecessor, {allowMerged: true, allowRetarget: true});
    const previousCommit = mergedObject(previous.mergeCommit);
    if (!previousCommit)
      return yield* unverifiedRetarget(`GitHub did not return the merge commit for predecessor ${predecessor.phaseId}`);
    const predecessorTarget = nativeWatchPullRequest(predecessor.pr.url);
    if (
      EffectString.toLowerCase(`${predecessorTarget.owner}/${predecessorTarget.repo}`) !== targetRepository ||
      EffectString.toLowerCase(previous.identity.baseRepository) !== targetRepository ||
      previous.identity.baseBranch !== targetBranch
    )
      return yield* unverifiedRetarget(
        `predecessor ${predecessor.phaseId} did not merge into the same GitHub repository and target branch`,
      );
    // Walk canonical merged receipts to confirm the target belongs to this stack. Earlier
    // retargets already passed terminal delivery. Only the immediate predecessor needs a fresh read.
    let ancestor = predecessor;
    while (ancestor.pr.baseBranch !== targetBranch) {
      ancestor = yield* mergedPredecessor(state, ancestor);
      const origin = nativeWatchPullRequest(ancestor.pr.url);
      if (EffectString.toLowerCase(`${origin.owner}/${origin.repo}`) !== targetRepository)
        return yield* unverifiedRetarget(`predecessor ${ancestor.phaseId} belongs to a different GitHub repository`);
    }
    yield* requireRetargetCommit(checkout, previousCommit);
    const targetParent = yield* readMergeObject(checkout, commit, '^1');
    yield* requireRetargetCommit(checkout, targetParent);
    const shallow = yield* readNativeCycleGitProof(checkout, ['rev-parse', '--is-shallow-repository']);
    if (shallow.exitCode !== 0 || EffectString.trim(shallow.stderr) || EffectString.trim(shallow.stdout) !== 'false')
      return yield* unverifiedRetarget(
        'this checkout does not have complete commit ancestry; run git fetch --unshallow, then retry',
      );
    const ancestry = yield* readNativeCycleGitProof(checkout, [
      'merge-base',
      '--is-ancestor',
      previousCommit,
      targetParent,
    ]);
    if (ancestry.exitCode !== 0 || EffectString.trim(ancestry.stderr))
      return yield* unverifiedRetarget(
        `predecessor ${predecessor.phaseId} merge is absent from the merge result’s target-side history`,
      );
    return observed;
  });

export const verifyNativeCyclePrDeliveryIdentity = (
  checkout: string,
  receipt: NativeCycleDelivery | undefined,
  options: Omit<NonNullable<Parameters<typeof verifyNativeCyclePrDelivery>[2]>, 'expectedMerge'> = {},
) => verifyNativeCyclePrDelivery(checkout, receipt, options).pipe(Effect.map(observed => observed.identity));

export const verifyNativeCloseoutMerge = (
  checkout: string,
  state: NativeCycleState,
  receipt: NativeCycleDelivery,
  laterPhases: readonly NativeLaterPhaseWitness[] = [],
) =>
  Effect.gen(function* () {
    const pr = receipt.pr;
    if (!pr) return yield* fail('invalid-pr-receipt', 'PR delivery evidence is missing.');
    const phaseIndex = EffectArray.findFirstIndex(state.plan.phases, phase => phase.id === receipt.phaseId);
    if (Option.isNone(phaseIndex)) return yield* fail('invalid-pr-receipt', 'The PR receipt is outside this plan.');
    const last = Option.getOrUndefined(
      EffectArray.findLast(state.plan.phases.slice(phaseIndex.value), phase => {
        const other = state.phases[phase.id]?.delivery?.pr;
        return other?.url === pr.url && other.branch === pr.branch && other.baseBranch === pr.baseBranch;
      }),
    );
    const final = (last && state.phases[last.id]?.delivery) || receipt;
    const observed = yield* verifyNativeCyclePrDelivery(
      checkout,
      {...receipt, pr: {...pr, state: 'merged'}},
      {
        allowMerged: true,
        historicalState: state,
        expectedMerge: {headSha: final.headSha, tree: final.validatedTree},
        laterPhases,
      },
    );
    const mergeCommit = mergedObject(observed.mergeCommit);
    if (!mergeCommit) return yield* fail('pr-source-mismatch', 'GitHub did not return the exact merge commit.');
    return {
      source: {
        headSha: observed.identity.headSha,
        mergeCommit,
        ...('advancedTree' in observed && observed.advancedTree ? {advancedTree: observed.advancedTree} : {}),
      },
      retargeted: observed.retargeted,
    };
  });
