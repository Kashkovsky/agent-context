import {describe, expect, it} from 'vitest';
import {NativeTypeScriptUnavailable} from '../../src/typescript_runtime.js';
import {
  ParserWorkerOwnershipUnknown,
  isTransientParserWorkerStartFailure,
  parserWorkerStartFailure,
} from '../../src/parser_worker_start_failure.js';

// The platform fault is matched by its tag, as it crosses the package boundary.
describe('parser worker start failure', () => {
  it.each([
    {
      cause: ParserWorkerOwnershipUnknown.make({owner: 'close-timeout'}),
      code: 'ownership-unknown:close-timeout',
      transient: false,
    },
    {cause: {_tag: 'RuntimeWriterFault', reason: 'io'}, code: 'launch-io', transient: true},
    {
      cause: {_tag: 'RuntimeWriterFault', reason: 'image-mismatch', check: 'cdhash'},
      code: 'launch-image-mismatch',
      transient: false,
    },
    {cause: NativeTypeScriptUnavailable.of('request'), code: 'native-request', transient: true},
    {cause: new Error('/private/path native detail'), code: 'launch-error', transient: true},
  ])('classifies $code without native text', ({cause, code, transient}) => {
    expect(parserWorkerStartFailure(cause)).toBe(code);
    expect(isTransientParserWorkerStartFailure(code)).toBe(transient);
  });
});
