/**
 * Smoke of the local team memory replica. It drives MCP over HTTP like an MCP gateway (stateless 2026-07-28, no
 * session) and records PASS or FAIL for each scenario, with the RFC section it checks.
 *
 *   bun deploy/team-memory/local/build-release.ts   # once per commit
 *   bun deploy/team-memory/local/smoke.ts [--keep] [--skip-build] [--only single|scaled]
 *
 * It builds the image from the release archive, runs the single server (one `all` pod) and the scaled deployment (one
 * writer, two readers), and removes the containers and volumes of the compose project at the end unless `--keep` is
 * given. Results go to stdout and to `$THREADNOTE_REPLICA_WORK/smoke-results.json`.
 */
import {S3Client} from 'bun';
import {mkdirSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';

const here = import.meta.dir;
const root = resolve(here, '../../..');
const work = resolve(process.env.THREADNOTE_REPLICA_WORK ?? join(tmpdir(), 'threadnote-team-memory-replica'));
const releaseDir = join(work, 'release');
const keep = process.argv.includes('--keep');
const skipBuild = process.argv.includes('--skip-build');
const only = process.argv.includes('--only') ? process.argv[process.argv.indexOf('--only') + 1] : undefined;
const GATEWAY = `http://127.0.0.1:${process.env.REPLICA_GATEWAY_PORT ?? '18080'}`;
const PROMETHEUS = `http://127.0.0.1:${process.env.REPLICA_PROMETHEUS_PORT ?? '19090'}`;
const VERSION = JSON.parse(await Bun.file(join(root, 'package.json')).text()).version as string;
const BOT = 'threadnote-replica[bot] <1+threadnote-replica[bot]@users.noreply.github.com>';
const RUN = Date.now().toString(36);
const USER_AGENT = 'cursor-agent/replica';
const BUCKET_PREFIX = 'replica/';

type Fields = Record<string, unknown>;
interface Result {
  readonly id: string;
  readonly rfc: string;
  readonly status: 'PASS' | 'FAIL' | 'GAP';
  readonly evidence: string;
  readonly seconds: number;
}
const results: Result[] = [];
const started = Date.now();

// ---------------------------------------------------------------------------------------------------------------
// Process helpers, each with a time bound and a bounded output.

interface Run {
  readonly code: number;
  readonly out: string;
  readonly err: string;
}
const run = async (
  cmd: readonly string[],
  options: {timeoutMs?: number; input?: string; env?: Fields; cwd?: string} = {},
) => {
  const child = Bun.spawn([...cmd], {
    cwd: options.cwd ?? here,
    env: {...process.env, ...(options.env as Record<string, string>)},
    stdin: options.input === undefined ? 'ignore' : new TextEncoder().encode(options.input),
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const timer = setTimeout(() => child.kill('SIGKILL'), options.timeoutMs ?? 120_000);
  const [out, err, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  clearTimeout(timer);
  return {code, out: out.slice(-200_000), err: err.slice(-20_000)} satisfies Run;
};
const must = async (cmd: readonly string[], options?: Parameters<typeof run>[1]) => {
  const result = await run(cmd, options);
  if (result.code !== 0)
    throw new Error(`exit ${result.code}: ${(result.err || result.out).slice(-600)} [${cmd.slice(0, 6).join(' ')}]`);
  return result.out;
};
let composeEnv: Fields = {};
const compose = (args: readonly string[], options: Parameters<typeof run>[1] = {}) =>
  run(['docker', 'compose', '--profile', 'single', '--profile', 'scaled', '--profile', 'scaled-late', ...args], {
    ...options,
    env: {...composeEnv, ...options.env},
  });
const composeMust = async (args: readonly string[], options: Parameters<typeof run>[1] = {}) => {
  const result = await compose(args, options);
  if (result.code !== 0)
    throw new Error(
      `exit ${result.code}: ${(result.err || result.out).slice(-600)} [docker compose ${args.slice(0, 6).join(' ')}]`,
    );
  return result.out;
};
/** A shell command in the git server, as the `git` user that owns the bare repositories. */
const onGitServer = (script: string) => composeMust(['exec', '-T', '-u', 'git', 'gitserver', 'sh', '-ec', script]);
/** A root shell over the init volumes, for operator actions on secrets (a kubelet secret update, a key removal). */
const asOperator = (script: string) =>
  composeMust([
    'run',
    '--rm',
    '--no-deps',
    '-T',
    '--entrypoint',
    'sh',
    'init',
    '-ec',
    `git config --global --add safe.directory '*'; ${script}`,
  ]);

const sleep = (ms: number) => new Promise(done => setTimeout(done, ms));
const eventually = async <A>(
  what: string,
  probe: () => Promise<A | undefined>,
  timeoutMs = 60_000,
  intervalMs = 1000,
): Promise<A> => {
  const deadline = Date.now() + timeoutMs;
  let last: unknown;
  while (Date.now() < deadline) {
    try {
      const value = await probe();
      if (value !== undefined && value !== false) return value;
    } catch (error) {
      last = error;
    }
    await sleep(intervalMs);
  }
  throw new Error(`timed out after ${timeoutMs} ms waiting for ${what}${last ? `: ${String(last)}` : ''}`);
};

/** `knownGap` names a product gap that the replica found and that is not fixed yet: its failure is GAP, not FAIL. */
const scenario = async (id: string, rfc: string, body: () => Promise<string>, knownGap?: string) => {
  const begin = Date.now();
  let status: Result['status'] = 'PASS';
  let evidence: string;
  try {
    evidence = await body();
  } catch (error) {
    status = knownGap === undefined ? 'FAIL' : 'GAP';
    evidence = `${knownGap === undefined ? '' : `${knownGap} `}${error instanceof Error ? error.message : String(error)}`;
  }
  const seconds = Math.round((Date.now() - begin) / 100) / 10;
  results.push({evidence: evidence.replace(/\s+/gu, ' ').slice(0, 400), id, rfc, seconds, status});
  console.log(`${status} ${id} (${seconds}s) [${rfc}] ${evidence.replace(/\s+/gu, ' ').slice(0, 300)}`);
};
const check = (condition: unknown, message: string) => {
  if (!condition) throw new Error(message);
};

// ---------------------------------------------------------------------------------------------------------------
// HTTP and MCP helpers.

const portOf = async (service: string, port: number) => {
  const out = (await composeMust(['port', service, String(port)])).trim();
  return `http://${out.replace('0.0.0.0', '127.0.0.1')}`;
};
let bearer = '';
const http = async (url: string, init: RequestInit & {timeoutMs?: number} = {}) => {
  const response = await fetch(url, {...init, signal: AbortSignal.timeout(init.timeoutMs ?? 30_000)});
  return {body: await response.text(), headers: response.headers, status: response.status};
};
const STATELESS_META = {
  'io.modelcontextprotocol/clientCapabilities': {},
  'io.modelcontextprotocol/clientInfo': {name: 'mcp-gateway-replica', version: '1.0.0'},
  'io.modelcontextprotocol/protocolVersion': '2026-07-28',
};
const jsonRpc = (body: string): Fields => {
  const trimmed = body.trim();
  const data =
    trimmed.startsWith('event:') || trimmed.startsWith('data:')
      ? trimmed
          .split('\n')
          .filter(line => line.startsWith('data:'))
          .map(line => line.slice(5))
          .join('')
      : trimmed;
  return JSON.parse(data) as Fields;
};
interface Mcp {
  readonly status: number;
  readonly body: string;
  readonly rpc: Fields;
  readonly result: Fields;
  readonly structured: Fields;
  readonly text: string;
  readonly ms: number;
}
/** One stateless MCP call. Through the gateway (default), the gateway adds the bearer token; direct calls send it. */
const mcp = async (
  method: string,
  params: Fields,
  options: {url?: string; name?: string; requestId?: string; timeoutMs?: number} = {},
): Promise<Mcp> => {
  const direct = options.url !== undefined;
  const begin = Date.now();
  const response = await http(`${options.url ?? GATEWAY}/mcp`, {
    body: JSON.stringify({id: 1, jsonrpc: '2.0', method, params: {...params, _meta: STATELESS_META}}),
    headers: {
      accept: 'application/json, text/event-stream',
      'content-type': 'application/json',
      'mcp-method': method,
      'mcp-protocol-version': '2026-07-28',
      'user-agent': USER_AGENT,
      ...(options.name === undefined ? {} : {'mcp-name': options.name}),
      ...(options.requestId === undefined ? {} : {'x-request-id': options.requestId}),
      ...(direct ? {authorization: `Bearer ${bearer}`, 'x-forwarded-user-agent': USER_AGENT} : {}),
    },
    method: 'POST',
    timeoutMs: options.timeoutMs ?? 75_000,
  });
  let rpc: Fields = {};
  try {
    rpc = jsonRpc(response.body);
  } catch {
    rpc = {};
  }
  const result = (rpc.result ?? {}) as Fields;
  return {
    body: response.body,
    ms: Date.now() - begin,
    result,
    rpc,
    status: response.status,
    structured: (result.structuredContent ?? {}) as Fields,
    text: JSON.stringify(result.content ?? rpc.error ?? response.body),
  };
};
const tool = (name: string, args: Fields, options: Parameters<typeof mcp>[2] = {}) =>
  mcp('tools/call', {arguments: args, name}, {...options, name});

const metricsOf = async (base: string) =>
  (await http(`${base}/metrics`, {headers: {authorization: `Bearer ${bearer}`}})).body;
const metricValue = (text: string, name: string, labels = '') => {
  const line = text
    .split('\n')
    .find(entry => entry.startsWith(name) && (labels === '' || entry.includes(labels)) && !entry.startsWith('#'));
  return line === undefined ? undefined : Number(line.split(' ').at(-1));
};
const shareHealth = async (base: string) => {
  const response = await http(`${base}/healthz/shares`, {headers: {authorization: `Bearer ${bearer}`}});
  return JSON.parse(response.body) as Fields;
};
const healthOf = (health: Fields, share: string) => {
  const shares = (health.shares ?? []) as Fields[];
  return shares.find(entry => entry.share === share || entry.id === share) ?? {};
};
const waitReady = (base: string, timeoutMs = 240_000) =>
  eventually(
    `${base}/readyz`,
    async () => ((await http(`${base}/readyz`)).status === 200 ? true : undefined),
    timeoutMs,
  );

let s3: S3Client;
const objectKeys = async (prefix: string) => {
  const keys: string[] = [];
  let token: string | undefined;
  do {
    const page = await s3.list({prefix: `${BUCKET_PREFIX}${prefix}`, ...(token ? {continuationToken: token} : {})});
    for (const entry of page.contents ?? []) keys.push(entry.key);
    token = page.isTruncated ? page.nextContinuationToken : undefined;
  } while (token);
  return keys;
};
const latestSnapshotSequence = async () => {
  const manifests = (await objectKeys('snapshots/')).filter(key => key.endsWith('.json'));
  const sequences = await Promise.all(
    manifests.map(async key => Number((JSON.parse(await s3.file(key).text()) as Fields).sequence ?? -1)),
  );
  return sequences.length === 0 ? -1 : Math.max(...sequences);
};

/** A file on `main` of a bare repository of the git server; it fails when the file is not there. */
const remoteFile = (repo: string, path: string) =>
  onGitServer(`git -C /srv/git/${repo}-memory.git show 'main:${path}'`);
const writeStatus = async (operationId: string, options: Parameters<typeof mcp>[2] = {}) =>
  (await tool('memory_write_status', {operationId}, options)).structured;
const waitPushed = (operationId: string, timeoutMs = 90_000, options: Parameters<typeof mcp>[2] = {}) =>
  eventually(
    `push of ${operationId}`,
    async () => ((await writeStatus(operationId, options)).state === 'pushed' ? true : undefined),
    timeoutMs,
    2000,
  );

// ---------------------------------------------------------------------------------------------------------------
// Setup.

const archive = async () => {
  const arch = (await must(['docker', 'info', '--format', '{{.Architecture}}'])).trim();
  const name = `threadnote-linux-${arch === 'aarch64' || arch === 'arm64' ? 'arm64' : 'x64'}.tar.gz`;
  const sha = (await Bun.file(join(releaseDir, `${name}.sha256`)).text()).split(' ')[0] ?? '';
  return {name, sha};
};
const buildImage = async () => {
  const {sha} = await archive();
  /** An image build from the local release archive with this release checksum. */
  const build = (releaseSha: string, tag?: string) =>
    run(
      [
        'docker',
        'build',
        '--progress=plain',
        '-f',
        'deploy/team-memory/Dockerfile',
        '--build-context',
        `local-release=${releaseDir}`,
        '--build-arg',
        `THREADNOTE_VERSION=${VERSION}`,
        '--build-arg',
        `THREADNOTE_RELEASE_SHA256=${releaseSha}`,
        '--build-arg',
        'THREADNOTE_GIT_APP_SLUG=threadnote-replica',
        '--build-arg',
        'THREADNOTE_GIT_APP_ID=1',
        ...(tag === undefined ? [] : ['-t', tag]),
        '.',
      ],
      {cwd: root, timeoutMs: 1_200_000},
    );
  await scenario('image-build', 'Deployment; Upgrades (binary and model, checksums verified)', async () => {
    const built = await build(sha, 'threadnote-team-memory:replica');
    check(built.code === 0, `image build failed: ${built.err.slice(-2000)}`);
    const wrong = await build('0'.repeat(64));
    const refused = wrong.code !== 0 && /FAILED|did NOT match/u.test(wrong.err + wrong.out);
    const id = (await must(['docker', 'run', '--rm', '--entrypoint', 'id', 'threadnote-team-memory:replica'])).trim();
    const gitconfig = await must([
      'docker',
      'run',
      '--rm',
      '--entrypoint',
      'git',
      'threadnote-team-memory:replica',
      'config',
      '--system',
      'user.email',
    ]);
    check(refused, 'a wrong release checksum was not refused');
    check(id.startsWith('uid=10001'), `image user is ${id}`);
    check(gitconfig.trim() === '1+threadnote-replica[bot]@users.noreply.github.com', `bot email ${gitconfig}`);
    return `built from the local release archive (sha256 ${sha.slice(0, 12)}); model check passed; wrong sha256 refused; ${id.split(' ')[0]}; bot email ${gitconfig.trim()}`;
  });
};

const upShape = async (shape: 'single' | 'scaled') => {
  await compose(['down', '-v', '--remove-orphans'], {timeoutMs: 180_000});
  composeEnv =
    shape === 'single'
      ? {GATEWAY_UPSTREAMS: 'server writer:8080 resolve;'}
      : {GATEWAY_UPSTREAMS: 'server reader-a:8080 resolve; server reader-b:8080 resolve;'};
  await must(['docker', 'compose', 'build', 'init'], {timeoutMs: 600_000});
  const services =
    shape === 'single'
      ? ['writer', 'gateway', 'prometheus']
      : ['writer', 'reader-a', 'reader-b', 'gateway', 'prometheus'];
  await composeMust(['up', '-d', ...services], {timeoutMs: 600_000});
  bearer = (await composeMust(['exec', '-T', 'writer', 'cat', '/var/run/secrets/threadnote/bearer/token'])).trim();
  // The gateway resolves its upstreams again every 2 seconds; wait until it reaches a pod.
  await eventually(
    'the gateway to reach the server',
    async () => ((await mcp('tools/list', {})).status === 200 ? true : undefined),
    300_000,
    2000,
  );
  s3 = new S3Client({
    accessKeyId: 'replica-access-key',
    bucket: 'threadnote-team-memory',
    endpoint: await portOf('s3', 8333),
    region: 'us-east-1',
    secretAccessKey: 'replica-secret-key',
  });
};

// ---------------------------------------------------------------------------------------------------------------
// Single server: one `all` pod behind the gateway.

const single = async () => {
  await upShape('single');
  let writer = await portOf('writer', 8080);
  const project = 'threadnote';
  const topic = `replica-smoke-${RUN}`;
  let receipt: Fields = {};

  await scenario('single-health', 'Observability; single-server readiness (guide: Health and alerts)', async () => {
    await eventually(
      '/healthz',
      async () => ((await http(`${writer}/healthz`)).status === 200 ? true : undefined),
      120_000,
    );
    await waitReady(writer);
    const anonymous = await http(`${writer}/healthz/shares`);
    const health = await eventually('both shares served', async () => {
      const value = await shareHealth(writer);
      return ['threadnote', 'platform'].every(
        share => healthOf(value, share).state === 'healthy' || healthOf(value, share).health === 'healthy',
      )
        ? value
        : undefined;
    });
    check(anonymous.status === 401, `/healthz/shares without a token answered ${anonymous.status}`);
    const teams = await composeMust(['exec', '-T', 'writer', 'cat', '/var/lib/threadnote/share/teams.json']);
    check(teams.includes('"platform"') && teams.includes('"threadnote"'), 'teams.json misses a share');
    return `/healthz 200, /readyz 200, /healthz/shares 401 without token, both shares healthy: ${JSON.stringify(health).slice(0, 200)}`;
  });

  await scenario(
    'single-tools-list',
    'Request context; Agent guidance (tool descriptions carry the contract)',
    async () => {
      const listed = await mcp('tools/list', {});
      const names = ((listed.result.tools ?? []) as Fields[]).map(entry => String(entry.name)).sort();
      const expected = ['list_context', 'memory_write_status', 'read_context', 'recall_context', 'remember_context'];
      check(JSON.stringify(names) === JSON.stringify(expected), `tools ${names.join(',')}`);
      const recall = ((listed.result.tools ?? []) as Fields[]).find(entry => entry.name === 'recall_context');
      check(String(recall?.description).includes('recall-at-start'), 'recall description lacks the contract');
      check(
        listed.body.includes('minSequence') && listed.body.includes('expectedContentHash'),
        'schemas lack minSequence or expectedContentHash',
      );
      return `stateless tools/list through the gateway: ${names.join(', ')}; contract markers and minSequence/expectedContentHash present`;
    },
  );

  await scenario(
    'single-2025-session',
    'Protocol and replicas (the single server accepts 2025 sessions with a cap)',
    async () => {
      const response = await http(`${GATEWAY}/mcp`, {
        body: JSON.stringify({
          id: 1,
          jsonrpc: '2.0',
          method: 'initialize',
          params: {capabilities: {}, clientInfo: {name: 'legacy', version: '1'}, protocolVersion: '2025-06-18'},
        }),
        headers: {accept: 'application/json, text/event-stream', 'content-type': 'application/json'},
        method: 'POST',
      });
      const session = response.headers.get('mcp-session-id');
      check(response.status === 200 && session, `2025 initialize answered ${response.status} without a session`);
      return `the single server accepts a 2025 initialize: 200 with mcp-session-id`;
    },
  );

  await scenario('single-recall-read-list', 'Recall; Consistency (single server)', async () => {
    const recall = await eventually(
      'recall of the seeded memory',
      async () => {
        const value = await tool('recall_context', {project, query: 'release train Thursday'});
        return value.text.includes('release-train') ? value : undefined;
      },
      120_000,
      3000,
    );
    const uri = 'threadnote://user/team-memory/memories/shared/threadnote/durable/projects/threadnote/release-train.md';
    const read = await tool('read_context', {responseFormat: 'dual', uri});
    check(read.text.includes('every Thursday at noon'), `read: ${read.text.slice(0, 200)}`);
    check(typeof read.structured.contentHash === 'string', 'read has no contentHash');
    const list = await tool('list_context', {
      uri: 'threadnote://user/team-memory/memories/shared/platform',
      recursive: true,
    });
    check(list.text.includes('deploy-window'), `list: ${list.text.slice(0, 200)}`);
    return `recall found release-train (${recall.ms} ms); read has the seeded body and contentHash; list shows platform/deploy-window`;
  });

  const requestId = `replica-request-${RUN}`;
  await scenario(
    'single-remember-receipt-push-author',
    'Durable write; Current limits (bot author, unverified client)',
    async () => {
      const write = await tool(
        'remember_context',
        {kind: 'durable', project, share: 'threadnote', text: `The replica smoke ${RUN} wrote this memory.`, topic},
        {requestId},
      );
      receipt = write.structured;
      check(
        typeof receipt.sequence === 'number' && typeof receipt.operationId === 'string',
        `receipt ${JSON.stringify(receipt)}`,
      );
      check(
        receipt.pushState === 'pending' || receipt.pushState === 'pushed',
        `pushState ${String(receipt.pushState)}`,
      );
      await waitPushed(String(receipt.operationId));
      const author = await onGitServer(
        `git -C /srv/git/threadnote-memory.git log -1 --format='%an <%ae>|%cn <%ce>' main -- durable/projects/${project}/${topic}.md`,
      );
      const body = await remoteFile('threadnote', `durable/projects/${project}/${topic}.md`);
      check(author.trim() === `${BOT}|${BOT}`, `author ${author}`);
      check(
        body.includes(`unverified:${USER_AGENT}`),
        'source_agent_client is not the unverified forwarded user agent',
      );
      return `receipt seq ${receipt.sequence} op ${receipt.operationId} ${receipt.pushState} in ${write.ms} ms -> pushed; author and committer ${BOT}; source_agent_client unverified:${USER_AGENT}`;
    },
  );

  await scenario(
    'single-request-log',
    'Observability (one structured request log line per MCP call on stdout)',
    async () => {
      const logs = await composeMust(['logs', '--no-color', '--no-log-prefix', 'writer']);
      const entries = logs.split('\n').flatMap(line => {
        try {
          const parsed: unknown = JSON.parse(line);
          return typeof parsed === 'object' && parsed !== null && (parsed as Fields).event === 'mcp-request'
            ? [parsed as Fields]
            : [];
        } catch {
          return [];
        }
      });
      const entry = entries.find(candidate => candidate.requestId === requestId);
      check(entry !== undefined, `no request log line carries the gateway x-request-id (${entries.length} lines)`);
      check(
        entry?.tool === 'remember_context' &&
          entry.method === 'tools/call' &&
          entry.outcome === 'ok' &&
          entry.role === 'all' &&
          entry.sequence === receipt.sequence &&
          typeof entry.durationMs === 'number',
        `request log line ${JSON.stringify(entry)}`,
      );
      check(
        (entry?.caller as Fields | undefined)?.client === `unverified:${USER_AGENT}`,
        `caller ${JSON.stringify(entry?.caller)}`,
      );
      check(!logs.includes(`The replica smoke ${RUN} wrote this memory.`), 'the server log holds memory content');
      check(bearer === '' || !logs.includes(bearer), 'the server log holds the bearer token');
      return `${entries.length} request log lines; the write has ${JSON.stringify(entry)}; no memory text or token`;
    },
  );

  await scenario('single-write-routing', 'Write routing', async () => {
    const existing = await tool('remember_context', {
      kind: 'durable',
      project: 'payments',
      text: 'Payments freezes deploys on public holidays.',
      topic: `holidays-${RUN}`,
    });
    const fresh = await tool('remember_context', {
      kind: 'durable',
      project: `new-${RUN}`,
      text: 'A memory of a new project.',
      topic: 'first',
    });
    check(existing.structured.share === 'platform', `existing project went to ${String(existing.structured.share)}`);
    check(
      /platform/u.test(fresh.text) && /threadnote/u.test(fresh.text) && fresh.structured.memoryUri === undefined,
      `new project: ${fresh.text.slice(0, 300)}`,
    );
    return `existing project payments routed to platform; new project rejected with the share list: ${fresh.text.slice(0, 160)}`;
  });

  await scenario('single-retry-no-duplicate', 'Concurrent updates (same content hash: no new commit)', async () => {
    const before = await onGitServer('git -C /srv/git/threadnote-memory.git rev-list --count main');
    check(typeof receipt.sequence === 'number', 'no receipt from the earlier write');
    const again = await tool('remember_context', {
      kind: 'durable',
      project,
      share: 'threadnote',
      text: `The replica smoke ${RUN} wrote this memory.`,
      topic,
    });
    await sleep(4000);
    const after = await onGitServer('git -C /srv/git/threadnote-memory.git rev-list --count main');
    check(
      again.structured.sequence === receipt.sequence,
      `retry sequence ${String(again.structured.sequence)} != ${String(receipt.sequence)}`,
    );
    check(before.trim() === after.trim(), `commits ${before.trim()} -> ${after.trim()}`);
    return `retry returned the original sequence ${String(receipt.sequence)}; remote commit count stayed ${after.trim()}`;
  });

  await scenario('single-concurrent-conflict', 'Concurrent updates (memory-conflict)', async () => {
    const uri = String(receipt.memoryUri);
    const hash = String((await tool('read_context', {responseFormat: 'dual', uri})).structured.contentHash);
    const writes = await Promise.all(
      ['A', 'B'].map(agent =>
        tool('remember_context', {
          expectedContentHash: hash,
          kind: 'durable',
          project,
          replaceUri: uri,
          share: 'threadnote',
          text: `Agent ${agent} rewrote the smoke memory.`,
          topic,
        }),
      ),
    );
    const conflicts = writes.filter(write => write.structured.failureCode === 'memory-conflict');
    const wins = writes.filter(
      write => write.structured.failureCode === undefined && typeof write.structured.sequence === 'number',
    );
    check(
      conflicts.length === 1 && wins.length === 1,
      `outcomes ${writes.map(write => String(write.structured.failureCode ?? write.structured.sequence)).join(',')}`,
    );
    const conflict = conflicts[0]!.structured;
    check(
      typeof conflict.contentHash === 'string' && typeof conflict.sequence === 'number',
      'conflict lacks contentHash or sequence',
    );
    const absent = await tool('remember_context', {
      expectedContentHash: 'absent',
      kind: 'durable',
      project,
      share: 'threadnote',
      text: 'Another create.',
      topic,
    });
    check(
      absent.structured.failureCode === 'memory-conflict',
      `absent on an existing topic: ${absent.text.slice(0, 200)}`,
    );
    receipt = {...receipt, ...wins[0]!.structured};
    return `two parallel updates with one expectedContentHash: one receipt (seq ${String(wins[0]!.structured.sequence)}), one memory-conflict with the current hash and seq ${String(conflict.sequence)}; 'absent' on an existing topic also conflicts`;
  });

  await scenario(
    'single-recall-in-time',
    'Consistency (single server: recall sees a new memory after the batch index update)',
    async () => {
      const begin = Date.now();
      const write = await tool('remember_context', {
        kind: 'durable',
        project,
        share: 'threadnote',
        text: 'Zebra crossings are painted every spring by the facilities team.',
        topic: `zebra-${RUN}`,
      });
      const found = await eventually(
        'recall of the new memory',
        async () => {
          const value = await tool('recall_context', {
            minSequence: write.structured.sequence,
            project,
            query: 'zebra crossings painted spring',
          });
          return value.text.includes(`zebra-${RUN}`) ? value : undefined;
        },
        60_000,
        1000,
      );
      return `recall with minSequence found the new memory ${Date.now() - begin} ms after the write (last call ${found.ms} ms)`;
    },
  );

  await scenario(
    'single-change-feed-snapshot',
    'Snapshots; Storage (change feed and snapshot in the object store)',
    async () => {
      const feed = await eventually(
        'a change-feed record',
        async () => {
          const keys = await objectKeys('feed/');
          return keys.length > 0 ? keys : undefined;
        },
        30_000,
      );
      const snapshot = await eventually(
        'a snapshot at or after the smoke write',
        async () => {
          const sequence = await latestSnapshotSequence();
          return sequence >= Number(receipt.sequence) ? sequence : undefined;
        },
        150_000,
        5000,
      );
      const parts = await objectKeys('parts/');
      return `${feed.length} feed records (${feed.at(-1)}), snapshot sequence ${snapshot}, ${parts.length} content-addressed parts`;
    },
  );

  await scenario('single-laptop-publish-notification', 'Freshness (publish notification)', async () => {
    const path = `durable/projects/${project}/laptop-${RUN}.md`;
    await onGitServer(
      `w=$(mktemp -d); git clone -q /srv/git/threadnote-memory.git "$w"; mkdir -p "$w/durable/projects/${project}"; ` +
        `printf 'MEMORY\\nkind: durable\\nstatus: active\\nproject: ${project}\\ntopic: laptop-${RUN}\\nmemory_id: tn_laptop_${RUN}\\n\\nA laptop published the observatory schedule.\\n' > "$w/${path}"; ` +
        `git -C "$w" add -A; git -C "$w" -c user.name=laptop -c user.email=laptop@example.invalid commit -q -m 'laptop publish'; git -C "$w" push -q origin HEAD:main; rm -r "$w"`,
    );
    const notify = await http(`${writer}/notifications/share-published`, {
      body: JSON.stringify({share: 'threadnote'}),
      method: 'POST',
    });
    check(notify.status === 202, `notification answered ${notify.status}`);
    const uri = `threadnote://user/team-memory/memories/shared/threadnote/${path}`;
    const begin = Date.now();
    await eventually(
      'the laptop memory on the server',
      async () => ((await tool('read_context', {uri})).text.includes('observatory schedule') ? true : undefined),
      60_000,
    );
    return `laptop push + POST /notifications/share-published (202): read_context served it after ${Date.now() - begin} ms`;
  });

  await scenario(
    'single-push-transient-and-rebase-conflict',
    'Push failures and crash recovery (network error -> degraded; rebase conflict -> conflict flow)',
    async () => {
      const path = `durable/projects/${project}/${topic}.md`;
      await composeMust(['stop', 'gitserver']);
      const write = await tool('remember_context', {
        kind: 'durable',
        project,
        replaceUri: receipt.memoryUri,
        share: 'threadnote',
        text: `The server version ${RUN} while Git is down.`,
        topic,
      });
      check(typeof write.structured.sequence === 'number', `write while Git is down: ${write.text.slice(0, 200)}`);
      const degraded = await eventually(
        'share degraded',
        async () => {
          const value = healthOf(await shareHealth(writer), 'threadnote');
          return JSON.stringify(value).includes('degraded') ? value : undefined;
        },
        60_000,
        2000,
      );
      const metrics = await metricsOf(writer);
      const degradedGauge = metricValue(metrics, 'threadnote_share_degraded', 'share="threadnote"');
      // A laptop pushes an edit of the same memory file meanwhile.
      await asOperator(
        `w=$(mktemp -d); git clone -q /srv/git/threadnote-memory.git "$w"; ` +
          // Like a laptop edit: the memory identity in the header stays, only the body changes.
          `sed -i 's/rewrote the smoke memory/edited the smoke memory on a laptop/' "$w/${path}"; ` +
          `git -C "$w" -c user.name=laptop -c user.email=laptop@example.invalid commit -qam 'laptop edit'; git -C "$w" push -q origin HEAD:main; rm -r "$w"; chown -R 2000:2000 /srv/git`,
      );
      await composeMust(['start', 'gitserver']);
      const healthy = await eventually(
        'share healthy again',
        async () => {
          const value = healthOf(await shareHealth(writer), 'threadnote');
          return JSON.stringify(value).includes('healthy') ? value : undefined;
        },
        240_000,
        3000,
      );
      const status = await writeStatus(String(write.structured.operationId));
      const after = await metricsOf(writer);
      const conflicts = metricValue(after, 'threadnote_share_rebase_conflicts_total', 'share="threadnote"') ?? 0;
      const listed = await compose(['exec', '-T', 'writer', 'threadnote', 'serve', 'admin', 'conflicts', 'threadnote']);
      check(degradedGauge === 1, `threadnote_share_degraded was ${String(degradedGauge)}`);
      check(status.state === 'conflict', `write status after the rebase: ${JSON.stringify(status)}`);
      check(conflicts >= 1, `rebase conflict counter ${conflicts}`);
      check(listed.code === 0 && listed.out.includes(topic), `admin conflicts: ${listed.out || listed.err}`);
      return `Git down: write accepted (seq ${String(write.structured.sequence)}), share ${JSON.stringify(degraded).slice(0, 80)}, degraded gauge 1; laptop edited the same file; after Git returned: ${JSON.stringify(healthy).slice(0, 60)}, op state ${String(status.state)}, rebase_conflicts_total ${conflicts}, admin conflicts lists it`;
    },
  );

  await scenario('single-push-rebase-clean', 'Push failures (non-fast-forward: fetch, rebase, push)', async () => {
    await onGitServer(
      `w=$(mktemp -d); git clone -q /srv/git/threadnote-memory.git "$w"; mkdir -p "$w/durable/projects/${project}"; ` +
        `printf 'MEMORY\\nkind: durable\\nstatus: active\\nproject: ${project}\\ntopic: other-${RUN}\\n\\nAnother laptop memory.\\n' > "$w/durable/projects/${project}/other-${RUN}.md"; ` +
        `git -C "$w" add -A; git -C "$w" -c user.name=laptop -c user.email=laptop@example.invalid commit -q -m 'laptop other'; git -C "$w" push -q origin HEAD:main; rm -r "$w"`,
    );
    const write = await tool('remember_context', {
      kind: 'durable',
      project,
      share: 'threadnote',
      text: 'The rebase smoke memory.',
      topic: `rebase-${RUN}`,
    });
    await waitPushed(String(write.structured.operationId));
    // Each read fails when its file is missing on the remote.
    await remoteFile('threadnote', `durable/projects/${project}/rebase-${RUN}.md`);
    await remoteFile('threadnote', `durable/projects/${project}/other-${RUN}.md`);
    return 'a laptop push made the server push non-fast-forward; the writer rebased and pushed; both files are on main';
  });

  await scenario(
    'single-push-permanent-stuck-retry',
    'Push failures (permanent error -> stuck; operator retry-share)',
    async () => {
      await asOperator(
        'cp /run/replica/gitkeys/authorized_keys /run/replica/gitkeys/authorized_keys.saved; : > /run/replica/gitkeys/authorized_keys',
      );
      const write = await tool('remember_context', {
        kind: 'durable',
        project,
        share: 'threadnote',
        text: 'Written while the App lost access.',
        topic: `stuck-${RUN}`,
      });
      const stuck = await eventually(
        'share stuck',
        async () => {
          const value = healthOf(await shareHealth(writer), 'threadnote');
          return JSON.stringify(value).includes('stuck') ? value : undefined;
        },
        90_000,
        2000,
      );
      const rejected = await tool('remember_context', {
        kind: 'durable',
        project,
        share: 'threadnote',
        text: 'Rejected while stuck.',
        topic: `stuck-2-${RUN}`,
      });
      const read = await tool('read_context', {uri: write.structured.memoryUri});
      const stuckGauge = metricValue(await metricsOf(writer), 'threadnote_share_stuck', 'share="threadnote"');
      await asOperator('mv /run/replica/gitkeys/authorized_keys.saved /run/replica/gitkeys/authorized_keys');
      const retry = await compose([
        'exec',
        '-T',
        'writer',
        'threadnote',
        'serve',
        'admin',
        'retry-share',
        'threadnote',
      ]);
      await waitPushed(String(write.structured.operationId), 90_000);
      const health = healthOf(await shareHealth(writer), 'threadnote');
      check(
        rejected.structured.failureCode === 'share-stuck' || rejected.text.includes('share-stuck'),
        `write while stuck: ${rejected.text.slice(0, 200)}`,
      );
      check(read.text.includes('the App lost access'), 'reads stopped while stuck');
      check(stuckGauge === 1, `threadnote_share_stuck ${String(stuckGauge)}`);
      check(retry.code === 0, `retry-share: ${retry.err || retry.out}`);
      check(JSON.stringify(health).includes('healthy'), `health after retry ${JSON.stringify(health)}`);
      return `publickey denied -> ${JSON.stringify(stuck).slice(0, 90)}; new write share-stuck; reads continue; stuck gauge 1; key restored + admin retry-share -> pushed, healthy`;
    },
  );

  await scenario(
    'single-token-file-rotation',
    'Git access (token file read on each Git call, no restart)',
    async () => {
      const fill = (host: string) =>
        compose(['exec', '-T', 'writer', 'git', 'credential', 'fill'], {input: `protocol=https\nhost=${host}\n\n`});
      const first = await fill('github.com');
      const ageBefore = metricValue(await metricsOf(writer), 'threadnote_git_token_file_age_seconds');
      await sleep(3000);
      // Like the kubelet: write the new secret next to the old one and swap it in with one rename.
      await asOperator(
        'printf "rotated-%s" "$(date +%s)" > /run/replica/git-token/.token.new; chown 10001:10001 /run/replica/git-token/.token.new; chmod 0400 /run/replica/git-token/.token.new; mv /run/replica/git-token/.token.new /run/replica/git-token/token',
      );
      const second = await fill('github.com');
      const other = await fill('gitlab.example.com');
      const ageAfter = metricValue(await metricsOf(writer), 'threadnote_git_token_file_age_seconds');
      const password = (text: string) => /password=(.*)/u.exec(text)?.[1];
      check(
        password(first.out) !== undefined &&
          password(second.out)?.startsWith('rotated-') &&
          password(first.out) !== password(second.out),
        'the helper did not return the rotated token',
      );
      check(password(other.out) === undefined, 'the helper answered another host');
      check(
        ageBefore !== undefined && ageAfter !== undefined && ageAfter < ageBefore,
        `token age ${String(ageBefore)} -> ${String(ageAfter)}`,
      );
      return `git credential fill for https://github.com returned the old then the rotated token without a restart; another host got no password; token file age ${ageBefore} s -> ${ageAfter} s`;
    },
  );

  await scenario('single-metrics-alerts-prometheus', 'Observability (metrics, alert rules, privacy)', async () => {
    const anonymous = await http(`${writer}/metrics`);
    const metrics = await metricsOf(writer);
    const rules = await Bun.file(join(here, '..', 'alerts.yaml')).text();
    const names = [...new Set([...rules.matchAll(/\b(threadnote_[a-z0-9_]+)/gu)].map(match => match[1]!))];
    const missing = names.filter(name => !metrics.includes(name) && name !== 'threadnote_reader_follow_failures_total');
    const promtool = await run([
      'docker',
      'run',
      '--rm',
      '--entrypoint',
      'promtool',
      '-v',
      `${join(here, '..', 'alerts.yaml')}:/alerts.yaml:ro`,
      'prom/prometheus:v3.4.1',
      'check',
      'rules',
      '/alerts.yaml',
    ]);
    const loaded = JSON.parse((await http(`${PROMETHEUS}/api/v1/rules`)).body) as {
      data: {groups: {rules: unknown[]}[]};
    };
    const ruleCount = loaded.data.groups.reduce((sum, group) => sum + group.rules.length, 0);
    const up = await eventually(
      'writer target up',
      async () => {
        const targets = JSON.parse((await http(`${PROMETHEUS}/api/v1/targets`)).body) as {
          data: {activeTargets: Fields[]};
        };
        const target = targets.data.activeTargets.find(
          entry => (entry.labels as Fields).job === 'threadnote-team-memory-writer',
        );
        return target?.health === 'up' ? target : undefined;
      },
      60_000,
      2000,
    );
    const leaks = ['threadnote://', topic, `zebra-${RUN}`, 'release train'].filter(value => metrics.includes(value));
    check(anonymous.status === 401, `/metrics without a token answered ${anonymous.status}`);
    check(missing.length === 0, `alert metrics missing on /metrics: ${missing.join(',')}`);
    check(promtool.code === 0, `promtool: ${promtool.out}${promtool.err}`);
    check(ruleCount === 7, `Prometheus loaded ${ruleCount} rules`);
    check(leaks.length === 0, `metrics carry ${leaks.join(',')}`);
    return `/metrics 401 without token; ${names.length} alert metric names present (reader follow counter on readers); promtool SUCCESS; Prometheus loaded ${ruleCount} rules and scrapes the writer (${String(up.health)}); no URI, project or memory text in labels`;
  });

  await scenario(
    'single-handoff-scope',
    'Handoffs (recall returns a handoff only for its project and branch)',
    async () => {
      const branch = `feature-${RUN}`;
      const saved = await tool('remember_context', {
        kind: 'handoff',
        project,
        text: `Handoff of branch ${branch}: next step is the kiwi migration.`,
        topic: branch,
      });
      check(
        saved.structured.memoryUri !== undefined || saved.text.includes('handoff'),
        `handoff write: ${saved.text.slice(0, 200)}`,
      );
      const plain = await tool('recall_context', {project, query: 'kiwi migration next step'});
      const scoped = await eventually(
        'scoped handoff recall',
        async () => {
          const value = await tool('recall_context', {
            handoffScope: branch,
            project,
            query: 'kiwi migration next step',
          });
          return value.text.includes('handoff') && value.text.includes(branch) ? value : undefined;
        },
        60_000,
        2000,
      );
      check(!plain.text.includes(branch), 'an unscoped recall returned the handoff');
      receipt = {...receipt, handoffUri: saved.structured.memoryUri};
      return `handoff stored; unscoped recall hides it; recall with handoffScope=${branch} returns it (${scoped.ms} ms)`;
    },
  );

  await scenario(
    'single-pod-crash-unpushed',
    'Push failures and crash recovery (pod crash loses no acknowledged write)',
    async () => {
      await composeMust(['stop', 'gitserver']);
      const write = await tool('remember_context', {
        kind: 'durable',
        project,
        share: 'threadnote',
        text: 'Acknowledged just before the crash.',
        topic: `crash-${RUN}`,
      });
      check(typeof write.structured.sequence === 'number', `write: ${write.text.slice(0, 200)}`);
      await composeMust(['kill', '-s', 'SIGKILL', 'writer']);
      await composeMust(['start', 'gitserver']);
      await composeMust(['start', 'writer']);
      writer = await portOf('writer', 8080);
      await waitReady(writer);
      const landed = await eventually(
        'crash write on the remote',
        () => remoteFile('threadnote', `durable/projects/${project}/crash-${RUN}.md`),
        180_000,
        3000,
      );
      return `SIGKILL with the commit unpushed; after restart the writer pushed it (${landed.includes('before the crash') ? 'body matches' : 'body differs'})`;
    },
  );

  await scenario(
    'single-restart-unavailable-then-ok',
    'Upgrades (single server Recreate: tools fail during the restart, then succeed)',
    async () => {
      await composeMust(['stop', 'writer']);
      const during = await tool('recall_context', {project, query: 'release train'});
      await composeMust(['start', 'writer']);
      writer = await portOf('writer', 8080);
      await waitReady(writer);
      const after = await eventually(
        'a recall after the restart',
        async () => {
          const value = await tool('recall_context', {project, query: 'release train'});
          return value.status === 200 && value.text.includes('release-train') ? value : undefined;
        },
        120_000,
        2000,
      );
      check(during.status >= 500, `a call during the restart answered ${during.status}`);
      return `during the restart the gateway answered ${during.status}; after /readyz the recall works (${after.ms} ms)`;
    },
  );

  await scenario(
    'single-volume-loss-recovery',
    'Storage; Push failures and crash recovery (writer volume loss)',
    async () => {
      // An acknowledged write that only the change feed holds: Git is down, so it is not pushed before the loss.
      await composeMust(['stop', 'gitserver']);
      const lost = await tool('remember_context', {
        kind: 'durable',
        project,
        share: 'threadnote',
        text: 'Only the change feed holds this write.',
        topic: `feed-only-${RUN}`,
      });
      await eventually(
        'the feed record of the write',
        async () => {
          const keys = await objectKeys('feed/');
          return keys.length > 0 &&
            (await Promise.all(keys.slice(-5).map(key => s3.file(key).text()))).some(text =>
              text.includes(`feed-only-${RUN}`),
            )
            ? true
            : undefined;
        },
        30_000,
      );
      await composeMust(['rm', '-s', '-f', 'writer']);
      await must(['docker', 'volume', 'rm', 'threadnote-team-memory-replica_writer-data']);
      await composeMust(['start', 'gitserver']);
      await composeMust(['up', '-d', '--no-deps', 'writer']);
      writer = await portOf('writer', 8080);
      await waitReady(writer, 300_000);
      const handoff = await tool('read_context', {uri: receipt.handoffUri});
      const durable = await tool('read_context', {uri: receipt.memoryUri});
      const pushed = await eventually(
        'the feed-only write in Git',
        () => remoteFile('threadnote', `durable/projects/${project}/feed-only-${RUN}.md`),
        240_000,
        3000,
      );
      const pending = await eventually(
        'pendingRestores 0',
        async () => {
          const health = await shareHealth(writer);
          return Number(health.pendingRestores ?? 0) === 0 ? health : undefined;
        },
        120_000,
        3000,
      );
      check(handoff.text.includes('kiwi migration'), `handoff after recovery: ${handoff.text.slice(0, 200)}`);
      check(durable.status === 200 && !durable.text.includes('not found'), 'durable read after recovery failed');
      return `volume deleted; the writer restored from the snapshot and the feed: handoff back, durable memory readable, the feed-only write committed and pushed (${pushed.length} bytes), pendingRestores ${String(pending.pendingRestores ?? 0)}`;
    },
  );
};

// ---------------------------------------------------------------------------------------------------------------
// Scaled deployment: one writer, two readers behind the gateway, a third reader later.

const scaled = async () => {
  await upShape('scaled');
  let writer = await portOf('writer', 8080);
  const project = 'threadnote';
  let readerA = await portOf('reader-a', 8080);
  const readerB = await portOf('reader-b', 8080);

  await scenario(
    'scaled-readers-ready',
    'Scaling (scaled deployment); Snapshots (reader starts from the newest snapshot)',
    async () => {
      await waitReady(writer);
      const starting = await http(`${readerA}/readyz`);
      await waitReady(readerA, 300_000);
      await waitReady(readerB, 300_000);
      // S-NEW-READER: the writer publishes a start snapshot before any write, so a new reader has the share clone.
      const snapshot = await eventually(
        'the start snapshot before any write',
        async () => {
          const value = await latestSnapshotSequence();
          return value >= 0 ? value : undefined;
        },
        150_000,
        2000,
      );
      await composeMust(['up', '-d', '--no-deps', 'reader-c']);
      const readerC = await portOf('reader-c', 8080);
      await waitReady(readerC, 300_000);
      const recall = await tool('recall_context', {project, query: 'release train Thursday'}, {url: readerC});
      check(recall.text.includes('release-train'), `reader C recall before any write: ${recall.text.slice(0, 200)}`);
      await composeMust(['rm', '-s', '-f', 'reader-c']);
      return `writer ready; reader /readyz first ${starting.status} (${starting.body.slice(0, 60)}), then both readers 200; start snapshot ${snapshot} before any write, and a new reader recalls the seeded memory from it`;
    },
  );

  await scenario('scaled-2025-refused', 'Protocol and replicas (readers accept only 2026-07-28)', async () => {
    const response = await http(`${GATEWAY}/mcp`, {
      body: JSON.stringify({
        id: 1,
        jsonrpc: '2.0',
        method: 'initialize',
        params: {capabilities: {}, clientInfo: {name: 'legacy', version: '1'}, protocolVersion: '2025-06-18'},
      }),
      headers: {accept: 'application/json, text/event-stream', 'content-type': 'application/json'},
      method: 'POST',
    });
    const listed = await mcp('tools/list', {});
    check(
      response.status === 400 && response.body.includes('unsupported-protocol-version'),
      `2025 initialize answered ${response.status}`,
    );
    check(((listed.result.tools ?? []) as unknown[]).length === 5, 'stateless tools/list through the readers failed');
    return `2025 initialize through the gateway -> 400 unsupported-protocol-version; stateless tools/list -> 5 tools`;
  });

  let sequence = 0;
  let uri = '';
  await scenario(
    'scaled-read-your-writes',
    'Consistency (minSequence); Write routing (reader forwards writes)',
    async () => {
      const write = await tool(
        'remember_context',
        {
          kind: 'durable',
          project,
          share: 'threadnote',
          text: `Reader A forwarded the write ${RUN}.`,
          topic: `ryw-${RUN}`,
        },
        {url: readerA},
      );
      sequence = Number(write.structured.sequence);
      uri = String(write.structured.memoryUri);
      check(sequence > 0, `write via reader A: ${write.text.slice(0, 200)}`);
      const read = await tool('read_context', {minSequence: sequence, responseFormat: 'dual', uri}, {url: readerB});
      const meta = ((read.result._meta ?? {}) as Fields)['threadnote.io/team-memory-reader'] as Fields | undefined;
      const recall = await tool(
        'recall_context',
        {minSequence: sequence, project, query: `Reader A forwarded the write ${RUN}`},
        {url: readerB},
      );
      check(read.text.includes(`forwarded the write ${RUN}`), `read via reader B: ${read.text.slice(0, 200)}`);
      check(recall.text.includes(`ryw-${RUN}`), `recall via reader B: ${recall.text.slice(0, 300)}`);
      return `remember via reader A -> seq ${sequence}; read via reader B with minSequence is current (${read.ms} ms, reader meta ${JSON.stringify(meta ?? {})}); recall via B finds it`;
    },
  );

  await scenario(
    'scaled-concurrent-conflict-two-readers',
    'Concurrent updates (stale reader -> memory-conflict, safe)',
    async () => {
      const hash = String(
        (await tool('read_context', {minSequence: sequence, responseFormat: 'dual', uri}, {url: readerA})).structured
          .contentHash,
      );
      const writes = await Promise.all(
        [readerA, readerB].map((url, index) =>
          tool(
            'remember_context',
            {
              expectedContentHash: hash,
              kind: 'durable',
              project,
              replaceUri: uri,
              share: 'threadnote',
              text: `Reader ${index} rewrote ${RUN}.`,
              topic: `ryw-${RUN}`,
            },
            {url},
          ),
        ),
      );
      const conflicts = writes.filter(write => write.structured.failureCode === 'memory-conflict');
      check(
        conflicts.length === 1,
        `outcomes ${writes.map(write => String(write.structured.failureCode ?? write.structured.sequence)).join(',')}`,
      );
      const reread = await tool(
        'read_context',
        {minSequence: conflicts[0]!.structured.sequence, responseFormat: 'dual', uri},
        {url: readerB},
      );
      check(
        reread.structured.contentHash === conflicts[0]!.structured.contentHash,
        'a reread with the conflict sequence does not return the current hash',
      );
      sequence = Math.max(...writes.map(write => Number(write.structured.sequence ?? 0)));
      return `parallel updates through reader A and B with one hash: one receipt, one memory-conflict; a reread with its sequence returns the current hash`;
    },
  );

  await scenario(
    'scaled-new-reader-from-snapshot',
    'Snapshots; Scaling (a new reader downloads the snapshot)',
    async () => {
      const snapshot = await eventually(
        'a snapshot after the writes',
        async () => {
          const value = await latestSnapshotSequence();
          return value >= sequence ? value : undefined;
        },
        150_000,
        5000,
      );
      await composeMust(['up', '-d', '--no-deps', 'reader-c']);
      const readerC = await portOf('reader-c', 8080);
      await waitReady(readerC, 300_000);
      const read = await tool('read_context', {responseFormat: 'dual', uri}, {url: readerC});
      const meta = ((read.result._meta ?? {}) as Fields)['threadnote.io/team-memory-reader'] as Fields | undefined;
      check(Number(meta?.snapshotSequence ?? -1) >= snapshot, `reader C meta ${JSON.stringify(meta)}`);
      check(read.text.includes('rewrote'), 'reader C does not serve the newest body');
      await composeMust(['rm', '-s', '-f', 'reader-c']);
      return `snapshot ${snapshot} in the object store; reader C became ready from it (meta ${JSON.stringify(meta)})`;
    },
  );

  await scenario(
    'scaled-writer-down-reads-and-busy',
    'Upgrades (scaled deployment writer restart); Consistency (staleness notice); Observability (writer down)',
    async () => {
      // Readers A and B can start before the start snapshot: its adoption fills the memories of the share clone.
      for (const url of [readerA, readerB])
        await eventually(
          'the seeded memory in the reader recall',
          async () =>
            (await tool('recall_context', {project, query: 'release train Thursday'}, {url})).text.includes(
              'release-train',
            ),
          150_000,
          5000,
        );
      await composeMust(['stop', 'writer']);
      const read = await tool('read_context', {minSequence: sequence + 1000, uri}, {url: readerA});
      const recall = await tool('recall_context', {project, query: 'release train Thursday'});
      const write = await tool(
        'remember_context',
        {
          kind: 'durable',
          project,
          share: 'threadnote',
          text: 'Written while the writer is down.',
          topic: `down-${RUN}`,
        },
        {url: readerA},
      );
      const alert = await eventually(
        'ThreadnoteTeamMemoryWriterDown pending',
        async () => {
          const alerts = JSON.parse((await http(`${PROMETHEUS}/api/v1/alerts`)).body) as {data: {alerts: Fields[]}};
          return alerts.data.alerts.find(
            entry => (entry.labels as Fields).alertname === 'ThreadnoteTeamMemoryWriterDown',
          );
        },
        90_000,
        3000,
      );
      await composeMust(['start', 'writer']);
      // A restarted container gets a new ephemeral host port.
      writer = await portOf('writer', 8080);
      await waitReady(writer);
      const after = await tool('remember_context', {
        kind: 'durable',
        project,
        share: 'threadnote',
        text: 'Written after the writer came back.',
        topic: `back-${RUN}`,
      });
      check(
        read.text.includes('Staleness notice') && read.text.includes('rewrote'),
        `read while down: ${read.text.slice(0, 300)}`,
      );
      check(
        recall.text.includes('release-train'),
        `recall through the gateway while the writer was down: HTTP ${recall.status} ${recall.text.slice(0, 300)}`,
      );
      check(
        write.structured.failureCode === 'busy' && typeof write.structured.retryAfterMs === 'number',
        `write while down: ${write.text.slice(0, 300)}`,
      );
      check(typeof after.structured.sequence === 'number', `write after restart: ${after.text.slice(0, 200)}`);
      return `writer stopped: read with a future minSequence -> reader copy + staleness notice; recall through the gateway works; write -> busy retryAfterMs ${String(write.structured.retryAfterMs)}; alert WriterDown ${String(alert.state)}; after restart writes succeed`;
    },
  );

  await scenario(
    'scaled-writer-hung-answer-lost',
    'Request context (60 s call limit); Write routing (writer-answer-lost)',
    async () => {
      await composeMust(['pause', 'writer']);
      const [direct, viaGateway] = await Promise.all([
        tool(
          'remember_context',
          {kind: 'durable', project, share: 'threadnote', text: 'Hung writer, direct.', topic: `hung-direct-${RUN}`},
          {timeoutMs: 120_000, url: readerA},
        ),
        tool(
          'remember_context',
          {kind: 'durable', project, share: 'threadnote', text: 'Hung writer, gateway.', topic: `hung-gateway-${RUN}`},
          {timeoutMs: 120_000},
        ),
      ]);
      await composeMust(['unpause', 'writer']);
      const lost = (value: Mcp) =>
        value.structured.failureCode === 'writer-answer-lost' || value.text.includes('writer-answer-lost');
      check(lost(direct), `direct reader answer after ${direct.ms} ms: ${direct.status} ${direct.text.slice(0, 200)}`);
      // nginx applies its 60 s to each read, the real gateway to the whole call: the answer must come in under 60 s.
      check(
        viaGateway.status === 200 && lost(viaGateway) && viaGateway.ms < 60_000,
        `through the 60 s gateway limit after ${viaGateway.ms} ms: HTTP ${viaGateway.status} ${viaGateway.text.slice(0, 160)}`,
      );
      return `paused writer: reader answered writer-answer-lost after ${direct.ms} ms; through the gateway HTTP ${viaGateway.status} writer-answer-lost after ${viaGateway.ms} ms (< 60 s limit)`;
    },
  );

  readerA = await portOf('reader-a', 8080);
  await scenario('scaled-reader-metrics', 'Observability (reader freshness metrics)', async () => {
    const metrics = await metricsOf(readerA);
    for (const name of [
      'threadnote_tool_calls_total',
      'threadnote_recall_queued',
      'threadnote_process_resident_memory_bytes',
    ])
      check(metrics.includes(name), `reader lacks ${name}`);
    // The follow-failure counter exists from the start, so an alert on it sees the first failure.
    check(
      metricValue(metrics, 'threadnote_reader_follow_failures_total') !== undefined,
      'reader lacks threadnote_reader_follow_failures_total before any failure',
    );
    const targets = JSON.parse((await http(`${PROMETHEUS}/api/v1/targets`)).body) as {data: {activeTargets: Fields[]}};
    const up = targets.data.activeTargets.filter(
      entry => (entry.labels as Fields).job === 'threadnote-team-memory-readers' && entry.health === 'up',
    );
    check(up.length >= 2, `${up.length} reader targets up in Prometheus`);
    return `reader /metrics has tool, queue, process and follow-failure metrics; ${up.length} reader targets up in Prometheus`;
  });
};

// ---------------------------------------------------------------------------------------------------------------

try {
  mkdirSync(work, {recursive: true});
  if (!skipBuild) await buildImage();
  if (only !== 'scaled') await single();
  if (only !== 'single') await scaled();
} catch (error) {
  await scenario('harness', 'n/a', async () => {
    throw error;
  });
} finally {
  if (!keep) await compose(['down', '-v', '--remove-orphans'], {timeoutMs: 180_000});
  const minutes = Math.round((Date.now() - started) / 6000) / 10;
  writeFileSync(join(work, 'smoke-results.json'), JSON.stringify({minutes, results}, null, 2));
  const count = (status: Result['status']) => results.filter(result => result.status === status).length;
  const failed = count('FAIL');
  console.log(
    `\n${count('PASS')} PASS, ${failed} FAIL, ${count('GAP')} GAP in ${minutes} min; results: ${join(work, 'smoke-results.json')}`,
  );
  process.exitCode = failed === 0 ? 0 : 1;
}
