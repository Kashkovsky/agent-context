import {expect, it} from 'vitest';
import {isCodeGraphEmbeddingRequestOverrun} from '../../src/vector/worker.js';

it('treats only worker transport timeouts, exits and crashes as request overruns', () => {
  const transport = (reason: string) => ({
    _tag: 'EmbeddingFailed',
    cause: {_tag: 'LocalModelWorkerTransportError', reason},
  });
  for (const reason of ['timeout', 'exit', 'crash'])
    expect(isCodeGraphEmbeddingRequestOverrun(transport(reason))).toBe(true);
  for (const reason of ['protocol', 'spawn', 'write', 'cleanup-unconfirmed'])
    expect(isCodeGraphEmbeddingRequestOverrun(transport(reason))).toBe(false);
  expect(isCodeGraphEmbeddingRequestOverrun({_tag: 'EmbeddingFailed', cause: new Error('model')})).toBe(false);
  expect(isCodeGraphEmbeddingRequestOverrun(undefined)).toBe(false);
});
