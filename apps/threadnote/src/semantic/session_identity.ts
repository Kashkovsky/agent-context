import type {Observation} from '@threadnote/semantic/contracts';

/** One provider session serves one repository, worktree, project, provider and view. */
export const sessionIdentity = (o: Observation) =>
  JSON.stringify([
    o.repository,
    o.worktree,
    o.project,
    o.provider.id,
    o.view.kind,
    o.view.id,
    o.view.owner,
    o.view.epoch,
  ]);
