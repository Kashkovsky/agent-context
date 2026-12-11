import {Array as EffectArray} from 'effect';
import {describe, expect, it} from 'vitest';
import {preparedSymbolTerms} from '@threadnote/graph/store/utilities';
import type {CodeGraphSymbol} from '@threadnote/graph/types';

const symbol = (name: string, qualifiedName: string, kind: string): CodeGraphSymbol => ({
  contentHash: name,
  exported: false,
  id: `packages/core/src/lock.ts#${qualifiedName}`,
  kind,
  language: 'typescript',
  name,
  path: 'packages/core/src/lock.ts',
  qualifiedName,
  span: {line: 1, column: 1, endLine: 1, endColumn: 2},
});

const queryTerms = ['exclusive', 'file', 'lock'];
const weight = (terms: readonly (readonly [string, number])[], term: string) =>
  EffectArray.reduce(terms, 0, (found, [candidate, value]) => (candidate === term ? value : found));

describe('qualified name term weight', () => {
  // A local inherits its container's words only as context, so the query "exclusive file lock" keeps the class
  // FileLock (file 5 + lock 5) above the local lease in withExclusiveFileLock (exclusive 3 + file 3 + lock 3).
  it('weighs the container words of a qualified name like path context, below the symbol name', () => {
    const lease = symbol('lease', 'withExclusiveFileLock.lease', 'variable');
    const fileLock = symbol('FileLock', 'FileLock', 'class');
    const terms = preparedSymbolTerms([lease, fileLock]);
    const score = (owner: CodeGraphSymbol) =>
      EffectArray.reduce(queryTerms, 0, (total, term) => total + weight(terms.get(owner)!, term));
    expect(weight(terms.get(lease)!, 'lease')).toBe(5);
    expect(EffectArray.map(queryTerms, term => weight(terms.get(lease)!, term))).toEqual([3, 3, 3]);
    expect(score(lease)).toBeLessThan(score(fileLock));
  });
});
