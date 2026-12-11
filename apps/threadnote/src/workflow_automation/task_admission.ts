import {Array as EffectArray, Effect, Path, Schema} from 'effect';
import * as EffectRecord from 'effect/Record';
import * as EffectString from 'effect/String';
import type {RuntimeConfig} from '@threadnote/workspace/config';
import {applyDevSkills, statusDevSkills} from '../dev_skills/index.js';
import {activeInstalledRelease, executingInstalledRelease} from '../installations.js';
import {DevSkillsError, type DevSkillsTarget} from '../dev_skills/contract.js';
import {devSkillsCompatibility, devSkillsRuntimeVersion} from '../dev_skills/manifest.js';
import {verifyGeneration, generationRoot} from '../dev_skills/inspection.js';
import {enrollmentContext, readReceipt} from '../dev_skills/registry.js';
import {fail, inCheckout} from './task_action_helpers.js';

const MAX_TARGET_CHOICES = 5;
/** The refusal code of an MCP server process that an update replaced; the CLI already runs the active release. */
export const runtimeSupersededCode = 'runtime-superseded';
const codeOf = (error: unknown) => (Schema.is(DevSkillsError)(error) ? error.code : 'inspection-failed');
const safeName = (value: string) => (/^[A-Za-z0-9._-]{1,128}$/u.test(value) ? value : '<recorded-target>');
const selectorFor = (target: DevSkillsTarget) => ({
  agent: target.surfaceId,
  scope: target.scope,
  profile: target.profile,
  ...(target.cwd === undefined ? {} : {cwd: target.cwd}),
});
const updateCommand = (target: DevSkillsTarget) =>
  `threadnote dev-skills update --agent ${safeName(target.surfaceId)} --scope ${target.scope} --profile ${target.profile}${target.cwd === undefined ? '' : ' --cwd .'}`;

/** Bounded diagnostics from recorded enrollments; one broken target does not hide the others. */
const targetChoices = Effect.fn('workflowTask.targetChoices')(function* (config: RuntimeConfig, checkout: string) {
  const context = yield* enrollmentContext(config).pipe(Effect.result);
  if (context._tag === 'Failure') return `Recorded target inspection failed (${codeOf(context.failure)}).`;
  const targets = EffectRecord.toEntries(context.success.homeIndex.targets).sort((left, right) =>
    EffectString.localeCompare(right[1].target.surfaceId)(left[1].target.surfaceId),
  );
  if (targets.length === 0)
    return 'No recorded targets; install one with `threadnote dev-skills install --agent <agent>`, then retry.';
  const choices = yield* Effect.forEach(targets.slice(0, MAX_TARGET_CHOICES), ([id, entry]) =>
    inCheckout(statusDevSkills(config, selectorFor(entry.target)), checkout).pipe(
      Effect.result,
      Effect.map(result => {
        const state =
          result._tag === 'Success'
            ? (result.success.targets[0]?.installationState ?? 'unavailable')
            : `inspection failed (${codeOf(result.failure)})`;
        const recovery =
          state === 'update-available'
            ? `; run ${updateCommand(entry.target)}${entry.target.cwd === undefined ? '' : ' from the target checkout'}`
            : '';
        return `${safeName(entry.target.surfaceId)} [${entry.target.profile}/${entry.target.scope}, installationTarget ${id}]: ${state}${recovery}`;
      }),
    ),
  );
  const remaining = targets.length - choices.length;
  return `Recorded targets: ${EffectArray.join(choices, '; ')}${remaining > 0 ? `; and ${remaining} more` : ''}.`;
});

type ExecutingRelease = 'active' | 'superseded' | 'not-installed';

/**
 * Only the active installed release may move a shared target to its own bundle. A superseded process that still
 * serves an agent would move the target back to its older bundle, and a source checkout is not a release.
 */
const executingRelease = Effect.gen(function* () {
  const executing = yield* executingInstalledRelease();
  if (!executing) return 'not-installed' as const;
  const active = yield* activeInstalledRelease();
  return active?.releaseRoot === executing.releaseRoot && active.version === executing.version
    ? ('active' as const)
    : ('superseded' as const);
}).pipe(Effect.orElseSucceed((): ExecutingRelease => 'not-installed'));

const targetRecovery = Effect.fn('workflowTask.targetRecovery')(function* (
  config: RuntimeConfig,
  checkout: string,
  target?: DevSkillsTarget,
  reason?: string,
  updateAvailable = false,
) {
  const choices = yield* targetChoices(config, checkout);
  const command =
    updateAvailable && target?.scope && target?.surfaceId && /^[A-Za-z0-9._-]{1,128}$/u.test(target.surfaceId)
      ? ` Run ${updateCommand(target)}${target.cwd === undefined ? '' : ' from the target checkout'} to update this installation, then retry.`
      : '';
  return `Select installationTarget or --installation-target from the recorded targets.${reason ? ` Inspection code: ${reason}.` : ''} ${choices}${command}`;
});

/** The installed selector is checked for start and resume, never treated as actor/publication authority. */
export const readNativeTaskInstalledTarget = (
  config: RuntimeConfig,
  installationTarget: string | undefined,
  checkout: string,
  allowedProfiles: readonly ('desktop' | 'codex-cloud-personal' | 'cursor-cloud-personal')[] = ['desktop'],
  /** Only an accepted job may supply its independently stored run generation. */
  retainedGeneration?: string,
) =>
  Effect.gen(function* () {
    if (!installationTarget) return yield* fail('needs-resources', yield* targetRecovery(config, checkout));
    const recorded = /^[a-f0-9]{64}$/u.test(installationTarget)
      ? yield* enrollmentContext(config).pipe(Effect.result)
      : undefined;
    if (recorded?._tag === 'Failure')
      return yield* fail(
        'needs-resources',
        yield* targetRecovery(config, checkout, undefined, codeOf(recorded.failure)),
      );
    const exactTarget = recorded?.success.homeIndex.targets[installationTarget]?.target;
    if (recorded && !exactTarget)
      return yield* fail('needs-resources', yield* targetRecovery(config, checkout, undefined, 'unknown-target'));
    if (exactTarget?.cwd !== undefined && exactTarget.cwd !== checkout)
      return yield* fail(
        'needs-resources',
        yield* targetRecovery(config, checkout, undefined, 'target-checkout-mismatch'),
      );
    const inspect = inCheckout(
      statusDevSkills(config, exactTarget ? selectorFor(exactTarget) : {agent: installationTarget}).pipe(Effect.result),
      checkout,
    );
    let installed = yield* inspect;
    // After a runtime install, an unmodified target is only one bundle behind: refresh it here instead of refusing.
    // Update itself refuses when owned files were edited, so user changes are never overwritten.
    const behind =
      installed._tag === 'Success' && installed.success.targets.length === 1 ? installed.success.targets[0] : undefined;
    const release =
      behind?.installationState === 'update-available' ? yield* executingRelease : ('not-installed' as const);
    const refreshable = (candidate: typeof behind): candidate is NonNullable<typeof behind> =>
      candidate !== undefined &&
      retainedGeneration === undefined &&
      candidate.enrolled &&
      candidate.enabled &&
      candidate.issues.length === 0 &&
      allowedProfiles.includes(candidate.target.profile);
    if (release === 'active' && refreshable(behind)) {
      // A concurrent start may refresh the same target first; the second inspection decides either way.
      yield* inCheckout(applyDevSkills(config, 'update', selectorFor(behind.target)), checkout).pipe(Effect.ignore);
      installed = yield* inspect;
    }
    if (installed._tag === 'Failure')
      return yield* fail(
        'needs-resources',
        yield* targetRecovery(config, checkout, undefined, codeOf(installed.failure)),
      );
    if (installed.success.targets.length !== 1)
      return yield* fail('needs-selection', 'Select exactly one installed Threadnote skill target for this task.');
    const target = installed.success.targets[0];
    const current =
      target.installationState === 'current' &&
      target.installedDigest === installed.success.bundle.digest &&
      target.installed?.digest === installed.success.bundle.digest;
    const retainedCandidate =
      retainedGeneration !== undefined &&
      (target.installationState === 'current' || target.installationState === 'update-available') &&
      target.issues.length === 0 &&
      target.installedDigest !== undefined &&
      target.installed?.digest === target.installedDigest;
    const admitted = current || retainedCandidate;
    // Only a target that the active release refreshes by itself makes the stale runtime the cause. An agent cannot
    // restart its host's MCP server, but the CLI runs the active release. A start adds the exact command.
    if (!admitted && release === 'superseded' && refreshable(target))
      return yield* fail(
        runtimeSupersededCode,
        'This Threadnote MCP server process is older than the active installed release. Run the same operation with the `threadnote workflow-automation` CLI, which runs the active release, or restart the Threadnote MCP server, then retry.',
      );
    if (!target.enrolled || !target.enabled || !allowedProfiles.includes(target.target.profile) || !admitted)
      return yield* fail(
        'needs-resources',
        yield* targetRecovery(
          config,
          checkout,
          target.target,
          target.issues[0]?.code,
          target.installationState === 'update-available',
        ),
      );
    if (retainedGeneration !== undefined) {
      const read = yield* readReceipt(target.target);
      const receipt = read.receipt;
      const retained = receipt?.generations[retainedGeneration];
      if (
        !receipt ||
        receipt.manifest.digest !== target.installedDigest ||
        !receipt.consumers[target.consumerId] ||
        !retained ||
        devSkillsCompatibility(retained, yield* devSkillsRuntimeVersion()).length > 0
      )
        return yield* fail('binding-drift', 'The selected target cannot verify this admitted authoring generation.');
      const path = yield* Path.Path;
      yield* verifyGeneration(generationRoot(path, target.target.skillRoot, retainedGeneration), retained).pipe(
        Effect.mapError(() => fail('binding-drift', 'The admitted authoring generation is missing or changed.')),
      );
    }
    return {...target, installedDigest: target.installedDigest ?? installed.success.bundle.digest};
  });
