import type {CodeGraphBuildStatus} from '../build_status.js';
import type {CodeGraphProgress} from '../types.js';

/** Counter progress for a build that another process owns, so readers can name its phase and file counts. */
export function persistedRefreshProgress(status: CodeGraphBuildStatus): {readonly progress?: CodeGraphProgress} {
  const progress = progressFromCounters(status);
  return progress === undefined ? {} : {progress};
}

function progressFromCounters(status: CodeGraphBuildStatus): CodeGraphProgress | undefined {
  const {completed = 0, total} = status.counters;
  if (total === undefined) return undefined;
  switch (status.phase) {
    case 'scanning': {
      const {accepted = 0, excluded = 0, skipped = 0} = status.counters;
      return {accepted, completed, excluded, phase: 'scanning', skipped, total, unit: 'files'};
    }
    case 'materializing':
      return {completed, phase: 'materializing', reused: status.counters.reused ?? 0, total, unit: 'files'};
    case 'embedding': {
      const {embedded = 0, reused = 0} = status.counters;
      return {completed, embedded, phase: 'embedding', reused, total, unit: 'symbols'};
    }
    default:
      return undefined;
  }
}
