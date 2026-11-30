import {execFile} from '@threadnote/testing/node-child-process';
import {mkdir, mkdtemp, readFile, realpath, rm, writeFile} from '@threadnote/testing/node-fs-promises';
import {tmpdir} from '@threadnote/testing/node-os';
import {join} from '@threadnote/testing/node-path';
import {formatMemoryDocument, parseMemoryDocument} from '@threadnote/memory/document';
import {withoutGitEnvironment} from '@threadnote/platform/command';
import {sha256HexSync} from '@threadnote/platform/sha256';
import {Array as EffectArray, String as EffectString} from 'effect';
import {promisify} from 'node:util';
import {describe, expect, it} from 'vitest';

const execute = promisify(execFile);

function cli(home: string, args: readonly string[], cwd?: string, env?: NodeJS.ProcessEnv) {
  return execute(process.execPath, [join(process.cwd(), 'apps', 'threadnote', 'src', 'standalone.ts'), ...args], {
    timeout: 12_000,
    cwd,
    env: {
      ...process.env,
      NO_COLOR: '1',
      THREADNOTE_HOME: home,
      THREADNOTE_ACCOUNT: 'local',
      THREADNOTE_USER: 'local',
      THREADNOTE_MANIFEST: undefined,
      THREADNOTE_MODEL_SETUP: 'off',
      ...env,
    },
  });
}

describe('context corpus CLI', () => {
  it('requires an exact preserved memory and ordinary recall before it archives a completed handoff', async () => {
    const home = await mkdtemp(join(tmpdir(), 'threadnote-corpus-preservation-'));
    try {
      const repo = join(home, 'repo');
      const bin = join(home, 'bin');
      await mkdir(repo);
      await mkdir(bin);
      const git = (args: readonly string[]) =>
        execute('git', ['-C', repo, ...args], {env: withoutGitEnvironment(process.env), timeout: 12_000});
      await git(['init', '--quiet', '--initial-branch=main']);
      await git(['config', 'user.name', 'Corpus Test']);
      await git(['config', 'user.email', 'test@example.invalid']);
      await git(['config', 'commit.gpgsign', 'false']);
      await git(['config', 'core.hooksPath', '.git/corpus-test-no-hooks']);
      await git(['remote', 'add', 'origin', 'https://github.com/example/repo.git']);
      await git(['commit', '--quiet', '--allow-empty', '-m', 'Record the baseline.']);
      await git(['commit', '--quiet', '--allow-empty', '-m', 'Deliver the timeout fix.']);
      const commit = EffectString.trim((await git(['rev-parse', 'HEAD'])).stdout);
      await git(['update-ref', 'refs/remotes/origin/main', commit]);
      const proof = {
        data: {repository: {pullRequest: {state: 'MERGED', baseRefName: 'main', mergeCommit: {oid: commit}}}},
      };
      await writeFile(join(bin, 'gh'), `#!/bin/sh\nprintf '%s\\n' '${JSON.stringify(proof)}'\n`, {mode: 0o755});
      const command = (args: readonly string[]) => cli(home, args, repo, {PATH: `${bin}:${process.env.PATH}`});
      const common = ['--project', 'repo', '--topic', 'lease-timeout'];
      const handoff = `Delivery: PR https://github.com/example/repo/pull/42 was admin squash merged to main at ${commit}.\nNext step: No task work remains.`;
      const query = 'lease timeout retry jitter';
      await command(['remember', ...common, '--kind', 'handoff', '--text', handoff]);
      await command(['remember', ...common, '--text', 'The lease timeout retry uses bounded jitter.']);
      await command([
        'remember',
        '--project',
        'repo',
        '--topic',
        'lease-monitor',
        '--text',
        'Lease timeout retry jitter affects monitor sampling.',
      ]);
      const began = JSON.parse(
        (await command(['context', 'corpus', 'begin', '--apply', '--project', 'repo', '--json'])).stdout,
      );
      const run = ['--run', began.runId, '--json'];
      const audit = JSON.parse((await command(['context', 'corpus', 'audit', ...run])).stdout);
      const completed = audit.cases.find((item: {category: string}) => item.category === 'completed-handoff');
      expect(completed).toBeDefined();
      const handoffPath = completed.memories[0].path;
      const original = await readFile(handoffPath, 'utf8');
      await command(['context', 'corpus', 'apply', ...run]);
      expect(await readFile(handoffPath, 'utf8')).toBe(original);

      const caseStatus = JSON.parse(
        (await command(['context', 'corpus', 'status', '--case', completed.caseId, ...run])).stdout,
      );
      const [survivor] = caseStatus.cases[0].preservationCandidates;
      const survivorContent = await readFile(survivor.path, 'utf8');
      const other = 'threadnote://user/local/memories/durable/projects/repo/lease-monitor.md';
      const otherContent = await readFile(
        join(home, 'data', 'local', 'user', 'local', 'memories', 'durable', 'projects', 'repo', 'lease-monitor.md'),
        'utf8',
      );
      expect((await command(['recall', '--project', 'repo', '--query', query])).stdout).toContain(other);
      const decision = {
        caseId: completed.caseId,
        evidenceRevision: completed.evidenceRevision,
        action: 'archive',
        support: [caseStatus.evidence[0].id],
        rationale: 'The durable lease memory preserves the retry behavior.',
      };
      const decisions = join(home, 'preservation.json');
      const apply = async (preservation?: {uri: string; revision: string; query: string}) => {
        await writeFile(decisions, JSON.stringify([{...decision, preservation}]));
        const result = await command(['context', 'corpus', 'apply', '--decisions-file', decisions, ...run]);
        const {cases} = JSON.parse(result.stdout);
        return cases.find((item: {caseId: string}) => item.caseId === decision.caseId);
      };
      expect(await apply()).toMatchObject({
        state: 'deferred',
        results: [expect.objectContaining({detail: expect.stringContaining('requires an exact preservation memory')})],
      });
      const preservation = {uri: survivor.uri, revision: survivor.revision, query};
      const deniedQuery = 'api_key=example-credential';
      expect(await apply({...preservation, query: deniedQuery})).toMatchObject({state: 'deferred'});
      expect(await readFile(join(home, 'threadnote', 'corpus-runs', `${began.runId}.json`), 'utf8')).not.toContain(
        deniedQuery,
      );
      expect(await apply({uri: other, revision: sha256HexSync(otherContent), query})).toMatchObject({
        state: 'deferred',
        results: expect.arrayContaining([
          expect.objectContaining({detail: expect.stringContaining('Select an eligible active feature memory')}),
        ]),
      });
      expect(await apply({...preservation, query: 'unrelated guitar orchid nebula'})).toMatchObject({
        state: 'deferred',
        results: expect.arrayContaining([
          expect.objectContaining({detail: expect.stringContaining('Scoped lexical recall')}),
        ]),
      });
      expect(await readFile(handoffPath, 'utf8')).toBe(original);
      const applied = await apply(preservation);
      expect(applied).toMatchObject({state: 'applied'});
      await expect(readFile(handoffPath, 'utf8')).rejects.toMatchObject({code: 'ENOENT'});
      expect(await readFile(survivor.path, 'utf8')).toBe(survivorContent);
      expect(await readFile(applied.workflowHistory[0].path, 'utf8')).toBe(original);
    } finally {
      await rm(home, {recursive: true, force: true});
    }
  }, 30_000);

  it('repairs only uniquely verified exact file renames on pinned main', async () => {
    const home = await mkdtemp(join(tmpdir(), 'threadnote-corpus-citation-'));
    try {
      const repo = join(home, 'repo');
      await mkdir(join(repo, 'src'), {recursive: true});
      const git = (args: readonly string[]) =>
        execute('git', ['-C', repo, ...args], {env: withoutGitEnvironment(process.env), timeout: 12_000});
      await git(['init', '--quiet', '--initial-branch=main']);
      await git(['config', 'user.name', 'Corpus Test']);
      await git(['config', 'user.email', 'test@example.invalid']);
      await git(['config', 'commit.gpgsign', 'false']);
      const hooks = join(home, 'hooks');
      await mkdir(hooks);
      await git(['config', 'core.hooksPath', hooks]);
      await writeFile(
        join(home, 'seed-manifest.yaml'),
        `version: 1\nprojects:\n  - name: repo\n    path: ${repo}\n    uri: threadnote://resources/repos/repo\n    seed: []\n`,
      );
      const exact = 'export const twice = (value: number) => value * 2;\n';
      const ambiguous = 'export const triple = (value: number) => value * 3;\n';
      await writeFile(join(repo, 'src', 'old.ts'), exact);
      await writeFile(join(repo, 'src', 'ambiguous.ts'), ambiguous);
      await git(['add', 'src']);
      await git(['commit', '--quiet', '-m', 'Add two cited files.']);
      await cli(home, ['graph', 'index', '--cwd', repo, '--no-vectors', '--json']);
      for (const name of ['old', 'ambiguous']) {
        await cli(
          home,
          [
            'remember',
            '--project',
            'repo',
            '--topic',
            name,
            '--code-ref',
            `src/${name}.ts`,
            '--require-current-code-refs',
            '--text',
            `The ${name} file contains a reviewed arithmetic function.`,
          ],
          repo,
        );
      }
      const memoryPath = (name: string) =>
        join(home, 'data', 'local', 'user', 'local', 'memories', 'durable', 'projects', 'repo', `${name}.md`);
      const ambiguousBefore = await readFile(memoryPath('ambiguous'), 'utf8');
      await git(['mv', 'src/old.ts', 'src/new.ts']);
      await git(['mv', 'src/ambiguous.ts', 'src/one.ts']);
      await writeFile(join(repo, 'src', 'two.ts'), ambiguous);
      await git(['add', 'src']);
      await git(['commit', '--quiet', '-m', 'Move one file and duplicate the other.']);
      const head = EffectString.trim((await git(['rev-parse', 'HEAD'])).stdout);
      await cli(home, ['graph', 'index', '--cwd', repo, '--no-vectors', '--json']);
      const begin = JSON.parse(
        (await cli(home, ['context', 'corpus', 'begin', '--apply', '--project', 'repo', '--json'], repo)).stdout,
      );
      const run = ['--run', begin.runId, '--json'];
      const audit = JSON.parse((await cli(home, ['context', 'corpus', 'audit', ...run], repo)).stdout);
      expect(audit.cases).toEqual(expect.arrayContaining([expect.objectContaining({category: 'citation-missing'})]));
      const applyOutput = await cli(home, ['context', 'corpus', 'apply', ...run], repo);
      const applied = JSON.parse(applyOutput.stdout);
      expect(applied.cases, applyOutput.stderr).toEqual(
        expect.arrayContaining([
          expect.objectContaining({category: 'citation-missing', state: 'applied'}),
          expect.objectContaining({
            category: 'citation-missing',
            state: 'deferred',
            results: [expect.objectContaining({detail: expect.stringContaining('unique exact file rename')})],
          }),
        ]),
      );
      const moved = parseMemoryDocument(
        'threadnote://user/local/memories/durable/projects/repo/old.md',
        await readFile(memoryPath('old'), 'utf8'),
      );
      expect(moved?.metadata.codeCitations).toMatchObject([
        {path: 'src/new.ts', sourceCommit: head, sourceDirty: false},
      ]);
      expect(await readFile(memoryPath('ambiguous'), 'utf8')).toBe(ambiguousBefore);
      const refreshed = JSON.parse((await cli(home, ['context', 'corpus', 'audit', '--refresh', ...run], repo)).stdout);
      expect(refreshed.cases).not.toContainEqual(expect.objectContaining({category: 'citation-changed'}));
    } finally {
      await rm(home, {recursive: true, force: true});
    }
  }, 30_000);

  it('restarts a stale continuation and retains an untested cross-page contradiction gap', async () => {
    const home = await mkdtemp(join(tmpdir(), 'threadnote-corpus-drain-'));
    try {
      const directory = join(home, 'data', 'local', 'user', 'local', 'memories', 'durable', 'projects', 'demo');
      await mkdir(directory, {recursive: true});
      await Promise.all(
        Array.from({length: 257}, (_, index) => {
          const name = EffectString.padStart(3, '0')(String(index));
          const claim =
            index === 0
              ? 'The request timeout is 30 seconds.'
              : index === 256
                ? 'The request timeout is 60 seconds.'
                : `Fixture ${name}.`;
          return writeFile(
            join(directory, `${name}.md`),
            formatMemoryDocument(
              'MEMORY',
              {
                kind: 'durable',
                topic: `fixture-${name}`,
                project: 'demo',
                sourceAgentClient: 'test',
                status: 'active',
                timestamp: '2025-01-01T00:00:00.000Z',
              },
              claim,
            ),
          );
        }),
      );
      const first = JSON.parse((await cli(home, ['context', 'corpus', 'audit', '--project', 'demo', '--json'])).stdout);
      expect(first).toMatchObject({records: 128, auditContinuation: true});
      await cli(home, ['remember', '--project', 'demo', '--topic', 'new-fact', '--text', 'A separate new fact.']);
      const last = JSON.parse(
        (await cli(home, ['context', 'corpus', 'audit', '--run', first.runId, '--drain', '--json'])).stdout,
      );
      expect(last).toMatchObject({records: 258, auditContinuation: false});
      expect(last.inventoryRevision).not.toBe(first.inventoryRevision);
      expect(last.gaps).toContain('cross-page-health-coverage');
      expect(last.gaps).not.toContain('inventory-page-incomplete');
      expect(last.cases).not.toContainEqual(expect.objectContaining({category: 'semantic-contradiction'}));
    } finally {
      await rm(home, {recursive: true, force: true});
    }
  }, 25_000);

  it('defers a second repair of the same record until the inventory refreshes', async () => {
    const home = await mkdtemp(join(tmpdir(), 'threadnote-corpus-stale-repair-'));
    try {
      const root = join(home, 'data', 'local', 'user', 'local', 'memories', 'durable');
      const source = join(root, 'projects', 'demo', 'source.md');
      const archive = join(root, 'archived', 'demo');
      const uri = 'threadnote://user/local/memories/durable';
      const metadata = {
        kind: 'durable' as const,
        project: 'demo',
        visibility: 'personal' as const,
        sourceAgentClient: 'threadnote',
        timestamp: '2025-01-01T00:00:00.000Z',
      };
      await mkdir(join(root, 'projects', 'demo'), {recursive: true});
      await mkdir(archive, {recursive: true});
      for (const target of ['one', 'two']) {
        await writeFile(
          join(archive, `${target}.md`),
          formatMemoryDocument('MEMORY', {...metadata, topic: target, status: 'archived'}, `Earlier fact ${target}.`),
        );
      }
      await writeFile(
        source,
        formatMemoryDocument(
          'MEMORY',
          {
            ...metadata,
            topic: 'source',
            status: 'active',
            relations: [
              {type: 'depends_on', uri: `${uri}/archived/demo/one.md`},
              {type: 'depends_on', uri: `${uri}/archived/demo/two.md`},
            ],
          },
          'A durable fact remains.',
        ),
      );
      const begin = JSON.parse((await cli(home, ['context', 'corpus', 'begin', '--apply', '--json'])).stdout);
      const run = ['--run', begin.runId, '--json'];
      const audit = ['context', 'corpus', 'audit', '--drain', ...run];
      const apply = ['context', 'corpus', 'apply', ...run];
      await cli(home, audit);
      const first = JSON.parse((await cli(home, apply)).stdout);
      expect(first.recovery, JSON.stringify(first.cases.map((row: {results: unknown}) => row.results))).toBeUndefined();
      expect(first.caseCounts).toEqual(
        expect.arrayContaining([
          {kind: 'health', category: 'relation-target-inactive', state: 'applied', count: 1},
          {kind: 'health', category: 'relation-target-inactive', state: 'deferred', count: 1},
        ]),
      );
      await cli(home, [...audit, '--refresh']);
      const second = JSON.parse((await cli(home, apply)).stdout);
      expect(second.recovery).toBeUndefined();
      const result = parseMemoryDocument(`${uri}/projects/demo/source.md`, await readFile(source, 'utf8'));
      expect(result?.metadata.relations ?? []).toHaveLength(0);
      expect(result?.body).toBe('A durable fact remains.');
    } finally {
      await rm(home, {recursive: true, force: true});
    }
  }, 25_000);

  it('selects an exact source and recovers a near-capacity journal before refresh', async () => {
    const home = await mkdtemp(join(tmpdir(), 'threadnote-corpus-replay-'));
    try {
      const directory = join(home, 'data', 'local', 'user', 'local', 'memories', 'durable', 'projects', 'demo');
      await mkdir(directory, {recursive: true});
      for (const name of ['a', 'm', 'z']) {
        await writeFile(
          join(directory, `${name}.md`),
          formatMemoryDocument(
            'MEMORY',
            {
              kind: 'durable',
              topic: 'same',
              project: 'demo',
              memoryId: `tn_replay_${name}`,
              schemaVersion: 11,
              visibility: 'personal',
              sourceAgentClient: 'test',
              status: 'active',
              timestamp: '2025-01-01T00:00:00.000Z',
            },
            'The same verified detail.',
          ),
        );
      }
      const begin = JSON.parse(
        (await cli(home, ['context', 'corpus', 'begin', '--apply', '--project', 'demo', '--json'])).stdout,
      );
      const run = ['--run', begin.runId, '--json'];
      const audit = JSON.parse((await cli(home, ['context', 'corpus', 'audit', ...run])).stdout);
      const selectedPath = await realpath(join(directory, 'z.md'));
      const duplicate = audit.cases.find((row: {memories: readonly {path: string}[]}) =>
        EffectArray.some(row.memories, memory => memory.path === selectedPath),
      );
      expect(duplicate.kind).toBe('duplicate');
      const statePath = join(home, 'threadnote', 'corpus-runs', `${begin.runId}.json`);
      const before = JSON.parse(await readFile(statePath, 'utf8'));
      const journalAtCapacity = (checkpoint: object, availableBytes: number) => {
        const stale = {
          caseId: 'an-old-case',
          evidenceRevision: EffectString.repeat(64)('0'),
          decisionKey: 'an-old-result',
          status: 'unchanged',
          detail: '',
        };
        const state = {...checkpoint, results: [stale]};
        stale.detail = EffectString.repeat(
          16 * 1024 * 1024 - availableBytes - Buffer.byteLength(JSON.stringify(state)),
        )('x');
        return JSON.stringify(state);
      };
      const {caseId, evidenceRevision} = duplicate;
      const automatic = {
        caseId,
        evidenceRevision,
        action: 'archive',
        support: [],
        rationale: 'Exact inventory evidence.',
        targetUri: 'threadnote://user/local/memories/durable/projects/demo/m.md',
      };
      const intentBytes = Buffer.byteLength(JSON.stringify({inFlight: automatic}));
      await writeFile(statePath, journalAtCapacity(before, 1_024 + intentBytes + 10));
      await expect(cli(home, ['context', 'corpus', 'apply', ...run])).rejects.toThrow(/storage limit/u);
      expect(JSON.parse(await readFile(statePath, 'utf8')).inFlight).toBeUndefined();
      expect(await readFile(join(directory, 'm.md'), 'utf8')).toContain('The same verified detail.');
      await writeFile(statePath, JSON.stringify(before));

      const scoped = JSON.parse((await cli(home, ['context', 'corpus', 'status', '--case', caseId, ...run])).stdout);
      const selected = scoped.cases[0].memories.find((memory: {path: string}) => memory.path === selectedPath);
      expect(selected.target).toMatch(/^[0-9a-f]{64}$/u);
      const support = [scoped.evidence[0].id];
      const {targetUri: _, ...base} = automatic;
      const sibling = audit.cases.find((row: {caseId: string}) => row.caseId !== caseId);
      const keepSibling = {
        caseId: sibling.caseId,
        evidenceRevision: sibling.evidenceRevision,
        action: 'keep',
        support: [],
        rationale: 'Leave the other exact duplicate active for this test.',
      };
      const decisions = join(home, 'decisions.json');
      await writeFile(
        decisions,
        JSON.stringify([keepSibling, {...base, support, target: EffectString.repeat(64)('0')}]),
      );
      await expect(cli(home, ['context', 'corpus', 'apply', '--decisions-file', decisions, ...run])).rejects.toThrow(
        /target must identify one source/u,
      );
      await writeFile(decisions, JSON.stringify([keepSibling, {...base, support, target: selected.target}]));
      const applied = JSON.parse(
        (await cli(home, ['context', 'corpus', 'apply', '--decisions-file', decisions, ...run])).stdout,
      );
      expect(applied.cases).toContainEqual(expect.objectContaining({caseId, state: 'applied'}));
      const appliedJournal = JSON.parse(await readFile(statePath, 'utf8'));
      expect(appliedJournal.results).toContainEqual(
        expect.objectContaining({caseId, status: 'applied', operationId: expect.stringMatching(/^[a-f0-9]{64}$/u)}),
      );
      await expect(readFile(join(directory, 'z.md'), 'utf8')).rejects.toThrow(/ENOENT/u);
      expect(await readFile(join(directory, 'm.md'), 'utf8')).toContain('The same verified detail.');
      // Use the previous reserve to reproduce an interruption after the lower receipt commits.
      const interrupted = journalAtCapacity(
        {
          ...before,
          inFlight: {
            ...base,
            support,
            targetUri: 'threadnote://user/local/memories/durable/projects/demo/z.md',
          },
        },
        1_024,
      );
      await writeFile(statePath, interrupted);
      await expect(cli(home, ['context', 'corpus', 'audit', '--refresh', ...run])).rejects.toThrow(
        /context corpus apply --run/u,
      );
      expect(await readFile(statePath, 'utf8')).toBe(interrupted);
      const replayed = JSON.parse((await cli(home, ['context', 'corpus', 'apply', ...run])).stdout);
      expect(replayed.recovery).toBeUndefined();
      expect(replayed.cases).toContainEqual(
        expect.objectContaining({caseId, state: 'applied', results: [expect.anything()]}),
      );
      const terminal = JSON.parse(await readFile(statePath, 'utf8'));
      expect(terminal.inFlight).toBeUndefined();
      expect(terminal.results[1]).toMatchObject({status: 'applied', caseId});
      expect(terminal.results[1].uris).toBeUndefined();
      const archivedPath = replayed.cases.find((row: {caseId: string}) => row.caseId === caseId).memories[0].path;
      expect(EffectString.replace(/\\/gu, '/')(archivedPath)).toMatch(/\/archived\/.*\.md$/u);
      const archived = parseMemoryDocument('threadnote://archive.md', await readFile(archivedPath, 'utf8'));
      expect(archived?.metadata).toMatchObject({
        status: 'archived',
        archivedFrom: 'threadnote://user/local/memories/durable/projects/demo/z.md',
      });
      const refreshed = JSON.parse((await cli(home, ['context', 'corpus', 'audit', '--refresh', ...run])).stdout);
      expect(refreshed.auditContinuation).toBe(false);
      expect(refreshed.inventoryRevision).not.toBe(audit.inventoryRevision);
    } finally {
      await rm(home, {recursive: true, force: true});
    }
  }, 40_000);

  it('keeps the configured target and drops an old result when the same case changes revision', async () => {
    const home = await mkdtemp(join(tmpdir(), 'threadnote-corpus-refresh-'));
    try {
      const directory = join(home, 'data', 'local', 'user', 'local', 'memories', 'durable', 'projects', 'demo');
      await mkdir(directory, {recursive: true});
      const file = join(directory, 'sample.md');
      const content = formatMemoryDocument(
        'MEMORY',
        {
          kind: 'durable',
          topic: 'sample',
          project: 'demo',
          sourceAgentClient: 'test',
          status: 'active',
          timestamp: '2025-01-01T00:00:00.000Z',
        },
        `# Sample\n\n${EffectString.repeat(70)('A documented claim. ')}`,
      );
      await writeFile(file, content);
      const begin = JSON.parse(
        (
          await cli(home, [
            'context',
            'corpus',
            'begin',
            '--apply',
            '--project',
            'demo',
            '--body-target-kib',
            '1',
            '--json',
          ])
        ).stdout,
      );
      const run = ['--run', begin.runId, '--json'];
      const audit = JSON.parse((await cli(home, ['context', 'corpus', 'audit', ...run])).stdout);
      expect(audit.scope.bodyTargetBytes).toBe(1_024);
      expect(audit.recordsOverBodyTarget).toBe(1);
      const {caseId, evidenceRevision} = audit.cases[0];
      expect(audit.cases[0].kind).toBe('size');
      const decisions = join(home, 'decisions.json');
      await writeFile(
        decisions,
        JSON.stringify([
          {caseId, evidenceRevision, action: 'keep', support: [], rationale: 'Retain this exact record.'},
        ]),
      );
      const applied = JSON.parse(
        (await cli(home, ['context', 'corpus', 'apply', '--decisions-file', decisions, ...run])).stdout,
      );
      expect(applied.cases[0].state).toBe('unchanged');
      const filtered = JSON.parse(
        (await cli(home, ['context', 'corpus', 'status', ...run, '--kind', 'size', '--state', 'unchanged'])).stdout,
      );
      expect(filtered).toMatchObject({
        matchedCaseCount: 1,
        caseCounts: [{kind: 'size', state: 'unchanged', count: 1}],
        cases: [{caseId, kind: 'size', state: 'unchanged'}],
      });
      await expect(cli(home, ['context', 'corpus', 'audit', ...run, '--body-target-kib', '2'])).rejects.toThrow(
        /original scope/i,
      );
      await writeFile(file, `${content}\n\nThe evidence has changed.`);
      const refreshed = JSON.parse((await cli(home, ['context', 'corpus', 'audit', '--refresh', ...run])).stdout);
      expect(refreshed.cases[0]).toMatchObject({caseId, state: 'pending', results: []});
      expect(refreshed.cases[0].evidenceRevision).not.toBe(evidenceRevision);
    } finally {
      await rm(home, {recursive: true, force: true});
    }
  }, 20_000);

  it('keeps an audit read-only and rejects widening a resumed run', async () => {
    const home = await mkdtemp(join(tmpdir(), 'threadnote-corpus-cli-'));
    try {
      const dir = join(home, 'data', 'local', 'user', 'local', 'memories', 'durable', 'projects', 'demo');
      await mkdir(dir, {recursive: true});
      const file = join(dir, 'sample.md');
      const content = formatMemoryDocument(
        'MEMORY',
        {
          kind: 'durable',
          topic: 'sample',
          project: 'demo',
          sourceAgentClient: 'test',
          status: 'active',
          timestamp: '2025-01-01T00:00:00.000Z',
          validTo: '2025-01-02T00:00:00.000Z',
        },
        '# Sample\n\nAn expired fixture for the audit.',
      );
      await writeFile(file, content);
      const audit = JSON.parse((await cli(home, ['context', 'corpus', 'audit', '--project', 'demo', '--json'])).stdout);
      expect(audit).toMatchObject({
        mode: 'audit',
        records: 1,
        scope: {projects: ['demo'], teams: []},
        review: {attempts: 0},
      });
      expect(audit.cases).toContainEqual(
        expect.objectContaining({memories: [expect.objectContaining({title: 'Sample', path: await realpath(file)})]}),
      );
      const status = JSON.parse(
        (
          await cli(home, [
            'context',
            'corpus',
            'status',
            '--run',
            audit.runId,
            '--case',
            audit.cases[0].caseId,
            '--json',
          ])
        ).stdout,
      );
      expect(status.evidence[0]).toMatchObject({content: '# Sample\n\nAn expired fixture for the audit.'});
      await expect(cli(home, ['context', 'corpus', 'apply', '--run', audit.runId, '--json'])).rejects.toThrow(
        /audit-only/i,
      );
      await expect(
        cli(home, ['context', 'corpus', 'audit', '--run', audit.runId, '--project', 'other']),
      ).rejects.toThrow(/original scope/i);
      expect(await readFile(file, 'utf8')).toBe(content);
    } finally {
      await rm(home, {recursive: true, force: true});
    }
  });
});
