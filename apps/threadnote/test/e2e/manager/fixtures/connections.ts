import type {Page} from '@playwright/test';
import {expect} from '@playwright/test';
import {watch} from '@threadnote/testing/node-fs';
import {readFile, stat} from '@threadnote/testing/node-fs-promises';
import {join} from '@threadnote/testing/node-path';
import {isJsonObject} from '@threadnote/platform/json';
import {recallLexicalDemandKey} from '@threadnote/recall/background/lexical-demand';
import {lexicalIndexUnavailableWarning} from '@threadnote/recall/warning';
import {Array as EffectArray, String as EffectString} from 'effect';
import type {ManagerRuntime} from './runtime.js';

const readiness = {
  code: 'connections-unavailable',
  error: 'A ready recall snapshot is unavailable. Retry after background maintenance, or run threadnote repair.',
  retryAfterMilliseconds: 0,
};

export function expectPendingConnections(manager: ManagerRuntime): void {
  manager.expectedErrors.push({path: '/api/context/connections', status: 503, ...readiness});
}

/** Retry through the UI only after the exact background scope records durable completion. */
export async function withReadyConnections(
  page: Page,
  manager: ManagerRuntime,
  action: () => Promise<void>,
): Promise<void> {
  const connections = () => page.waitForResponse(value => new URL(value.url()).pathname === '/api/context/connections');
  const response = connections();
  await action();
  let current = await response;
  for (let attempt = 1; current.status() !== 200; attempt++) {
    expect(current.status()).toBe(503);
    expect(await current.json()).toEqual(readiness);
    const reader = page.getByRole('complementary', {name: 'Canonical context reader'});
    await expect(reader.getByRole('status')).toContainText('prepared in the background');
    const retry = reader.getByRole('button', {name: 'Retry connections', exact: true});
    await expect(retry).toBeVisible();
    const lexical = await waitForLexicalCompletion(manager, true, attempt);
    const retried = connections();
    await retry.click();
    current = await retried;
    if (lexical === 'complete') expect(current.status()).toBe(200);
  }
}

/** Wait for the exact active lexical receipt before retrying an unavailable Recall read. */
export async function withReadyRecall(page: Page, manager: ManagerRuntime, action: () => Promise<void>): Promise<void> {
  const recall = async () => {
    const response = page.waitForResponse(value => new URL(value.url()).pathname === '/api/context/recall');
    await action();
    const result = await response;
    expect(result.status()).toBe(200);
    const body: unknown = await result.json();
    if (!isJsonObject(body) || !EffectArray.isArray(body.results) || !EffectArray.isArray(body.warnings))
      throw new Error('Recall did not return results and warnings.');
    return {results: body.results, warnings: body.warnings};
  };
  let current = await recall();
  for (let attempt = 1; ; attempt++) {
    if (
      current.results.length !== 0 ||
      !EffectArray.some(current.warnings, value => isJsonObject(value) && value.code === 'lexical_index_unavailable')
    )
      return;
    expect(current.warnings).toEqual([lexicalIndexUnavailableWarning()]);
    const lexical = await waitForLexicalCompletion(manager, false, attempt);
    current = await recall();
    if (lexical === 'complete') {
      expect(current.results.length).toBeGreaterThan(0);
      return;
    }
  }
}

/**
 * An unavailable read enqueues lexical demand only within its bounded read deadline, so a 503 may leave no
 * durable demand for the current generation. Report that as `not-queued`; the caller retries the read, which
 * records the demand again. Recorded demand must still complete.
 */
async function waitForLexicalCompletion(
  manager: ManagerRuntime,
  includeInactive: boolean,
  attempt: number,
): Promise<'complete' | 'not-queued'> {
  const account = 'manager-e2e';
  const user = 'playwright';
  const generation = EffectString.trim(
    await readFile(join(manager.home, 'locks', 'resources', account, 'canonical-generation-v1'), 'utf8'),
  );
  const directory = join(manager.home, 'recall', 'lexical-demand-v1');
  const key = recallLexicalDemandKey({account, user, includeInactive, manifestPath: manager.manifest});
  const filename = key + '.json';
  const current = (state: Record<string, unknown>) =>
    typeof state.completedAt === 'number' && state.failures === 0 && state.sourceGeneration === generation;
  const notQueued = (): 'not-queued' => {
    if (attempt >= 5) throw new Error('Unavailable reads did not record lexical demand after 5 attempts.');
    return 'not-queued';
  };
  // The first recorded demand creates the directory; watch needs it to exist.
  const absent = await stat(directory).then(
    () => false,
    (cause: unknown) => {
      if (cause instanceof Error && 'code' in cause && cause.code === 'ENOENT') return true;
      throw cause;
    },
  );
  if (absent) return notQueued();
  return new Promise((resolve, reject) => {
    let closed = false;
    let inspecting = false;
    let dirty = false;
    const close = () => {
      closed = true;
      clearTimeout(timeout);
      observer.close();
    };
    const inspect = async () => {
      dirty = true;
      if (inspecting || closed) return;
      inspecting = true;
      try {
        while (dirty && !closed) {
          dirty = false;
          const text = await readFile(join(directory, filename), 'utf8').catch((cause: unknown) => {
            if (cause instanceof Error && 'code' in cause && cause.code === 'ENOENT') return undefined;
            throw cause;
          });
          const state: unknown = text === undefined ? undefined : JSON.parse(text);
          if (state === undefined || (isJsonObject(state) && state.revision === undefined && !current(state))) {
            const result = notQueued();
            close();
            resolve(result);
            return;
          }
          if (
            !isJsonObject(state) ||
            state.account !== account ||
            state.user !== user ||
            state.includeInactive !== includeInactive ||
            state.manifestPath !== manager.manifest ||
            state.work !== undefined
          )
            throw new Error('Lexical demand does not match the exact fixture scope.');
          if (state.failures === 8) throw new Error('Lexical maintenance exhausted its failure budget.');
          if (state.revision === undefined) {
            close();
            resolve('complete');
            return;
          }
        }
      } catch (cause) {
        close();
        reject(cause);
      } finally {
        inspecting = false;
      }
    };
    const observer = watch(directory, (_event, changed) => {
      if (changed === null || changed === filename) void inspect();
    });
    observer.on('error', cause => {
      close();
      reject(cause);
    });
    const timeout = setTimeout(() => {
      close();
      reject(new Error('Lexical background completion exceeded 15 seconds.'));
    }, 15_000);
    void inspect();
  });
}
