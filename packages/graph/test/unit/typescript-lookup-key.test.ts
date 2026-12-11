import {describe, expect, it} from 'vitest';
import {typescriptMemberKey} from '../../src/extractor_syntax.js';
import {parseTypeScriptPathLookupKey} from '../../src/typescript_lookup_key.js';

const path = 'packages/a:b ü/fixture.ts';
const encoded = encodeURIComponent(path);

describe('TypeScript path lookup keys', () => {
  it('parses every own-path form, scoped and unscoped, with its discriminator', () => {
    for (const form of ['name', 'qualified', 'namespace-relative', 'member:instance', 'member:static'] as const) {
      expect(parseTypeScriptPathLookupKey(`typescript:path:${encoded}:${form}:value`)).toEqual({
        scope: undefined,
        path,
        form,
        name: 'value',
        suffix: '',
      });
      expect(parseTypeScriptPathLookupKey(`typescript:project-a:path:${encoded}:${form}:a.b:arity:2`)).toEqual({
        scope: 'project-a',
        path,
        form,
        name: 'a.b',
        suffix: ':arity:2',
      });
    }
    expect(parseTypeScriptPathLookupKey(typescriptMemberKey(path, 'static', 'run', 'implementation'))).toMatchObject({
      form: 'member:static',
      name: 'run',
      suffix: ':implementation',
    });
  });

  it('rejects other key forms and undecodable paths', () => {
    for (const key of [
      `typescript:module:${encoded}`,
      `typescript:path:${encoded}:member:value`,
      `typescript:path:${encoded}:name:value:arity:x`,
      'typescript:path:%E0%A4%A:name:value',
      `python:path:${encoded}:name:value`,
    ]) {
      expect(parseTypeScriptPathLookupKey(key)).toBeUndefined();
    }
  });
});
