#!/usr/bin/env bun
/**
 * Runs `threadnote context brief` against the prepared Threadnote home of a task, in the run slot, with no agent. It
 * records the brief for each task text, so a build can be compared with another one at no model cost. The slot is
 * cleared afterwards, so the prepared home does not change.
 */
import {mkdirSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {parseArgs} from 'node:util';
import {agentEnvironment, clearSlot, fillSlot, slotPaths} from './lib/agent.ts';
import {fail, readJson, run, taskSlug, workspaceDir} from './lib/common.ts';
import {taskPaths} from './lib/workspace.ts';

const {values} = parseArgs({
  options: {
    'study-dir': {type: 'string'},
    task: {type: 'string'},
    text: {type: 'string', multiple: true},
    label: {type: 'string'},
  },
});
const studyDir = values['study-dir'] ?? fail('--study-dir is required');
const taskId = values.task ?? fail('--task is required');
const texts = values.text ?? fail('--text is required (one or more)');
const label = values.label ?? fail('--label is required (for example the build)');
const study = readJson(join(studyDir, 'study.json')) as never as Parameters<typeof agentEnvironment>[0];
const repo = study.repositories.find(r => taskId.startsWith(`${r.id}#`)) ?? fail(`no repository for ${taskId}`);
const workspace = workspaceDir(undefined, studyDir);
const paths = taskPaths(workspace, taskSlug(taskId));
const slot = slotPaths(workspace);

await fillSlot(slot, 'threadnote', {base: paths.base, threadnoteHome: paths.threadnoteHome});
const env = {...agentEnvironment(study, repo, slot, workspace), THREADNOTE_CALLER_CWD: slot.repo};
const threadnote = join(slot.home, '.local', 'bin', 'threadnote');
const briefs = [];
try {
  const version = (await run([threadnote, '--version'], {cwd: slot.repo, env, timeoutMs: 60_000})).stdout.trim();
  for (const text of texts) {
    const result = await run([threadnote, 'context', 'brief', '--cwd', slot.repo, '--task', text], {
      cwd: slot.repo,
      env,
      timeoutMs: 120_000,
    });
    briefs.push({
      text,
      exitCode: result.exitCode,
      durationMs: result.durationMs,
      brief: result.stdout.replaceAll(slot.root, '<slot>'),
    });
    console.log(`--- ${text}\n${result.stdout.replaceAll(slot.root, '<slot>')}${result.stderr.slice(-500)}`);
  }
  const out = join(studyDir, 'results', 'brief-probe');
  mkdirSync(out, {recursive: true});
  writeFileSync(
    join(out, `${taskSlug(taskId)}-${label}.json`),
    `${JSON.stringify({schema: 1, taskId, label, version, briefs}, null, 2)}\n`,
  );
} finally {
  clearSlot(slot);
}
