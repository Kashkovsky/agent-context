import {provideTestLayer} from '../helpers/effect-layer.js';
import {mkdirSync, mkdtempSync, rmSync} from '@threadnote/testing/node-fs';
import {tmpdir} from '@threadnote/testing/node-os';
import {join} from '@threadnote/testing/node-path';
import {it as effectIt} from '@effect/vitest';
import {Effect} from 'effect';
import {TestClock} from 'effect/testing';
import {expect} from 'vitest';
import {ApplicationLayer} from '@threadnote/threadnote/effect/runtime';
import {resolveMemoryProject} from '../../src/memory/project_default.js';
import {runCommand} from '@threadnote/threadnote/utils';

effectIt.effect(
  'defaults the project only for a handoff whose caller cwd is inside a repository',
  () => {
    let root: string | undefined;
    return Effect.gen(function* () {
      root = mkdtempSync(join(tmpdir(), 'threadnote-project-default-'));
      const repository = join(root, 'default-project-repo');
      const outside = join(root, 'outside');
      mkdirSync(repository, {recursive: true});
      mkdirSync(outside, {recursive: true});
      yield* runCommand('git', ['init'], {cwd: repository});

      const handoff = {callerCwd: repository, kind: 'handoff'};
      expect(yield* resolveMemoryProject(handoff)).toBe('default-project-repo');
      expect(yield* resolveMemoryProject({...handoff, project: ' explicit '})).toBe('explicit');
      expect(yield* resolveMemoryProject({kind: 'handoff'})).toBeUndefined();
      expect(yield* resolveMemoryProject({callerCwd: 'relative/path', kind: 'handoff'})).toBeUndefined();
      expect(yield* resolveMemoryProject({callerCwd: outside, kind: 'handoff'})).toBeUndefined();
      expect(yield* resolveMemoryProject({callerCwd: repository, kind: 'durable'})).toBeUndefined();
    }).pipe(
      Effect.ensuring(Effect.sync(() => (root ? rmSync(root, {force: true, recursive: true}) : undefined))),
      provideTestLayer(ApplicationLayer),
      TestClock.withLive,
    );
  },
  30_000,
);
