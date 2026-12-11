import {Effect} from 'effect';
import {resolveWorkspaceRepoName} from '../utils.js';
import {normalizeOptionalMetadata} from './migrations.js';

/**
 * Project namespace for a new memory. An explicit project wins. A handoff otherwise takes the repository name of the
 * caller's cwd so recall in that repository can see it; without a caller cwd, or outside a repository, it stays
 * projectless. Other kinds never infer a project.
 */
export const resolveMemoryProject = Effect.fn('memory.resolveMemoryProject')(function* (options: {
  readonly callerCwd?: string;
  readonly kind?: string;
  readonly project?: string;
}) {
  const explicit = normalizeOptionalMetadata(options.project);
  if (explicit !== undefined || options.kind !== 'handoff' || !options.callerCwd) return explicit;
  return yield* resolveWorkspaceRepoName({cwd: options.callerCwd, includeProcessCwd: false});
});
