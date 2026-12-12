#!/usr/bin/env bun
// Builds tasks/pool.json from merged pull requests (protocol section 4.2) with read-only `gh` queries.
// Rules 2 (fail-to-pass) and 3 (verifier time) need a real test run; `prepare` checks them per task.
import {join} from 'node:path';
import {
  cli,
  fail,
  loadStudy,
  matchesAny,
  run,
  toolIdentity,
  writeJson,
  type PoolTask,
  type RepositoryConfig,
} from './lib/common.ts';
import {categorize, classifyFile, issueLeaksPatch, sanitizeIssueText} from './lib/tasks.ts';

const USAGE = `Usage: bun tools/build-pool.ts --since YYYY-MM-DD --until YYYY-MM-DD [--limit N] [--repository ID]
  --since, --until   Merge date window (inclusive) of the GitHub search
  --limit            Maximum pull requests to read per repository and week (default 1000, the search API limit)
  --repository       Only this repository ID from study.json (default: all)
  --out              Output path (default: tasks/pool.json in the study directory)`;

const {values, studyDir} = cli(
  {
    since: {type: 'string'},
    until: {type: 'string'},
    limit: {type: 'string', default: '1000'},
    repository: {type: 'string'},
    out: {type: 'string'},
  },
  USAGE,
);
const since = values.since ?? fail('--since is required');
const until = values.until ?? fail('--until is required');
if (!/^\d{4}-\d{2}-\d{2}$/.test(since) || !/^\d{4}-\d{2}-\d{2}$/.test(until)) fail('dates must be YYYY-MM-DD');
const study = loadStudy(studyDir);

interface GhPullRequest {
  number: number;
  url: string;
  mergedAt: string;
  baseRefName: string;
  changedFiles: number;
  mergeCommit: {oid: string; parents: {nodes: {oid: string}[]}} | null;
  closingIssuesReferences: {nodes: {number: number; url: string; repository: {nameWithOwner: string}}[]};
}

const SEARCH = `query($q: String!, $after: String) {
  search(query: $q, type: ISSUE, first: 25, after: $after) {
    pageInfo { hasNextPage endCursor }
    nodes { ... on PullRequest {
      number url mergedAt baseRefName changedFiles
      mergeCommit { oid parents(first: 1) { nodes { oid } } }
      closingIssuesReferences(first: 10) { nodes { number url repository { nameWithOwner } } }
    } }
  }
}`;

async function gh(args: string[]): Promise<string> {
  const out = await ghOrNull(args);
  return out ?? fail(`gh ${args.join(' ')}: client error`);
}

/** Like gh, but null on a client error (for example HTTP 422 when GitHub cannot make a large diff). */
async function ghOrNull(args: string[]): Promise<string | null> {
  for (let attempt = 1; ; attempt += 1) {
    // Pacing keeps the query under the secondary rate limit of GitHub.
    await Bun.sleep(300);
    const result = await run(['gh', ...args]);
    if (result.exitCode === 0) return result.stdout;
    const rateLimited = /rate limit/i.test(result.stderr);
    if (!rateLimited && /HTTP (400|401|403|404|410|422)\b/.test(result.stderr)) {
      console.error(`gh ${args.join(' ')}: ${result.stderr.trim()}`);
      return null;
    }
    // Server errors, rate limits and cut responses are tried again.
    if (attempt === 8) fail(`gh ${args.join(' ')}: ${result.stderr.trim()}`);
    await Bun.sleep((rateLimited ? 60_000 : 15_000) * attempt);
  }
}

/** A pull request with more files than this cannot have at most 400 non-test changed lines in a useful task. */
const MAX_FILES = 100;

/** Inclusive date slices of at most seven days. */
function weeklySlices(from: string, to: string): [string, string][] {
  const day = 86_400_000;
  const slices: [string, string][] = [];
  for (let start = Date.parse(`${from}T00:00:00Z`); start <= Date.parse(`${to}T00:00:00Z`); start += 7 * day) {
    const end = Math.min(start + 6 * day, Date.parse(`${to}T00:00:00Z`));
    slices.push([new Date(start).toISOString().slice(0, 10), new Date(end).toISOString().slice(0, 10)]);
  }
  return slices;
}

interface Rejection {
  readonly id: string;
  readonly rule: string;
  readonly reason: string;
}

async function buildRepository(repo: RepositoryConfig) {
  // Weekly slices and small pages keep each search query light; large repositories time out on big pages. The
  // search API returns at most 1000 results per query.
  const pulls: GhPullRequest[] = [];
  for (const [from, to] of weeklySlices(since, until)) {
    const query = `repo:${repo.github} is:pr is:merged base:${repo.defaultBranch} linked:issue merged:${from}..${to}`;
    const before = pulls.length;
    let after: string | null = null;
    do {
      const page = JSON.parse(
        await gh([
          'api',
          'graphql',
          '-f',
          `query=${SEARCH}`,
          '-f',
          `q=${query}`,
          ...(after ? ['-f', `after=${after}`] : []),
        ]),
      ) as {data: {search: {pageInfo: {hasNextPage: boolean; endCursor: string}; nodes: GhPullRequest[]}}};
      pulls.push(...page.data.search.nodes);
      after = page.data.search.pageInfo.hasNextPage ? page.data.search.pageInfo.endCursor : null;
    } while (after !== null && pulls.length - before < Number(values.limit));
  }
  pulls.sort((a, b) => a.number - b.number);
  const tasks: PoolTask[] = [];
  const rejected: Rejection[] = [];
  for (const [index, pr] of pulls.entries()) {
    if (index % 25 === 0) console.error(`${repo.id}: ${index} of ${pulls.length} pull requests`);
    const id = `${repo.id}#${pr.number}`;
    const reject = (rule: string, reason: string) => rejected.push({id, rule, reason});
    if (pr.mergeCommit === null || pr.baseRefName !== repo.defaultBranch) {
      reject('4.2.1', 'not merged into the default branch');
      continue;
    }
    if (pr.closingIssuesReferences.nodes.length === 0) {
      reject('4.2.1', 'links no issue');
      continue;
    }
    if (pr.changedFiles > MAX_FILES) {
      reject('4.2.4', `${pr.changedFiles} changed files; GitHub lists at most ${MAX_FILES}`);
      continue;
    }
    const fileLines = await ghOrNull([
      'api',
      '--paginate',
      `repos/${repo.github}/pulls/${pr.number}/files?per_page=100`,
      '--jq',
      '.[] | {path: .filename, additions, deletions}',
    ]);
    if (fileLines === null) {
      reject('4.2.4', 'GitHub cannot list the changed files');
      continue;
    }
    const prFiles = fileLines
      .split('\n')
      .filter(Boolean)
      .map(line => JSON.parse(line) as {path: string; additions: number; deletions: number});
    const files = {tests: [] as string[], source: [] as string[], excluded: [] as string[]};
    let nonTestChangedLines = 0;
    for (const file of prFiles) {
      const kind = classifyFile(repo, file.path);
      if (kind === 'test') files.tests.push(file.path);
      else {
        nonTestChangedLines += file.additions + file.deletions;
        (kind === 'source' ? files.source : files.excluded).push(file.path);
      }
    }
    if (!files.tests.some(path => matchesAny(repo.runnableTests, path))) {
      reject('4.2.2', 'changes no runnable test file');
      continue;
    }
    if (
      nonTestChangedLines < study.pool.minNonTestChangedLines ||
      nonTestChangedLines > study.pool.maxNonTestChangedLines
    ) {
      reject('4.2.4', `${nonTestChangedLines} non-test changed lines`);
      continue;
    }
    if (files.source.length === 0) {
      reject('4.2.5', 'changes only documentation, generated files, dependencies or build configuration');
      continue;
    }
    const link = [...pr.closingIssuesReferences.nodes].sort((a, b) => a.number - b.number)[0];
    const issueRepo = link.repository.nameWithOwner;
    const issueJson = await ghOrNull([
      'issue',
      'view',
      String(link.number),
      '--repo',
      issueRepo,
      '--json',
      'number,url,title,body',
    ]);
    if (issueJson === null) {
      reject('4.2.1', 'the linked issue cannot be read');
      continue;
    }
    const issue = JSON.parse(issueJson) as {number: number; url: string; title: string; body: string};
    const text = sanitizeIssueText(`${issue.title}\n\n${issue.body}`);
    if (sanitizeIssueText(issue.body).length < study.pool.minIssueTextCharacters) {
      reject('4.2.1', 'issue text is too short to describe the change');
      continue;
    }
    const leak = issueLeaksPatch(text, [...files.source, ...files.excluded]);
    if (leak !== null) {
      reject('4.2.6', leak);
      continue;
    }
    const {category, topLevelDirectories} = categorize(repo.sourceRoots, [...files.source, ...files.excluded]);
    tasks.push({
      id,
      repository: repo.id,
      pr: {number: pr.number, url: pr.url, mergedAt: pr.mergedAt, mergeCommit: pr.mergeCommit.oid},
      issue: {number: issue.number, url: issue.url, title: issue.title, body: issue.body},
      parentCommit: pr.mergeCommit.parents.nodes[0].oid,
      files: {tests: files.tests.sort(), source: files.source.sort(), excluded: files.excluded.sort()},
      nonTestChangedLines,
      category,
      topLevelDirectories,
    });
  }
  return {
    summary: {
      id: repo.id,
      search: `linked:issue merged:${since}..${until}`,
      read: pulls.length,
      candidates: tasks.length,
      rejected: rejected.length,
    },
    tasks,
    rejected,
  };
}

const repositories = study.repositories.filter(r => values.repository === undefined || r.id === values.repository);
if (repositories.length === 0) fail(`no repository ${values.repository} in study.json`);
const results = [];
for (const repo of repositories) {
  console.error(`querying ${repo.github} ${since}..${until}`);
  results.push(await buildRepository(repo));
}
const identity = await toolIdentity(studyDir);
const out = values.out ?? join(studyDir, 'tasks', 'pool.json');
writeJson(out, {
  schema: 1,
  studyId: study.studyId,
  queryDate: new Date().toISOString(),
  toolCommit: identity.commit,
  toolTreeDirty: identity.dirty,
  query: {since, until, limit: Number(values.limit)},
  qualification: 'Rules 4.2.2 (fail-to-pass) and 4.2.3 (verifier time) are checked per task by prepare.',
  repositories: results.map(r => r.summary),
  tasks: results.flatMap(r => r.tasks),
  rejected: results.flatMap(r => r.rejected),
});
for (const r of results) {
  const byCategory = Object.groupBy(r.tasks, t => t.category);
  console.log(
    `${r.summary.id}: read ${r.summary.read}, candidates ${r.summary.candidates} ` +
      `(cross-file ${byCategory['cross-file']?.length ?? 0}, local ${byCategory.local?.length ?? 0}), rejected ${r.summary.rejected}`,
  );
}
console.log(`wrote ${out}`);
