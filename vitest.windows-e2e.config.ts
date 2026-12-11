import {defineConfig} from 'vitest/config';
import {removeGitRepositoryEnvironment} from '@threadnote/testing/git-environment';

// Test fixtures run git in temporary repositories. An inherited GIT_DIR or GIT_WORK_TREE (from a git hook or a bisect
// script) would point those commands at the outer checkout, so remove them before any test worker starts.
removeGitRepositoryEnvironment();

export default defineConfig({
  test: {
    environment: 'node',
    fileParallelism: false,
    hookTimeout: 600_000,
    include: ['apps/threadnote/test/e2e/**/*.windows.e2e.ts'],
    testTimeout: 600_000,
  },
});
