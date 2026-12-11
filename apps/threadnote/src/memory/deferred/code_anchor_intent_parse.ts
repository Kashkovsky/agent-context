import {Array as EffectArray, Predicate} from 'effect';
import {normalizeMemoryCodeRefs} from '@threadnote/context/citation/capture';
import {
  DEFERRED_CODE_ANCHOR_INTENT_VERSION,
  type DeferredCodeAnchorIntentV1,
  hasDeferredCodeAnchorIntentKeys,
  isDeferredCodeAnchorFullProjectScope,
  isMemoryCodeCitationRecovery,
  parseMemoryCodeCitationProjectScopeReceipt,
} from './code_anchor_scope.js';

function isCanonicalIsoDate(value: string): boolean {
  const parsed = new Date(value);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString() === value;
}

export function parseDeferredCodeAnchorIntent(content: string): DeferredCodeAnchorIntentV1 | undefined {
  try {
    const value: unknown = JSON.parse(content);
    if (!Predicate.isObject(value)) return undefined;
    const baseKeys = [
      'authorization',
      'callerCwd',
      'codeRefs',
      'createdAt',
      'expectedMemoryHash',
      'intentId',
      'memoryId',
      'memoryUri',
      'recovery',
      'repositoryId',
      'type',
      'version',
      'visibility',
      'worktreeId',
    ] as const;
    if (
      !hasDeferredCodeAnchorIntentKeys(value, baseKeys) ||
      value.type !== 'threadnote-deferred-code-anchor-intent' ||
      value.version !== DEFERRED_CODE_ANCHOR_INTENT_VERSION ||
      value.authorization !== 'explicit-code-refs' ||
      value.visibility !== 'private-local' ||
      typeof value.intentId !== 'string' ||
      !/^tnca_[a-f0-9]{32}$/u.test(value.intentId) ||
      typeof value.memoryId !== 'string' ||
      value.memoryId.length === 0 ||
      typeof value.memoryUri !== 'string' ||
      typeof value.expectedMemoryHash !== 'string' ||
      !/^[a-f0-9]{64}$/u.test(value.expectedMemoryHash) ||
      typeof value.repositoryId !== 'string' ||
      !/^[a-f0-9]{64}$/u.test(value.repositoryId) ||
      typeof value.worktreeId !== 'string' ||
      !/^[a-f0-9]{64}$/u.test(value.worktreeId) ||
      typeof value.callerCwd !== 'string' ||
      typeof value.createdAt !== 'string' ||
      !isCanonicalIsoDate(value.createdAt) ||
      !EffectArray.isArray(value.codeRefs) ||
      !EffectArray.every(value.codeRefs, ref => typeof ref === 'string') ||
      !isMemoryCodeCitationRecovery(value.recovery)
    ) {
      return undefined;
    }
    const codeRefs = normalizeMemoryCodeRefs(value.codeRefs);
    if (codeRefs.length !== value.codeRefs.length) return undefined;
    const project = value.project;
    if (project !== undefined && (typeof project !== 'string' || project.length === 0)) return undefined;
    const projectScope = parseMemoryCodeCitationProjectScopeReceipt(value.projectScope);
    if (
      (value.projectScope !== undefined && projectScope === undefined) ||
      (projectScope !== undefined &&
        !isDeferredCodeAnchorFullProjectScope(projectScope) &&
        project !== projectScope.project)
    )
      return undefined;
    return {
      authorization: 'explicit-code-refs',
      callerCwd: value.callerCwd,
      codeRefs,
      createdAt: value.createdAt,
      expectedMemoryHash: value.expectedMemoryHash,
      intentId: value.intentId,
      memoryId: value.memoryId,
      memoryUri: value.memoryUri,
      ...(project === undefined ? {} : {project}),
      ...(projectScope === undefined ? {} : {projectScope}),
      recovery: value.recovery,
      repositoryId: value.repositoryId,
      type: 'threadnote-deferred-code-anchor-intent',
      version: DEFERRED_CODE_ANCHOR_INTENT_VERSION,
      visibility: 'private-local',
      worktreeId: value.worktreeId,
    };
  } catch {
    return undefined;
  }
}
