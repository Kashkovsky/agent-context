import {Array as EffectArray} from 'effect';
// @vitest-environment happy-dom
import React, {act} from 'react';
import {createRoot} from 'react-dom/client';
import {expect, it, vi} from 'vitest';
import {ManagerOperationsFooter} from '../../src/operations_footer.js';
import {ManagerProcessesProvider} from '../../src/process/live.js';
import {ProcessesPanel} from '../../src/processes_view.js';
import {ManagerDialogProvider} from '../../src/dialog.js';
import {type ManageableManagerProcess, recallEmbeddingProgressLabel} from '../../src/process/contracts.js';

const process = (operation: string, processId = 1): ManageableManagerProcess => ({
  ageMilliseconds: 1_000,
  currentOperation: operation,
  parentProcessId: 0,
  processId,
  role: 'mcp',
  startedAt: '2026-10-09T12:00:00Z',
  terminable: false,
});

it('polls operations across page changes, shares the inventory, handles failures and stops on unmount', async () => {
  Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', {configurable: true, value: true});
  vi.useFakeTimers();
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  let processes = [process('mcp-server')];
  let failed = false;
  const fetch = vi.fn(async () => {
    if (failed) throw new Error('synthetic offline');
    return new Response(JSON.stringify({processes, schemaVersion: 1, truncated: false}));
  });
  vi.stubGlobal('fetch', fetch);
  const open = vi.fn();
  const render = (page: boolean) => (
    <ManagerDialogProvider>
      <ManagerProcessesProvider>
        {page ? <ProcessesPanel /> : <p>Another page</p>}
        <ManagerOperationsFooter onOpen={open} />
      </ManagerProcessesProvider>
    </ManagerDialogProvider>
  );
  const tick = () => act(async () => vi.advanceTimersByTimeAsync(2_000));
  try {
    await act(async () => root.render(render(false)));
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(container.querySelector('.footer-operations')?.getAttribute('aria-hidden')).toBe('true');
    processes = [process('mcp-server'), process('graph', 2), process('context', 3)];
    await tick();
    expect(container.querySelector('.footer-operations.is-visible')).not.toBeNull();
    expect(container.querySelector('.footer-operations [role="status"]')?.textContent).toBe('2 active operations');
    expect(EffectArray.map([...container.querySelectorAll('.footer-operations li')], item => item.textContent)).toEqual(
      ['graph', 'context'],
    );
    await act(async () => container.querySelector<HTMLButtonElement>('.footer-operations-summary')!.click());
    expect(open).toHaveBeenCalledOnce();
    await act(async () => root.render(render(true)));
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(container.querySelector('.process-workspace')?.textContent).toContain('Context');
    await tick();
    expect(fetch).toHaveBeenCalledTimes(3);
    await act(async () => root.render(render(false)));
    failed = true;
    await tick();
    expect(container.querySelector('.footer-operations')?.textContent).toContain('Operation status unavailable');
    failed = false;
    processes = [];
    await tick();
    expect(container.querySelector('.footer-operations')?.getAttribute('aria-hidden')).toBe('true');
    expect(container.querySelector('.footer-operations')?.hasAttribute('inert')).toBe(true);
    processes = [process('graph', 4)];
    await tick();
    expect(container.querySelector('.footer-operations [role="status"]')?.textContent).toBe('1 active operation');
    processes = [
      {
        ...process('recall-embedding', 5),
        role: 'cli',
        embeddingProgress: {
          state: 'queued',
          reason: 'fair-turn',
          phase: 'hydrate',
          completed: 12,
          total: 30,
          reusedDocuments: 8,
        },
      },
    ];
    await act(async () => root.render(render(true)));
    await tick();
    expect(container.querySelector('.process-workspace')?.textContent).toContain(
      'Sharing capacity with graph indexing · Preparing documents · 12 / 30',
    );
    expect(container.querySelector('.process-lane-metadata')?.textContent).toContain('Age 1s');
    processes = [
      {...process('recall-embedding', 5), role: 'cli', embeddingProgress: {state: 'deferred-cpu', reason: 'cpu-busy'}},
    ];
    await tick();
    expect(container.querySelector('.process-workspace')?.textContent).toContain('Waiting for spare CPU');
    expect(container.querySelector('.footer-operations li')?.textContent).toBe(
      'recall embedding · Waiting for spare CPU',
    );
    expect(container.querySelector('.process-workspace')?.textContent).not.toContain('Reading document metadata');
    expect(container.querySelector('.process-workspace')?.textContent).not.toContain('12 / 30');
    await act(async () => root.unmount());
    const requests = fetch.mock.calls.length;
    await tick();
    expect(fetch).toHaveBeenCalledTimes(requests);
  } finally {
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  }
});

it.each([
  ['deferred-cpu', 'Waiting for spare CPU'],
  ['deferred-foreground', 'Waiting for foreground work'],
  ['blocked', 'Needs attention'],
  ['corrupt', 'Needs attention'],
  ['queued', 'Progress unavailable'],
  ['preparing', 'Progress unavailable'],
  ['running', 'Progress unavailable'],
] as const)('does not infer a preparation phase from %s', (state, label) => {
  expect(recallEmbeddingProgressLabel({state, completed: 12, total: 30})).toBe(label);
});

it.each([
  ['metadata', 'Reading document metadata'],
  ['resolve', 'Resolving documents'],
  ['hydrate', 'Preparing documents'],
  ['embed', 'Embedding chunks'],
  ['retire', 'Cleaning obsolete versions'],
  ['ready', 'Verifying completion'],
] as const)('retains the explicit %s preparation phase and count', (phase, label) => {
  expect(recallEmbeddingProgressLabel({state: 'queued', phase, completed: 12, total: 30})).toBe(`${label} · 12 / 30`);
});
