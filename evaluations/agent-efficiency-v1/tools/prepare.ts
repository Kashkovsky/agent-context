#!/usr/bin/env bun
// Prepares one task: the agent checkout (protocol section 4.5), the qualification run of pool rules 4.2.2 and 4.2.3,
// and for the Threadnote arm a home with a ready code graph and semantic setup, with its index cost (section 6.3).
import {createHash} from 'node:crypto';
import {chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync} from 'node:fs';
import {basename, dirname, join} from 'node:path';
import {agentEnvironment, clearSlot, probeMcpServer, resolveThreadnoteEntry, slotPaths} from './lib/agent.ts';
import {
  cli,
  workspaceDir,
  cloneTree,
  fail,
  killProcessesMentioning,
  loadPool,
  loadStudy,
  machine,
  must,
  poolTask,
  readJson,
  repository,
  run,
  shell,
  taskSlug,
  toolIdentity,
  writeJson,
  type CommandResult,
} from './lib/common.ts';
import {categorize, classifyFile} from './lib/tasks.ts';
import {
  build,
  buildAndTest,
  changedFiles,
  ensureMirror,
  exportTree,
  passToPassCandidates,
  resolveIsolation,
  restoreFiles,
  snapshotRepository,
  stepRunner,
  taskPaths,
  testOnly,
  testUnits,
  treeFiles,
  type QualificationRecord,
} from './lib/workspace.ts';

const USAGE = `Usage: bun tools/prepare.ts --task ID [options]
  --task ID            Pool task, for example vscode#330360
  --workspace DIR      Work directory for clones and checkouts (default: see workspaceDir in lib/common.ts)
  --skip-setup         Do not run the repository setup commands in the checkout
  --skip-qualify       Do not run the qualification tests
  --skip-threadnote    Do not prepare the Threadnote home
  --seed-home TASK     Start the Threadnote home from the prepared home of TASK; the index reuses its unchanged files.
                       The index cost is then not a full build and is recorded as seeded.
  --isolation MODE     Network isolation of build and test steps: auto, sandbox-exec, unshare, none (default auto)
  --threadnote PATH    Threadnote executable (default: threadnote on PATH)
  --keep               Keep the qualification checkouts
  --dry-run            Print the plan and change nothing`;

const {values, studyDir} = cli(
  {
    task: {type: 'string'},
    workspace: {type: 'string'},
    'skip-setup': {type: 'boolean'},
    'skip-qualify': {type: 'boolean'},
    'skip-threadnote': {type: 'boolean'},
    'seed-home': {type: 'string'},
    isolation: {type: 'string'},
    threadnote: {type: 'string', default: 'threadnote'},
    keep: {type: 'boolean'},
    'dry-run': {type: 'boolean'},
  },
  USAGE,
);
const study = loadStudy(studyDir);
const task = poolTask(loadPool(studyDir), values.task ?? fail('--task is required'));
const repo = repository(study, task.repository);
const workspace = workspaceDir(values.workspace, studyDir);
const slug = taskSlug(task.id);
const paths = taskPaths(workspace, slug);
const isolation = resolveIsolation(values.isolation);
const threadnote = values.threadnote;
const qualificationPath = join(studyDir, 'tasks', 'qualification', `${slug}.json`);
const indexCostPath = join(studyDir, 'results', 'index-cost', `${slug}.json`);

if (values['dry-run']) {
  console.log(
    [
      `task ${task.id} (${task.category}), parent ${task.parentCommit}, merge ${task.pr.mergeCommit}`,
      `mirror: blob-less clone of ${repo.cloneUrl} in ${join(workspace, 'mirrors')}`,
      `checkout: tree of the parent commit as a one-commit repository in ${paths.base}`,
      `setup (network): ${values['skip-setup'] ? 'skipped' : repo.verifier.setup.join(' && ') || 'none'}`,
      `qualify (${isolation}): ${values['skip-qualify'] ? 'skipped' : `build and test at merge and at parent, write ${qualificationPath}`}`,
      `threadnote home: ${values['skip-threadnote'] ? 'skipped' : `models, mcp-install claude, graph index, semantic setup; write ${indexCostPath}`}`,
    ].join('\n'),
  );
  process.exit(0);
}

const identity = await toolIdentity(studyDir);
const mirror = await ensureMirror(workspace, repo, [task.parentCommit, task.pr.mergeCommit]);
const firstParent = await must(['git', '-C', mirror, 'rev-parse', `${task.pr.mergeCommit}^1`]);
if (firstParent !== task.parentCommit) fail(`pool parent ${task.parentCommit} is not the first parent ${firstParent}`);

// The reference patch from git is authoritative; the pool used the GitHub file list.
const changed = await changedFiles(mirror, task.parentCommit, task.pr.mergeCommit);
const testFiles = changed.filter(f => classifyFile(repo, f.path) === 'test').map(f => f.path);
const nonTestFiles = changed.filter(f => classifyFile(repo, f.path) !== 'test').map(f => f.path);
const sourceFiles = changed.filter(f => classifyFile(repo, f.path) === 'source').map(f => f.path);
const {category} = categorize(repo.sourceRoots, nonTestFiles);
if (category !== task.category) fail(`git reference patch gives category ${category}, pool has ${task.category}`);

async function setup(
  dir: string,
  label: string,
): Promise<{command: string; exitCode: number | null; durationMs: number}[]> {
  const records = [];
  if (values['skip-setup']) return [];
  for (const command of repo.verifier.setup) {
    console.error(`${label}: ${command}`);
    const result = await shell(command, {cwd: dir});
    records.push({command, exitCode: result.exitCode, durationMs: result.durationMs});
    if (result.exitCode !== 0)
      fail(`${label} setup failed: ${command}\n${result.stdout.slice(-3000)}\n${result.stderr.slice(-3000)}`);
  }
  return records;
}

// 1. The agent checkout: the parent tree as a one-commit repository, with dependencies installed.
rmSync(paths.root, {recursive: true, force: true});
await exportTree(mirror, task.parentCommit, paths.base);
const snapshotCommit = await snapshotRepository(paths.base);
const setupSteps = await setup(paths.base, 'checkout');
await restoreFiles(mirror, task.pr.mergeCommit, testFiles, paths.referenceTests);
const dirty = await must(['git', 'status', '--porcelain'], {cwd: paths.base});
if (dirty !== '') console.warn(`warning: setup left files that git does not ignore:\n${dirty.slice(0, 2000)}`);

// 2. Qualification: fail-to-pass and pass-to-pass tests and the verifier time, by a real test run.
let qualified = true;
if (!values['skip-qualify']) {
  const qualifyRoot = join(paths.root, 'qualify');
  mkdirSync(qualifyRoot, {recursive: true});
  const logPath = join(paths.root, 'qualify-output.txt');
  writeFileSync(logPath, '');
  const mergeTree = new Set(await treeFiles(mirror, task.pr.mergeCommit));
  const parentTree = await treeFiles(mirror, task.parentCommit);
  const failToPass = testUnits(
    repo,
    testFiles.filter(f => mergeTree.has(f)),
  );
  const candidates = passToPassCandidates(repo, sourceFiles, parentTree, failToPass);
  const limitMs = study.budgets.verifierMinutes * 60_000;
  let rejection: {rule: string; reason: string} | null = null;
  let verifierMs: number | null = null;
  const passToPass: string[] = [];

  const mergeDir = join(qualifyRoot, 'merge');
  await exportTree(mirror, task.pr.mergeCommit, mergeDir);
  await snapshotRepository(mergeDir);
  await setup(mergeDir, 'merge');
  const mergeRunner = stepRunner(mergeDir, repo, isolation, logPath);
  const parentDir = join(qualifyRoot, 'parent');
  await cloneTree(paths.base, parentDir);
  const parentRunner = stepRunner(parentDir, repo, isolation, logPath);

  if (failToPass.length === 0) {
    rejection = {rule: '4.2.2', reason: 'no runnable fail-to-pass test unit'};
  } else if (!(await buildAndTest(mergeRunner, repo, failToPass, 'merge fail-to-pass', Date.now() + limitMs))) {
    rejection = {rule: '4.4', reason: 'the verifier fails on the merge commit'};
  } else {
    // The verifier time at the merge commit: build, fail-to-pass, and the pass-to-pass units that are kept.
    verifierMs = mergeRunner.steps.reduce((sum, s) => sum + s.durationMs, 0);
    const passAtMerge = new Map<string, number>();
    for (const unit of candidates) {
      const before = mergeRunner.steps.length;
      if (await testOnly(mergeRunner, repo, [unit], `merge pass-to-pass ${unit}`, Date.now() + limitMs)) {
        passAtMerge.set(unit, mergeRunner.steps[before].durationMs);
      }
    }
    if (await build(parentRunner, repo, 'parent', Date.now() + limitMs)) {
      for (const [unit, durationMs] of passAtMerge) {
        if (await testOnly(parentRunner, repo, [unit], `parent pass-to-pass ${unit}`, Date.now() + limitMs)) {
          passToPass.push(unit);
          verifierMs += durationMs;
        }
      }
    }
    await restoreFiles(mirror, task.pr.mergeCommit, testFiles, parentDir);
    if (await buildAndTest(parentRunner, repo, failToPass, 'parent fail-to-pass', Date.now() + limitMs)) {
      rejection = {rule: '4.2.2', reason: 'the fail-to-pass tests pass on the parent commit'};
    } else if (verifierMs > limitMs) {
      rejection = {rule: '4.2.3', reason: `the verifier takes ${verifierMs} ms`};
    }
  }
  if (!values.keep) rmSync(qualifyRoot, {recursive: true, force: true});
  qualified = rejection === null;
  const record: QualificationRecord = {
    schema: 1,
    taskId: task.id,
    status: qualified ? 'qualified' : 'rejected',
    ...(rejection ?? {}),
    baseCommit: task.parentCommit,
    snapshotCommit,
    referenceTestFiles: [...testFiles].sort(),
    failToPass,
    passToPass,
    verifierMs,
    isolation,
    steps: [...mergeRunner.steps, ...parentRunner.steps],
    machine: machine(),
    toolCommit: identity.commit,
  };
  writeJson(qualificationPath, record);
  console.log(`${task.id}: ${record.status}${rejection ? ` (${rejection.rule}: ${rejection.reason})` : ''}`);
}

// 3. The Threadnote home template, prepared at the slot path where the runs happen.
let threadnoteRecord: Record<string, unknown> | null = null;
if (!values['skip-threadnote'] && qualified) {
  const slot = slotPaths(workspace);
  clearSlot(slot);
  await cloneTree(paths.base, slot.repo);
  const seedTask = values['seed-home'];
  if (seedTask !== undefined) {
    const seedHome = taskPaths(workspace, taskSlug(seedTask)).threadnoteHome;
    if (!existsSync(seedHome)) fail(`no prepared Threadnote home for ${seedTask}`);
    // Only the Threadnote data that the index needs; mcp-install writes the agent configuration and skills again.
    for (const part of ['indexes', 'models', 'semantic']) {
      const source = join(seedHome, '.threadnote', part);
      if (existsSync(source)) await cloneTree(source, join(slot.home, '.threadnote', part));
    }
    chmodSync(join(slot.home, '.threadnote'), 0o700);
  }
  mkdirSync(slot.home, {recursive: true});
  // Pin the build. The home gets its own copy of the versioned installation, as a user install has: the installation
  // root keeps per-home state (dev-skills enrollment), and a shared root would collect stale entries for slot homes.
  const hostEntry = resolveThreadnoteEntry(threadnote);
  const versionDir = dirname(hostEntry);
  const installedVersion = join(slot.home, '.local', 'share', 'threadnote', 'versions', basename(versionDir));
  await cloneTree(versionDir, installedVersion);
  const entry = join(installedVersion, basename(hostEntry));
  // The steps call the pinned executable directly. `install` activates the release in the home's own installation
  // root and writes its launchers, as a user install does; the MCP broker needs that active release.
  const pinned = entry;
  const entrySha256 = createHash('sha256').update(readFileSync(entry)).digest('hex');
  const env = agentEnvironment(study, repo, slot, workspace);
  const steps: {name: string; exitCode: number | null; wallMs: number; cpuMs: number | null}[] = [];
  const step = async (name: string, args: string[], cwd = slot.repo): Promise<CommandResult> => {
    console.error(`threadnote ${args.join(' ')}`);
    const result = await run([pinned, ...args], {cwd, env: {...env, THREADNOTE_CALLER_CWD: cwd}});
    steps.push({name, exitCode: result.exitCode, wallMs: result.durationMs, cpuMs: result.cpuMs});
    if (result.exitCode !== 0) {
      fail(`threadnote ${args.join(' ')} failed: ${(result.stderr || result.stdout).slice(-4000)}`);
    }
    return result;
  };
  const version = (await step('version', ['--version'])).stdout.trim();
  await step('install', ['install', '--no-start', '--no-model-setup']);
  const model = study.threadnote.embeddingModel;
  await step('model-install', ['models', 'install', model]);
  await step('model-select', ['models', 'select', model, 'embedding']);
  await step('mcp-install', ['mcp-install', 'claude', '--apply']);
  const mcpTools = await probeMcpServer(slot.home, {...env, THREADNOTE_CALLER_CWD: slot.repo});
  console.error(`threadnote MCP server: ${mcpTools.length} tools`);
  // The MCP command that the agent will start must exist in the home (it is not checked by mcp-install).
  const claudeConfig = readJson<{mcpServers?: {threadnote?: {command?: string}}}>(join(slot.home, '.claude.json'));
  const mcpCommand = claudeConfig.mcpServers?.threadnote?.command;
  if (mcpCommand === undefined || !existsSync(mcpCommand))
    fail(`mcp-install wrote a missing MCP command: ${mcpCommand}`);
  // `--wait-vectors` keeps the full cost (structure plus embedding) in the step, comparable with earlier records.
  const indexStarted = Date.now();
  const index = await step('graph-index', ['graph', 'index', '--json', '--wait-vectors', '--cwd', slot.repo]);
  // Time until queries work: the progress event of the structural-ready activation subphase.
  const structureReadyMs = (() => {
    for (const line of index.stderr.split('\n')) {
      try {
        const event = JSON.parse(line) as {type?: string; subphase?: string; at?: string};
        if (event.type === 'code-graph-progress' && event.subphase === 'structural-ready' && event.at) {
          return Date.parse(event.at) - indexStarted;
        }
      } catch {
        // Not a progress event.
      }
    }
    return null;
  })();
  await step('semantic-setup', ['semantic', 'setup', '--yes']);
  const readyStarted = performance.now();
  const deadline = Date.now() + study.threadnote.readyTimeoutMinutes * 60_000;
  let status: {stale?: boolean; readySnapshot?: {state?: string}; semantic?: {state?: string}} = {};
  for (;;) {
    const result = await run([pinned, 'graph', 'status', '--json', '--cwd', slot.repo], {
      cwd: slot.repo,
      env: {...env, THREADNOTE_CALLER_CWD: slot.repo},
    });
    status = JSON.parse(result.stdout || '{}') as typeof status;
    if (status.stale === false && status.readySnapshot?.state === 'ready' && status.semantic?.state === 'ready') break;
    if (Date.now() > deadline) fail(`the graph is not ready: ${result.stdout.slice(0, 2000)}`);
    await Bun.sleep(5_000);
  }
  const readyWaitMs = Math.round(performance.now() - readyStarted);
  const stray = await killProcessesMentioning(slot.home);
  const du = await run(['du', '-sk', join(slot.home, '.threadnote')]);
  const diskBytes = Number(du.stdout.split(/\s+/)[0]) * 1024;
  const indexStep = steps.find(s => s.name === 'graph-index')!;
  threadnoteRecord = {
    version,
    executableSha256: entrySha256,
    mcpTools,
    embeddingModel: model,
    semanticSetup: 'configured',
    graphIndexSummary: (() => {
      try {
        const parsed = JSON.parse(index.stdout) as {
          durationMs?: number;
          snapshot?: {fileCount?: number; symbolCount?: number};
        };
        return {
          durationMs: parsed.durationMs,
          files: parsed.snapshot?.fileCount,
          symbols: parsed.snapshot?.symbolCount,
        };
      } catch {
        return null;
      }
    })(),
    steps,
    readyWaitMs,
    strayProcessesEnded: stray,
  };
  writeJson(indexCostPath, {
    schema: 1,
    taskId: task.id,
    repository: repo.id,
    baseCommit: task.parentCommit,
    threadnoteVersion: version,
    seededFrom: seedTask ?? null,
    indexWallMs: indexStep.wallMs + readyWaitMs,
    structureReadyMs,
    indexCpuMs: indexStep.cpuMs,
    cpuNote:
      'CPU time of the graph index command, which waits for the embedding vectors (--wait-vectors). structureReadyMs ' +
      'is the time from the command start until the structure is ready for queries.',
    diskBytes,
    steps,
    machine: machine(),
    toolCommit: identity.commit,
  });
  rmSync(paths.threadnoteHome, {recursive: true, force: true});
  mkdirSync(dirname(paths.threadnoteHome), {recursive: true});
  renameSync(slot.home, paths.threadnoteHome);
  clearSlot(slot);
}

writeJson(paths.prepareRecord, {
  schema: 1,
  taskId: task.id,
  baseCommit: task.parentCommit,
  mergeCommit: task.pr.mergeCommit,
  snapshotCommit,
  setup: setupSteps,
  qualified,
  threadnote: threadnoteRecord,
  preparedAt: new Date().toISOString(),
  toolCommit: identity.commit,
  toolTreeDirty: identity.dirty,
});
if (!existsSync(paths.threadnoteHome) && !values['skip-threadnote'] && qualified)
  fail('no Threadnote home was written');
console.log(`prepared ${task.id} in ${paths.root}`);
