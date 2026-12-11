/**
 * Variables that point git at a repository other than the one its working directory names. A test that runs git while
 * one of them is inherited, for example from a git hook or a bisect script, acts on that outer repository instead of
 * its fixture: a `git init` without a path then sets `core.bare = true` in the outer repository. Keep the list in step
 * with `withoutGitEnvironment` in packages/platform/src/command.ts (testing cannot depend on platform).
 */
const GIT_REPOSITORY_ENVIRONMENT_KEYS = [
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_INDEX_FILE',
  'GIT_PREFIX',
  'GIT_COMMON_DIR',
  'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_QUARANTINE_PATH',
] as const;

/** Removes the git repository variables from `environment` in place, so later child processes inherit none. */
export function removeGitRepositoryEnvironment(environment: NodeJS.ProcessEnv = process.env): void {
  for (const key of GIT_REPOSITORY_ENVIRONMENT_KEYS) delete environment[key];
}

/** A copy of `environment` without the git repository variables. */
export function withoutGitRepositoryEnvironment(environment: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const copy = {...environment};
  removeGitRepositoryEnvironment(copy);
  return copy;
}
