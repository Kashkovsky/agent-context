import {Effect, Option} from 'effect';
import {callerRepositoryIsUnconfigured, resolveCodeGraphScopeRoute} from '@threadnote/graph/scope/routing';
import type {RuntimeConfig} from '@threadnote/workspace/config';
import type {ContextBriefScopeV1} from '../types.js';

/**
 * A memory project name is not always a graph project. When graph routing refuses the name and no configured
 * project belongs to the caller's repository, the name is only a label, so validation routes by callerCwd, as
 * citation capture does, instead of reporting every citation as repository-unavailable.
 */
export const citationGraphScope = Effect.fn('contextHealth.citationGraphScope')(function* (
  config: RuntimeConfig,
  scope: ContextBriefScopeV1,
) {
  if (scope.kind !== 'repository' || scope.project === undefined) return scope;
  const route = yield* resolveCodeGraphScopeRoute(config.manifestPath, scope.callerCwd, scope.project).pipe(
    Effect.option,
  );
  // Keep every selector that routes; only a name that graph routing refuses can be a memory label.
  if (Option.isSome(route)) return scope;
  const label =
    config.manifestSource === 'bundled-example' ||
    (yield* callerRepositoryIsUnconfigured(config.manifestPath, scope.callerCwd));
  if (!label) return scope;
  const {project: _label, ...rest} = scope;
  return rest;
});
