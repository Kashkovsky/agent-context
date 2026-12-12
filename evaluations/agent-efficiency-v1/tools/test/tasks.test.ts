import {describe, expect, test} from 'bun:test';
import {
  categorize,
  classifyFile,
  issueLeaksPatch,
  quotas,
  runSchedule,
  sampledOrder,
  sanitizeIssueText,
  seedFromCommit,
} from '../lib/tasks.ts';

const vscodeRoots = ['src/vs/', 'extensions/'];

describe('category rule (protocol 4.3)', () => {
  test('three or more non-test files are cross-file', () => {
    const files = ['src/vs/editor/a.ts', 'src/vs/editor/b.ts', 'src/vs/editor/c.ts'];
    expect(categorize(vscodeRoots, files).category).toBe('cross-file');
  });

  test('two top-level source directories are cross-file', () => {
    const result = categorize(vscodeRoots, ['src/vs/editor/a.ts', 'src/vs/workbench/b.ts']);
    expect(result).toEqual({category: 'cross-file', topLevelDirectories: ['src/vs/editor', 'src/vs/workbench']});
  });

  test('one or two files in one top-level directory are local', () => {
    expect(categorize(vscodeRoots, ['src/vs/editor/a.ts', 'src/vs/editor/x/b.ts']).category).toBe('local');
    expect(categorize(['pkg/'], ['pkg/kubelet/a.go']).topLevelDirectories).toEqual(['pkg/kubelet']);
  });

  test('test files never count as source', () => {
    const repo = {testFiles: ['**/*_test.go', '**/testdata/**'], excludedFiles: ['**/*.md', 'vendor/**']};
    expect(classifyFile(repo, 'pkg/a/a_test.go')).toBe('test');
    expect(classifyFile(repo, 'pkg/a/testdata/README.md')).toBe('test');
    expect(classifyFile(repo, 'vendor/x/y.go')).toBe('excluded');
    expect(classifyFile(repo, 'pkg/a/a.go')).toBe('source');
  });
});

describe('sampling (protocol 4.4 and 5)', () => {
  const ids = Array.from({length: 40}, (_, i) => `vscode#${1000 + i}`);
  const seed = seedFromCommit('0123456789abcdef0123456789abcdef01234567');

  test('the order depends only on the seed and the task IDs', () => {
    const order = sampledOrder(seed, ids);
    expect(sampledOrder(seed, [...ids].reverse())).toEqual(order);
    expect(sampledOrder(seed, ids.slice(0, 20))).toEqual(order.filter(id => ids.slice(0, 20).includes(id)));
    expect(sampledOrder(seedFromCommit('ffff'), ids)).not.toEqual(order);
    expect([...order].sort()).toEqual([...ids].sort());
  });

  test('the seed is SHA-256 of the commit ID', () => {
    expect(seedFromCommit('abc')).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  });

  test('each repository gets the totals split by the same ratio', () => {
    expect(quotas({crossFileTasks: 12, localTasks: 6, tasksPerRepository: 9})).toEqual({'cross-file': 6, local: 3});
  });

  test('the schedule keeps the two arms of a block next to each other', () => {
    const schedule = runSchedule(seed, ids.slice(0, 18), 3);
    expect(schedule).toHaveLength(108);
    expect(runSchedule(seed, ids.slice(0, 18), 3)).toEqual(schedule);
    for (let i = 0; i < schedule.length; i += 2) {
      expect(schedule[i].taskId).toBe(schedule[i + 1].taskId);
      expect(schedule[i].repetition).toBe(schedule[i + 1].repetition);
      expect(new Set([schedule[i].arm, schedule[i + 1].arm])).toEqual(new Set(['bare', 'threadnote']));
    }
  });
});

describe('issue text (protocol 4.2.6 and 4.5)', () => {
  test('removes links, images and comments', () => {
    const text =
      '<!-- template -->\nSee [the docs](https://x.test/a) and ![shot](https://x.test/i.png) at https://x.test/b';
    expect(sanitizeIssueText(text)).toBe('See the docs and  at');
  });

  test('rejects an issue that contains a patch or names exact lines', () => {
    expect(issueLeaksPatch('diff --git a/x b/x\n', [])).not.toBeNull();
    expect(issueLeaksPatch('Look at pkg/a/a.go:42', ['pkg/a/a.go'])).not.toBeNull();
    expect(issueLeaksPatch('The kubelet crashes in pkg/a/a.go', ['pkg/a/a.go'])).toBeNull();
  });
});
