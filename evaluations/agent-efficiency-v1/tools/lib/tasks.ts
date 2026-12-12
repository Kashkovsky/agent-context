import {matchesAny, sha256Hex, type Arm, type Category, type RepositoryConfig} from './common.ts';

export type FileClass = 'test' | 'excluded' | 'source';

/** Test files win over exclusions, so a test fixture never counts as source. */
export function classifyFile(repo: Pick<RepositoryConfig, 'testFiles' | 'excludedFiles'>, path: string): FileClass {
  if (matchesAny(repo.testFiles, path)) return 'test';
  if (matchesAny(repo.excludedFiles, path)) return 'excluded';
  return 'source';
}

/**
 * The top-level source directory of a path: the longest matching source root followed by the next path segment
 * (`src/vs/` + `workbench`), or the first segment when no root matches.
 */
export function topLevelDirectory(sourceRoots: readonly string[], path: string): string {
  const root = [...sourceRoots].sort((a, b) => b.length - a.length).find(r => path.startsWith(r));
  const rest = root === undefined ? path : path.slice(root.length);
  const segment = rest.split('/')[0];
  // A file directly under a root (or at the repository root) is its own directory key.
  return `${root ?? ''}${rest.includes('/') ? segment : '.'}`;
}

/** Protocol section 4.3: cross-file when the non-test change touches 3+ files or 2+ top-level source directories. */
export function categorize(
  sourceRoots: readonly string[],
  nonTestFiles: readonly string[],
): {category: Category; topLevelDirectories: string[]} {
  const directories = [...new Set(nonTestFiles.map(f => topLevelDirectory(sourceRoots, f)))].sort();
  const category: Category = nonTestFiles.length >= 3 || directories.length >= 2 ? 'cross-file' : 'local';
  return {category, topLevelDirectories: directories};
}

/** Protocol section 4.5: issue text as plain text, with links, images and HTML comments removed. */
export function sanitizeIssueText(text: string): string {
  return text
    .replace(/\r\n/g, '\n')
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
    .replace(/<img\b[^>]*>/gi, '')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/<\/?[a-z][^>]*>/gi, '')
    .replace(/https?:\/\/\S+/g, '')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** Protocol rule 4.2.6: the issue must not carry a patch or name exact lines of the changed files. */
export function issueLeaksPatch(issueText: string, changedNonTestFiles: readonly string[]): string | null {
  if (/^diff --git /m.test(issueText) || /^@@ -\d+(,\d+)? \+\d+(,\d+)? @@/m.test(issueText))
    return 'issue contains a patch';
  if (/^(---|\+\+\+) [ab]\//m.test(issueText)) return 'issue contains a patch';
  for (const file of changedNonTestFiles) {
    const escaped = file.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    if (new RegExp(`${escaped}(:\\d+|#L\\d+)`).test(issueText)) return `issue names lines of ${file}`;
  }
  return null;
}

/** The rank key of a task in the sampled order: SHA-256 of the seed and the task ID. */
export function rankKey(seed: string, taskId: string): string {
  return sha256Hex(`${seed}\n${taskId}`);
}

/** Protocol section 4.4: a deterministic order of tasks that depends only on the seed and the task IDs. */
export function sampledOrder(seed: string, taskIds: readonly string[]): string[] {
  return [...taskIds]
    .map(id => ({id, key: rankKey(seed, id)}))
    .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : a.id < b.id ? -1 : 1))
    .map(entry => entry.id);
}

/** Per-repository quotas: the totals split by the same ratio for each repository. */
export function quotas(sampling: {crossFileTasks: number; localTasks: number; tasksPerRepository: number}): {
  'cross-file': number;
  local: number;
} {
  const total = sampling.crossFileTasks + sampling.localTasks;
  const cross = Math.round((sampling.tasksPerRepository * sampling.crossFileTasks) / total);
  return {'cross-file': cross, local: sampling.tasksPerRepository - cross};
}

export interface ScheduleEntry {
  readonly index: number;
  readonly taskId: string;
  readonly repetition: number;
  readonly arm: Arm;
}

/**
 * Protocol section 5: a random permutation of (task, repetition) blocks from the seed. The two arms of a block run
 * next to each other, in an order that also comes from the seed.
 */
export function runSchedule(seed: string, taskIds: readonly string[], repetitions: number): ScheduleEntry[] {
  const blocks = taskIds.flatMap(taskId => Array.from({length: repetitions}, (_, i) => ({taskId, repetition: i + 1})));
  const ordered = blocks
    .map(block => ({...block, key: sha256Hex(`${seed}\nblock\n${block.taskId}\n${block.repetition}`)}))
    .sort((a, b) => (a.key < b.key ? -1 : 1));
  const entries: ScheduleEntry[] = [];
  for (const block of ordered) {
    const bareFirst = Number.parseInt(sha256Hex(`${seed}\narms\n${block.taskId}\n${block.repetition}`)[0], 16) < 8;
    const arms: Arm[] = bareFirst ? ['bare', 'threadnote'] : ['threadnote', 'bare'];
    for (const arm of arms) {
      entries.push({index: entries.length + 1, taskId: block.taskId, repetition: block.repetition, arm});
    }
  }
  return entries;
}

/** The seed of protocol section 4.4: SHA-256 of the frozen protocol commit ID. */
export function seedFromCommit(commitId: string): string {
  return sha256Hex(commitId.trim().toLowerCase());
}
