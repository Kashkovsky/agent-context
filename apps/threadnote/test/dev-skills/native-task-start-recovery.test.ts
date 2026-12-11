import {Array as EffectArray, Effect, FileSystem, Record as EffectRecord} from 'effect';
import * as EffectString from 'effect/String';
import {it as effectIt} from '@effect/vitest';
import {describe, expect} from 'vitest';
import {runCommandEffect} from '@threadnote/platform/command';
import {SystemInfo} from '@threadnote/platform/system';
import {FileLockTimeout} from '@threadnote/platform/file/lock';
import {nativeTaskStartRunId} from '@threadnote/workflow-automations/task';
import {workflowTitleSlug} from '@threadnote/workflow-automations/naming';
import {runNativeTaskStart} from '../../src/workflow_automation/task_actions.js';
import {readNativeTaskInstalledTarget} from '../../src/workflow_automation/task_admission.js';
import {readNativeWorkflowState} from '../../src/workflow_automation/store.js';
import {applyDevSkills, statusDevSkills} from '../../src/dev_skills/index.js';
import {DevSkillsSource, loadDevSkillsBundleAt} from '../../src/dev_skills/manifest.js';
import {object, run} from './native-cycle-lifecycle-fixture.js';
import {nativeFixture} from './native-automation-fixture.js';

const intent = (title: string, desiredChange = 'Expired fixture data is refreshed before return.') => ({
  title,
  currentBehavior: 'Expired fixture data is returned.',
  desiredChange,
  affectedPaths: ['source.ts'],
  acceptanceCriterion: 'The refreshed fixture value is returned.',
  verification: 'Read an expired fixture.',
  eligibilityRationale: 'One source-bound fixture behavior with no unresolved decisions.',
  eligibility: {status: 'eligible' as const},
  review: {required: false, reason: 'Bounded fixture correction.'},
});

const committedFixture = Effect.gen(function* () {
  const f = yield* nativeFixture();
  yield* f.fs.writeFileString(f.path.join(f.repo, 'existing.ts'), 'export const existing = true;\n');
  yield* runCommandEffect('git', ['-C', f.repo, 'add', 'source.ts', 'existing.ts']);
  yield* runCommandEffect('git', [
    '-C',
    f.repo,
    '-c',
    'user.name=Fixture',
    '-c',
    'user.email=fixture@example.invalid',
    'commit',
    '-m',
    'Fixture source',
  ]);
  const system = yield* SystemInfo;
  const repo = yield* f.fs.realPath(f.repo);
  const home = yield* f.fs.realPath(f.home);
  const config = {...f.config, agentContextHome: home, manifestPath: f.path.join(home, 'manifest.json')};
  const scopedSystem = {...system, currentDirectory: () => repo, homeDirectory: home};
  yield* applyDevSkills(config, 'install', {agent: 'codex'}).pipe(Effect.provideService(SystemInfo, scopedSystem));
  return {f, repo, home, config, scopedSystem};
});

describe('native task start recovery', () => {
  // Each stop point is after a busy refusal left part of the start saved: the name reservation, the bound journal,
  // the native state without a save, or an unfinished compact save.
  effectIt.effect.each([
    {stop: 'name reservation', after: 'names-v1', pending: false},
    {stop: 'bound journal', after: 'workflow-memory', pending: false},
    {stop: 'native state', after: 'native-v1', pending: false},
    {stop: 'unfinished compact save', after: 'compact-save', pending: true},
  ])('continues a start that a busy refusal stopped after the $stop', ({after, pending}) =>
    Effect.gen(function* () {
      const {f, repo, home, config, scopedSystem} = yield* committedFixture;
      const start = {
        featureName: 'Busy start',
        callerCwd: repo,
        installationTarget: 'codex',
        workflowProfile: 'standard' as const,
        // One tracked file that the start moves, and one it does not have yet.
        intent: {...intent('Busy start'), newPaths: ['existing.ts', 'later.ts']},
      };
      const runId = nativeTaskStartRunId(undefined, 'repo', workflowTitleSlug(start.featureName));
      const actualFs = yield* FileSystem.FileSystem;
      let stopped = false;
      // Another process holds a non-memory lock from the stop point on, through every bounded retry.
      const stoppingFs = {
        ...actualFs,
        rename: (source: string, to: string) =>
          stopped
            ? Effect.fail(FileLockTimeout.of(f.path.join(home, 'recall-index.lock')))
            : actualFs.rename(source, to).pipe(
                Effect.tap(() =>
                  Effect.gen(function* () {
                    if (after !== 'compact-save') {
                      stopped = EffectString.includes(after)(to);
                      return;
                    }
                    const state = (yield* readNativeWorkflowState(config, runId))?.state;
                    stopped = state?.authoringSave !== undefined && state.operations[0]?.status === 'verified';
                  }).pipe(Effect.provideService(FileSystem.FileSystem, actualFs)),
                ),
              ),
      };
      const refused = yield* runNativeTaskStart(config, start).pipe(
        Effect.provideService(SystemInfo, scopedSystem),
        Effect.provideService(FileSystem.FileSystem, stoppingFs),
        Effect.result,
      );
      // The refusal names its wait and a next call that repeats the original arguments, on MCP and on the CLI.
      expect(refused).toMatchObject({
        failure: {
          code: 'admission-busy',
          retryable: true,
          retryAfterMilliseconds: expect.any(Number),
          message: expect.stringContaining('it repeats this request'),
          next: {tool: 'workflow_task_start', command: 'start', arguments: start},
        },
      });
      if (refused._tag !== 'Failure') throw new Error('Expected a busy start refusal.');
      expect(refused.failure.retryAfterMilliseconds).toBeLessThanOrEqual(60_000);
      expect(refused.failure.next?.cli).toContain('task-start --caller-cwd');
      expect(refused.failure.next?.cli).toContain("--feature-name 'Busy start'");
      expect(refused.failure.next?.cli).toContain('--affected-path source.ts');
      expect(refused.failure.next?.cli).toContain('--new-path existing.ts --new-path later.ts');
      const repeat = refused.failure.next?.arguments;
      // The caller re-authors its intent before it retries.
      const reauthored = {...start, intent: intent('Busy start, second wording', 'Expired data is refreshed.')};
      const retried = yield* runNativeTaskStart(config, reauthored).pipe(
        Effect.provideService(SystemInfo, scopedSystem),
        Effect.result,
      );
      if (!pending) {
        expect(retried._tag).toBe('Success');
        if (retried._tag === 'Success') expect(object(retried.success).status).toBe('awaiting-user-confirmation');
        return;
      }
      // Saved children belong to the first intent, so only that intent finishes the save; the refusal names it.
      expect(retried).toMatchObject({
        failure: {code: 'pending-operation', message: expect.stringContaining('title "Busy start"')},
      });
      // An untracked file that appears before the retry stays in newPaths, so the saved shape still matches.
      yield* f.fs.writeFileString(f.path.join(repo, 'later.ts'), 'export const later = true;\n');
      const resumed = yield* runNativeTaskStart(config, repeat).pipe(Effect.provideService(SystemInfo, scopedSystem));
      expect(object(resumed)).toMatchObject({
        status: 'awaiting-user-confirmation',
        movedToAffectedPaths: ['existing.ts'],
      });
    }).pipe(run),
  );

  effectIt.effect('restarts an unfinished compact save on the current source after each in-scope edit', () =>
    Effect.gen(function* () {
      const {f, repo, home, config, scopedSystem} = yield* committedFixture;
      const start = {
        featureName: 'Edited start',
        callerCwd: repo,
        installationTarget: 'codex',
        workflowProfile: 'standard' as const,
        intent: intent('Edited start'),
      };
      const runId = nativeTaskStartRunId(undefined, 'repo', workflowTitleSlug(start.featureName));
      const actualFs = yield* FileSystem.FileSystem;
      // Each stopped start keeps only the first data page of a save that begins at or after the given operation.
      const stoppedStart = (minimumStart: number) =>
        Effect.gen(function* () {
          let stopped = false;
          const stoppingFs = {
            ...actualFs,
            rename: (source: string, to: string) =>
              stopped
                ? Effect.fail(FileLockTimeout.of(f.path.join(home, 'recall-index.lock')))
                : actualFs.rename(source, to).pipe(
                    Effect.tap(() =>
                      Effect.gen(function* () {
                        const save = (yield* readNativeWorkflowState(config, runId))?.state;
                        const reservation = save?.authoringSave;
                        stopped =
                          reservation !== undefined &&
                          reservation.operationStart >= minimumStart &&
                          save?.operations[reservation.operationStart]?.status === 'verified';
                      }).pipe(Effect.provideService(FileSystem.FileSystem, actualFs)),
                    ),
                  ),
          };
          const refused = yield* runNativeTaskStart(config, start).pipe(
            Effect.provideService(SystemInfo, scopedSystem),
            Effect.provideService(FileSystem.FileSystem, stoppingFs),
            Effect.result,
          );
          expect(refused).toMatchObject({failure: {retryable: true}});
        });
      const edit = (content: string) => f.fs.writeFileString(f.path.join(repo, 'source.ts'), content);
      yield* stoppedStart(0);
      yield* edit('export const first = true;\n');
      yield* stoppedStart(1);
      yield* edit('export const second = true;\n');
      // Changed task text never replaces the unfinished save.
      const changed = yield* runNativeTaskStart(config, {
        ...start,
        intent: intent('Edited start', 'Expired data is removed.'),
      }).pipe(Effect.provideService(SystemInfo, scopedSystem), Effect.result);
      expect(changed).toMatchObject({failure: {code: 'pending-operation'}});
      const resumed = yield* runNativeTaskStart(config, start).pipe(Effect.provideService(SystemInfo, scopedSystem));
      expect(object(resumed).status).toBe('awaiting-user-confirmation');
      const complete = (yield* readNativeWorkflowState(config, runId))?.state;
      expect(complete?.authoringSave).toBeUndefined();
      // Two discarded first data pages precede the complete save on the current source.
      expect(EffectArray.map(complete?.operations ?? [], item => item.intent.nameHint).slice(0, 3)).toEqual([
        'source',
        'source',
        'source',
      ]);
    }).pipe(run),
  );

  effectIt.effect('names the compact intent fields and resumes by featureName without intent', () =>
    Effect.gen(function* () {
      const {repo, config, scopedSystem} = yield* committedFixture;
      const base = {
        featureName: 'Intent fields',
        callerCwd: repo,
        installationTarget: 'codex',
        workflowProfile: 'standard' as const,
      };
      const missing = yield* runNativeTaskStart(config, base).pipe(
        Effect.provideService(SystemInfo, scopedSystem),
        Effect.result,
      );
      expect(missing).toMatchObject({failure: {code: 'invalid-request'}});
      if (missing._tag === 'Failure')
        for (const field of [
          'title',
          'currentBehavior',
          'desiredChange',
          'affectedPaths',
          'acceptanceCriterion',
          'verification',
          'eligibilityRationale',
          'eligibility {status: "eligible"}',
          'review {required, reason}',
        ])
          expect(missing.failure.message).toContain(field);
      const {verification: _verification, review: _review, ...partial} = intent('Intent fields');
      const incomplete = yield* runNativeTaskStart(config, {...base, intent: partial}).pipe(
        Effect.provideService(SystemInfo, scopedSystem),
        Effect.result,
      );
      expect(incomplete).toMatchObject({
        failure: {
          code: 'invalid-request',
          message: expect.stringContaining('missing verification, review {required, reason}'),
        },
      });
      const started = yield* runNativeTaskStart(config, {...base, intent: intent('Intent fields')}).pipe(
        Effect.provideService(SystemInfo, scopedSystem),
      );
      expect(object(started).status).toBe('awaiting-user-confirmation');
      const resumed = yield* runNativeTaskStart(config, base).pipe(Effect.provideService(SystemInfo, scopedSystem));
      expect(object(resumed)).toMatchObject({status: 'resumed', runId: object(started).runId});
    }).pipe(run),
  );

  effectIt.effect('refreshes an unmodified stale target only from the active installed release', () =>
    Effect.gen(function* () {
      const f = yield* nativeFixture();
      const repo = yield* f.fs.realPath(f.repo);
      const home = yield* f.fs.realPath(f.home);
      const config = {...f.config, agentContextHome: home};
      const system = yield* SystemInfo;
      const installRoot = f.path.join(yield* f.fs.realPath(f.root), 'install');
      const release = (version: string) =>
        Effect.gen(function* () {
          const releaseRoot = f.path.join(installRoot, 'versions', version);
          yield* f.fs.makeDirectory(releaseRoot, {recursive: true});
          yield* f.fs.writeFileString(f.path.join(releaseRoot, 'release.json'), JSON.stringify({version}));
          return releaseRoot;
        });
      const activeRoot = yield* release('6.0.0-test.2');
      const supersededRoot = yield* release('6.0.0-test.1');
      yield* f.fs.writeFileString(
        f.path.join(installRoot, 'active-release.json'),
        JSON.stringify({releaseRoot: yield* f.fs.realPath(activeRoot), version: '6.0.0-test.2'}),
      );
      const executing = (releaseRoot: string) => ({
        ...system,
        currentDirectory: () => repo,
        homeDirectory: home,
        executablePath: f.path.join(releaseRoot, 'threadnote'),
        environment: () => ({...system.environment(), THREADNOTE_INSTALL_ROOT: installRoot}),
      });
      yield* applyDevSkills(config, 'install', {agent: 'codex'}).pipe(
        Effect.provideService(SystemInfo, executing(activeRoot)),
      );
      // A newer runtime bundle: the installed target is only one generation behind.
      const sourceRoot = f.path.join(f.root, 'updated-skill-source');
      const sourceBundle = yield* loadDevSkillsBundleAt(
        Bun.fileURLToPath(new URL('../../../../', import.meta.url)),
        '5.3.0-beta.7',
        false,
      );
      for (const [key, encoded] of EffectRecord.toEntries(sourceBundle.files)) {
        const destination = f.path.join(sourceRoot, 'config', 'agent-skills', key);
        yield* f.fs.makeDirectory(f.path.dirname(destination), {recursive: true});
        const content = Buffer.from(encoded, 'base64');
        yield* f.fs.writeFile(
          destination,
          key === 'dev-spec/SKILL.md' ? Buffer.concat([content, Buffer.from('\nUpdated generation.\n')]) : content,
        );
      }
      const inventory = {
        schemaVersion: sourceBundle.manifest.schemaVersion,
        nativeRequirements: sourceBundle.manifest.nativeRequirements,
        workflowProtocol: sourceBundle.manifest.workflowProtocol,
        stateSchema: sourceBundle.manifest.stateSchema,
        minimumRuntime: sourceBundle.manifest.minimumRuntime,
        skills: sourceBundle.manifest.skills,
      };
      yield* f.fs.writeFileString(f.path.join(sourceRoot, 'config', 'dev-skills.json'), JSON.stringify(inventory));
      const updatedSource = {root: sourceRoot, runtimeVersion: sourceBundle.manifest.releaseVersion};
      const admit = (releaseRoot: string) =>
        readNativeTaskInstalledTarget(config, 'codex', repo).pipe(
          Effect.provideService(SystemInfo, executing(releaseRoot)),
          Effect.provideService(DevSkillsSource, updatedSource),
          Effect.result,
        );
      // A superseded process must not move the shared target to its own bundle.
      const superseded = yield* admit(supersededRoot);
      expect(superseded).toMatchObject({
        failure: {code: 'runtime-superseded', message: expect.stringContaining('threadnote workflow-automation')},
      });
      const skillRoot = (yield* statusDevSkills(config, {agent: 'codex'}).pipe(
        Effect.provideService(SystemInfo, executing(activeRoot)),
      )).targets[0]?.target.skillRoot;
      if (!skillRoot) throw new Error('Expected the installed skill root.');
      const edited = f.path.join(skillRoot, 'dev-cycle', 'SKILL.md');
      const original = yield* f.fs.readFileString(edited);
      // A user edit is never overwritten: the start still refuses.
      yield* f.fs.writeFileString(edited, original + '\nLocal note.\n');
      expect(yield* admit(activeRoot)).toMatchObject({failure: {code: 'needs-resources'}});
      // The CLI cannot refresh an edited target either, so the stale runtime is not named as the cause.
      expect(yield* admit(supersededRoot)).toMatchObject({failure: {code: 'needs-resources'}});
      expect(yield* f.fs.readFileString(edited)).toBe(original + '\nLocal note.\n');
      yield* f.fs.writeFileString(edited, original);
      const refreshed = yield* admit(activeRoot);
      expect(refreshed).toMatchObject({_tag: 'Success', success: {installationState: 'current'}});
    }).pipe(run),
  );
});
