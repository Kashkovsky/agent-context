import {defineConfig} from 'vitest/config';
import {fileURLToPath} from 'node:url';
import {removeGitRepositoryEnvironment} from '@threadnote/testing/git-environment';

// Keep test git commands out of a repository that an inherited GIT_DIR names; see git-environment.ts.
removeGitRepositoryEnvironment();

export default defineConfig({
  assetsInclude: ['**/*.gguf'],
  root: fileURLToPath(new URL('.', import.meta.url)),
  test: {
    environment: 'node',
    include: ['test/**/*.test.ts'],
    maxWorkers: 2,
    testTimeout: 15_000,
  },
});
