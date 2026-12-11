import {pipe as EffectArrayPipe} from 'effect';
import {Array as EffectArray, Option as EffectOption} from 'effect';
import {it as effectIt} from '@effect/vitest';
import {Deferred, Effect, Fiber, Predicate} from 'effect';
import {TestClock} from 'effect/testing';
import {describe, expect} from 'vitest';
import {
  CommandExecutor,
  CommandSpawnFailed,
  type CommandOptions,
  type CommandResult,
} from '@threadnote/platform/command';
import {
  acknowledgeNativeWatch,
  attachNativeWatchConsumer,
  initializeNativeWatch,
  nativeWatchEventLimit,
  reconcileNativeWatch,
  recordNativeWatchDispositions,
  relayNativeWatch,
} from '@threadnote/workflow-automations/watch';
import {
  collectNativeWatchGitHub,
  verifyNativeWatchBoundPr,
  NativeWatchProviderNow,
  type NativeWatchProviderCache,
  verifyNativeWatchPullIdentity,
} from '../../src/workflow_automation/watch_provider.js';
import * as EffectRecord from 'effect/Record';
import * as EffectString from 'effect/String';
import * as Effect2 from 'effect';

const pr = 'https://github.com/example/project/pull/7';
const head = Effect2.pipe('a', EffectString.repeat(40));
const pushedHead = Effect2.pipe('b', EffectString.repeat(40));
const secretBody = 'PRIVATE-REVIEW-BODY-SENTINEL-DO-NOT-RETURN';

interface Request {
  readonly args: readonly string[];
  readonly input?: unknown;
  readonly at: number;
}
interface Reply {
  readonly status?: number;
  readonly headers?: Readonly<Record<string, string>>;
  readonly body: unknown | string;
  readonly delayUntil?: Effect.Effect<void>;
}
type ReplyFor = (args: readonly string[], input: unknown, call: number, now: number) => Reply;

type GraphqlPayload = {readonly query: string; readonly variables: Record<string, unknown>};

const graphqlPayload = (input: unknown): GraphqlPayload => {
  if (!Predicate.isObject(input) || typeof input.query !== 'string' || !Predicate.isObject(input.variables)) {
    throw new Error('Expected a GraphQL request payload with query and variables.');
  }
  return {query: input.query, variables: input.variables};
};

const graphqlQuery = (input: unknown): string | undefined =>
  Predicate.isObject(input) && typeof input.query === 'string' ? input.query : undefined;

const frame = (reply: Reply): string => {
  const headers = EffectArray.join(
    EffectArray.map(EffectRecord.toEntries(reply.headers ?? {}), ([key, value]) => `${key}: ${value}`),
    '\r\n',
  );
  const body = typeof reply.body === 'string' ? reply.body : JSON.stringify(reply.body);
  return `HTTP/2.0 ${reply.status ?? 200} ${reply.status === 304 ? 'Not Modified' : 'OK'}\r\n${headers}\r\n\r\n${body}`;
};

const comment = (id: number, body = 'ordinary body') => ({
  id,
  body,
  html_url: `https://github.com/example/project/pull/7#issuecomment-${id}`,
  updated_at: '2026-10-25T10:00:00Z',
});
const review = (id: number) => ({...comment(id), state: 'COMMENTED', commit_id: head});
const check = (id: number, status = 'success') => ({
  id,
  name: `check-${id}`,
  status: 'completed',
  conclusion: status,
  head_sha: head,
  details_url: `https://github.com/example/project/actions/runs/${id}`,
});
const status = (context: string, state = 'success') => ({
  context,
  state,
  target_url: 'https://github.com/example/project/status',
});
const pull = (sha = head) => ({state: 'open', merged: false, head: {sha}});
const apiEndpoint = (args: readonly string[]) =>
  EffectOption.getOrUndefined(
    EffectArray.findFirst(
      args,
      __effectArrayValue =>
        !!(argument => argument === 'graphql' || Effect2.pipe(argument, EffectString.startsWith('repos/')))(
          __effectArrayValue,
        ),
    ),
  ) ?? '';
const pageNumber = (endpoint: string) => Number(/(?:[?&])page=(\d+)/u.exec(endpoint)?.[1] ?? 0);

const threadComment = (id: number) => ({
  id: `review-comment-${id}`,
  url: `https://github.com/example/project/pull/7#discussion_r${id}`,
  body: id === 1 ? secretBody : `review comment ${id}`,
  updatedAt: '2026-10-25T10:00:00Z',
});

const defaultReply: ReplyFor = (args, input) => {
  const endpoint = apiEndpoint(args);
  if (endpoint === 'graphql') {
    const payload = graphqlPayload(input);
    if (Effect2.pipe(payload.query, EffectString.includes('reviewThreads(first:20')))
      return {
        body: {
          data: {
            repository: {pullRequest: {reviewThreads: {nodes: [], pageInfo: {hasNextPage: false}}}},
            rateLimit: {cost: 1, remaining: 5000, resetAt: '2026-10-25T11:00:00Z'},
          },
        },
      };
    return {
      body: {
        data: {
          node: {id: payload.variables.id, comments: {nodes: [], pageInfo: {hasNextPage: false}}},
          rateLimit: {cost: 1, remaining: 5000, resetAt: '2026-10-25T11:00:00Z'},
        },
      },
    };
  }
  if (Effect2.pipe(endpoint, EffectString.includes('/pulls/7/reviews')))
    return {headers: {etag: '"reviews-v1"'}, body: [review(21)]};
  if (Effect2.pipe(endpoint, EffectString.endsWith('/pulls/7'))) return {headers: {etag: '"pull-v1"'}, body: pull()};
  if (Effect2.pipe(endpoint, EffectString.includes('/issues/7/comments')))
    return {headers: {etag: '"comments-v1"'}, body: [comment(11)]};
  if (Effect2.pipe(endpoint, EffectString.includes('/check-runs')))
    return {headers: {etag: '"checks-v1"'}, body: {check_runs: [check(31)]}};
  if (Effect2.pipe(endpoint, EffectString.includes('/status?')))
    return {headers: {etag: '"statuses-v1"'}, body: {statuses: [status('build/linux')]}};
  return {status: 404, body: {message: 'unknown fixture route'}};
};

const harness = (replyFor: ReplyFor = defaultReply) => {
  let now = 1_000_000;
  const calls: Request[] = [];
  const command = CommandExecutor.of({
    execute: (executable: string, args: readonly string[], options?: CommandOptions) => {
      if (executable !== 'gh') return Effect.die(new Error('Unexpected executable in fake provider test'));
      const input = options?.input ? (JSON.parse(new TextDecoder().decode(options.input)) as unknown) : undefined;
      const at = now;
      const reply = replyFor(args, input, calls.length, at);
      calls.push({args: [...args], input, at});
      now += 20;
      // Identity reads omit HTTP headers. Source and job log reads include them.
      const raw = !EffectArray.contains(args, '--include');
      const stdout = raw ? (typeof reply.body === 'string' ? reply.body : JSON.stringify(reply.body)) : frame(reply);
      const exitCode = (reply.status ?? 200) >= 400 ? 1 : 0;
      const result: CommandResult = {
        exitCode,
        stderr: '',
        stdout: options?.sensitiveOutput && exitCode !== 0 ? '' : stdout,
      };
      return Effect.gen(function* () {
        if (reply.delayUntil) yield* reply.delayUntil;
        if (options?.onStdoutLine) {
          for (const line of EffectString.split('\n')(stdout).slice(0, -1)) options.onStdoutLine(line);
        }
        return result;
      });
    },
    executeStreaming: () => Effect.die(new Error('Streaming is outside the provider test contract')),
  });
  const sweep = (
    previous?: NativeWatchProviderCache,
    expected?: {head: string; baseBranch: string; headBranch: string},
  ) =>
    collectNativeWatchGitHub(pr, previous, expected).pipe(
      Effect.provideService(CommandExecutor, command),
      Effect.provideService(NativeWatchProviderNow, () => now),
    );
  return {calls, sweep, currentTime: () => now};
};

describe('native GitHub watch provider', () => {
  effectIt.effect('returns only normalized selected PR identity fields through bounded fixed-host gh transport', () =>
    Effect.gen(function* () {
      let captured:
        {readonly executable: string; readonly args: readonly string[]; readonly options?: CommandOptions} | undefined;
      const command = CommandExecutor.of({
        execute: (executable, args, options) => {
          captured = {executable, args, options};
          return Effect.succeed({
            exitCode: 0,
            stdout: JSON.stringify({
              number: 7,
              url: pr,
              baseRepository: 'example/project',
              headRepository: 'example/project',
              baseBranch: 'main',
              headBranch: 'feature/rebase',
              headSha: pushedHead,
              state: 'open',
              merged: false,
              title: secretBody,
              body: secretBody,
            }),
            stderr: '',
          });
        },
        executeStreaming: () => Effect.die(new Error('Unexpected streaming request')),
      });
      const identity = yield* verifyNativeWatchPullIdentity(pr).pipe(Effect.provideService(CommandExecutor, command));
      expect(identity).toEqual({
        url: pr,
        number: 7,
        baseRepository: 'example/project',
        headRepository: 'example/project',
        baseBranch: 'main',
        headBranch: 'feature/rebase',
        headSha: pushedHead,
        state: 'open',
      });
      expect(JSON.stringify(identity)).not.toContain(secretBody);
      expect(captured?.executable).toBe('gh');
      expect(captured?.args).toContain('--hostname');
      expect(captured?.args).toContain('github.com');
      expect(captured?.args).toContain('repos/example/project/pulls/7');
      expect(captured?.args.at(-1)).toContain('headSha: .head.sha');
      expect(captured?.options?.timeoutMs).toBe(15_000);
      expect(captured?.options?.maxOutputBytes).toBe(16_384);
      expect(captured?.options?.sensitiveOutput).toBe(true);
    }),
  );

  for (const [name, url, response, expectedCode] of [
    ['malformed PR URL', 'https://example.com/project/pull/7', undefined, 'invalid-pr'],
    ['wrong selected PR identity', pr, {number: 8, url: pr}, 'provider-identity-conflict'],
    [
      'closed unmerged PR',
      pr,
      {
        number: 7,
        url: pr,
        baseRepository: 'example/project',
        headRepository: 'example/project',
        baseBranch: 'main',
        headBranch: 'feature',
        headSha: pushedHead,
        state: 'closed',
        merged: false,
      },
      'provider-pr-closed',
    ],
    [
      'malformed remote head',
      pr,
      {
        number: 7,
        url: pr,
        baseRepository: 'example/project',
        headRepository: 'example/project',
        baseBranch: 'main',
        headBranch: 'feature',
        headSha: 'not-a-sha',
        state: 'open',
        merged: false,
      },
      'provider-shape',
    ],
  ] as const) {
    effectIt.effect(`refuses ${name}`, () =>
      Effect.gen(function* () {
        let calls = 0;
        const command = CommandExecutor.of({
          execute: () => {
            calls++;
            return Effect.succeed({
              exitCode: 0,
              stdout: response === undefined ? '' : JSON.stringify(response),
              stderr: '',
            });
          },
          executeStreaming: () => Effect.die(new Error('Unexpected streaming request')),
        });
        const result = yield* verifyNativeWatchPullIdentity(url).pipe(
          Effect.provideService(CommandExecutor, command),
          Effect.result,
        );
        expect(result._tag).toBe('Failure');
        if (result._tag !== 'Failure') throw new Error('Expected identity verification failure.');
        expect(result.failure.code).toBe(expectedCode);
        expect(calls).toBe(url === pr ? 1 : 0);
      }),
    );
  }

  effectIt.effect('exposes fork repository identity for caller policy and sanitizes provider failure', () =>
    Effect.gen(function* () {
      const fork = {
        number: 7,
        url: pr,
        baseRepository: 'example/project',
        headRepository: 'contributor/project',
        baseBranch: 'main',
        headBranch: 'feature',
        headSha: pushedHead,
        state: 'open',
        merged: false,
      };
      const command = CommandExecutor.of({
        execute: () => Effect.succeed({exitCode: 0, stdout: JSON.stringify(fork), stderr: ''}),
        executeStreaming: () => Effect.die(new Error('Unexpected streaming request')),
      });
      const identity = yield* verifyNativeWatchPullIdentity(pr).pipe(Effect.provideService(CommandExecutor, command));
      expect(identity.headRepository).toBe('contributor/project');

      const failedCommand = CommandExecutor.of({
        execute: () =>
          Effect.fail(
            CommandSpawnFailed.make({
              args: ['api'],
              executable: 'gh',
              message: 'Provider command could not start.',
              cause: new Error(secretBody + ' ghp_SECRET_TOKEN /private/host/path'),
            }),
          ),
        executeStreaming: () => Effect.die(new Error('Unexpected streaming request')),
      });
      const result = yield* verifyNativeWatchPullIdentity(pr).pipe(
        Effect.provideService(CommandExecutor, failedCommand),
        Effect.result,
      );
      expect(result._tag).toBe('Failure');
      if (result._tag !== 'Failure') throw new Error('Expected provider failure.');
      expect(result.failure.code).toBe('provider-transport');
      const serialized = JSON.stringify(result.failure);
      expect(serialized).not.toContain(secretBody);
      expect(serialized).not.toContain('ghp_SECRET_TOKEN');
      expect(serialized).not.toContain('/private/host/path');
    }),
  );

  for (const exitCode of [127, 124]) {
    effectIt.effect('classifies normalized command exit ' + exitCode + ' without exposing command diagnostics', () =>
      Effect.gen(function* () {
        let calls = 0;
        const command = CommandExecutor.of({
          execute: (executable, args, options) => {
            calls++;
            expect(executable).toBe('gh');
            expect(args).toContain('--include');
            expect(options?.allowFailure).toBe(true);
            expect(options?.timeoutMs).toBe(15_000);
            expect(options?.maxOutputBytes).toBe(8 * 1024 * 1024);
            return Effect.succeed({exitCode, stdout: '', stderr: secretBody + ' /private/host/path ghp_SECRET_TOKEN'});
          },
          executeStreaming: () => Effect.die(new Error('Unexpected streaming request')),
        });
        const result = yield* collectNativeWatchGitHub(pr).pipe(
          Effect.provideService(CommandExecutor, command),
          Effect.result,
        );
        expect(result._tag).toBe('Failure');
        if (result._tag !== 'Failure') throw new Error('Expected provider command failure.');
        expect(result.failure.code).toBe(exitCode === 127 ? 'provider-executable' : 'provider-transport');
        expect(result.failure.retryable).toBe(exitCode === 124);
        expect(calls).toBe(1);
        const serialized = JSON.stringify(result.failure);
        expect(serialized).not.toContain(secretBody);
        expect(serialized).not.toContain('/private/host/path');
        expect(serialized).not.toContain('ghp_SECRET_TOKEN');
        expect(serialized).not.toContain('provider-http');
      }),
    );
  }

  effectIt.effect(
    'bounds and fully projects paginated threads, nested replies and REST pages without retaining bodies',
    () =>
      Effect.gen(function* () {
        const totalThreads = 101;
        const threadReply: ReplyFor = (args, input) => {
          const endpoint = apiEndpoint(args);
          if (endpoint !== 'graphql') return defaultReply(args, input, 0, 0);
          const payload = graphqlPayload(input);
          if (Effect2.pipe(payload.query, EffectString.includes('reviewThreads(first:20'))) {
            const cursor = payload.variables.after;
            const start =
              typeof cursor === 'string' ? Number(Effect2.pipe(cursor, EffectString.replace('threads-', ''))) : 0;
            const nodes = Array.from({length: Math.min(20, totalThreads - start)}, (_, offset) => {
              const ordinal = start + offset + 1;
              return {
                id: `thread-${ordinal}`,
                isResolved: ordinal !== 1,
                isOutdated: false,
                path: 'src/example.ts',
                line: ordinal,
                comments: {
                  nodes: ordinal === 1 ? Array.from({length: 5}, (_, index) => threadComment(index + 1)) : [],
                  pageInfo: {hasNextPage: ordinal === 1, endCursor: ordinal === 1 ? 'nested-5' : undefined},
                },
              };
            });
            const end = start + nodes.length;
            return {
              body: {
                data: {
                  repository: {
                    pullRequest: {
                      reviewThreads: {
                        nodes,
                        pageInfo: {hasNextPage: end < totalThreads, endCursor: `threads-${end}`},
                      },
                    },
                  },
                  rateLimit: {cost: 2, remaining: 5000, resetAt: '2026-10-25T11:00:00Z'},
                },
              },
            };
          }
          const replies = Array.from({length: 96}, (_, index) => threadComment(index + 6));
          return {
            body: {
              data: {
                node: {id: 'thread-1', comments: {nodes: replies, pageInfo: {hasNextPage: false}}},
                rateLimit: {cost: 3, remaining: 5000, resetAt: '2026-10-25T11:00:00Z'},
              },
            },
          };
        };
        const pagedReply: ReplyFor = (args, input, call, now) => {
          const endpoint = apiEndpoint(args);
          if (Effect2.pipe(endpoint, EffectString.includes('/issues/7/comments'))) {
            if (pageNumber(endpoint) === 1)
              return {
                headers: {etag: '"comments-page-1"'},
                body: Array.from({length: 100}, (_, index) => comment(index + 1, index === 0 ? secretBody : 'comment')),
              };
            if (pageNumber(endpoint) === 2) return {headers: {etag: '"comments-page-2"'}, body: [comment(101)]};
          }
          return threadReply(args, input, call, now);
        };
        const h = harness(pagedReply);
        const result = yield* h.sweep();
        const comments = EffectOption.getOrUndefined(
          EffectArray.findFirst(result.sweep.sources, source => source.source === 'comments'),
        );
        const reviews = EffectOption.getOrUndefined(
          EffectArray.findFirst(result.sweep.sources, source => source.source === 'reviews'),
        );
        const threads = EffectOption.getOrUndefined(
          EffectArray.findFirst(result.sweep.sources, source => source.source === 'threads'),
        );
        expect(comments?.complete && EffectArray.map(comments.items, item => item.id)).toEqual(
          Array.from({length: 101}, (_, i) => String(i + 1)),
        );
        expect(reviews?.complete && EffectArray.map(reviews.items, item => item.id)).toEqual(['21']);
        expect(threads?.complete).toBe(true);
        if (threads?.complete) {
          const ids = EffectArray.map(threads.items, item => item.id).sort();
          expect(ids).toEqual(
            [
              ...Array.from({length: 101}, (_, index) => `review-comment-${index + 1}`),
              ...Array.from({length: 101}, (_, index) => `thread-${index + 1}`),
            ].sort(),
          );
          expect(
            EffectOption.getOrUndefined(EffectArray.findFirst(threads.items, item => item.id === 'thread-1'))
              ?.bootstrap,
          ).toBe(true);
          expect(
            EffectOption.getOrUndefined(EffectArray.findFirst(threads.items, item => item.id === 'review-comment-6'))
              ?.bootstrap,
          ).toBe(true);
        }
        expect(
          EffectArrayPipe(h.calls, __effectArrayValues =>
            EffectArray.filter(
              __effectArrayValues,
              (call, __effectArrayIndex) =>
                __effectArrayIndex in __effectArrayValues &&
                Boolean(
                  Effect2.pipe(call.args.at(-1), effectOptionalString =>
                    effectOptionalString == null
                      ? undefined
                      : Effect2.pipe(effectOptionalString, EffectString.includes('/issues/7/comments')),
                  ),
                ),
            ),
          ),
        ).toHaveLength(2);
        expect(
          EffectArrayPipe(h.calls, __effectArrayValues =>
            EffectArray.filter(
              __effectArrayValues,
              (call, __effectArrayIndex) =>
                __effectArrayIndex in __effectArrayValues &&
                Effect2.pipe(graphqlQuery(call.input) ?? '', EffectString.includes('reviewThreads(first:20')),
            ),
          ),
        ).toHaveLength(6);
        expect(
          EffectArrayPipe(h.calls, __effectArrayValues =>
            EffectArray.filter(
              __effectArrayValues,
              (call, __effectArrayIndex) =>
                __effectArrayIndex in __effectArrayValues &&
                Effect2.pipe(graphqlQuery(call.input) ?? '', EffectString.includes('comments(first:100,after:$after)')),
            ),
          ),
        ).toHaveLength(1);
        expect(JSON.stringify({sweep: result.sweep, cache: result.cache, blockers: result.blockers})).not.toContain(
          secretBody,
        );
        expect(result.sweep.startedHead).toBe(head);
        expect(result.sweep.head).toBe(head);
        expect(result.sweep.ci.complete).toBe(true);
      }),
  );

  effectIt.effect(
    'replays REST ETags exactly, measures smaller 304 responses and still probes a full-page sentinel',
    () =>
      Effect.gen(function* () {
        const responses: ReplyFor = (args, input, call, now) => {
          const endpoint = apiEndpoint(args);
          if (args.includes('If-None-Match: "comments-page-1"'))
            return {status: 304, headers: {etag: '"comments-page-1"'}, body: ''};
          if (args.includes('If-None-Match: "comments-page-2"'))
            return {status: 304, headers: {etag: '"comments-page-2"'}, body: ''};
          if (Effect2.pipe(endpoint, EffectString.includes('/issues/7/comments')) && pageNumber(endpoint) === 1)
            return {headers: {etag: '"comments-page-1"'}, body: Array.from({length: 100}, (_, i) => comment(i + 1))};
          if (Effect2.pipe(endpoint, EffectString.includes('/issues/7/comments')) && pageNumber(endpoint) === 2)
            return {headers: {etag: '"comments-page-2"'}, body: [comment(101)]};
          const base = defaultReply(args, input, call, now);
          return args.includes('If-None-Match: "pull-v1"') ||
            EffectArray.some(args, arg => Effect2.pipe(arg, EffectString.startsWith('If-None-Match: "')))
            ? {status: 304, headers: base.headers, body: ''}
            : base;
        };
        const first = harness((args, input, call, now) => {
          const endpoint = apiEndpoint(args);
          if (Effect2.pipe(endpoint, EffectString.includes('/issues/7/comments')) && pageNumber(endpoint) === 1)
            return {headers: {etag: '"comments-page-1"'}, body: Array.from({length: 100}, (_, i) => comment(i + 1))};
          if (Effect2.pipe(endpoint, EffectString.includes('/issues/7/comments')) && pageNumber(endpoint) === 2)
            return {headers: {etag: '"comments-page-2"'}, body: [comment(101)]};
          return defaultReply(args, input, call, now);
        });
        const original = yield* first.sweep();
        const second = harness(responses);
        const replay = yield* second.sweep(original.cache);
        expect(replay.sweep).toEqual(original.sweep);
        expect(replay.cache).toEqual(original.cache);
        expect(replay.cache).not.toHaveProperty('jobLogs');
        expect(replay.metrics.notModified).toBe(7);
        expect(replay.metrics.graphqlCost).toBe(1);
        expect(replay.metrics.requests).toBe(second.calls.length);
        expect(replay.metrics.responseBytes).toBeLessThan(original.metrics.responseBytes);
        expect(
          EffectArrayPipe(second.calls, __effectArrayValues =>
            EffectArray.filter(
              __effectArrayValues,
              (call, __effectArrayIndex) =>
                __effectArrayIndex in __effectArrayValues &&
                Effect2.pipe(apiEndpoint(call.args), EffectString.includes('/issues/7/comments')),
            ),
          ),
        ).toHaveLength(2);
        expect(
          EffectArray.some(second.calls, call => Effect2.pipe(apiEndpoint(call.args), EffectString.includes('page=2'))),
        ).toBe(true);
      }),
  );

  effectIt.effect(
    'keeps complete independent sources on endpoint and GraphQL failures and fails closed on repeated cursors',
    () =>
      Effect.gen(function* () {
        const failedComments = harness((args, input, call, now) => {
          const endpoint = apiEndpoint(args);
          if (Effect2.pipe(endpoint, EffectString.includes('/issues/7/comments')))
            return {status: 500, body: {message: 'private transport failure'}};
          return defaultReply(args, input, call, now);
        });
        const partial = yield* failedComments.sweep();
        expect(
          EffectOption.getOrUndefined(
            EffectArray.findFirst(partial.sweep.sources, source => source.source === 'comments'),
          ),
        ).toMatchObject({
          complete: false,
          error: {code: 'provider-server', retryable: true},
        });
        expect(
          EffectOption.getOrUndefined(
            EffectArray.findFirst(partial.sweep.sources, source => source.source === 'reviews'),
          )?.complete,
        ).toBe(true);
        expect(
          EffectArray.some(partial.cache.pages, page => Effect2.pipe(page.key, EffectString.startsWith('reviews:'))),
        ).toBe(true);
        expect(JSON.stringify(partial)).not.toContain('private transport failure');

        const graphqlFailure = harness((args, input, call, now) => {
          if (apiEndpoint(args) === 'graphql')
            return {body: {errors: [{message: 'private GraphQL error'}], data: null}};
          return defaultReply(args, input, call, now);
        });
        const rejected = yield* graphqlFailure.sweep();
        expect(
          EffectOption.getOrUndefined(
            EffectArray.findFirst(rejected.sweep.sources, source => source.source === 'threads'),
          ),
        ).toMatchObject({
          complete: false,
          error: {code: 'provider-graphql'},
        });
        expect(rejected.sweep.ci.complete).toBe(false);
        expect(JSON.stringify(rejected)).not.toContain('private GraphQL error');

        const cursorCycle = harness((args, input, call, now) => {
          if (apiEndpoint(args) === 'graphql')
            return {
              body: {
                data: {
                  repository: {
                    pullRequest: {reviewThreads: {nodes: [], pageInfo: {hasNextPage: true, endCursor: 'same'}}},
                  },
                  rateLimit: {cost: 1, remaining: 5000, resetAt: '2026-10-25T11:00:00Z'},
                },
              },
            };
          return defaultReply(args, input, call, now);
        });
        const cycled = yield* cursorCycle.sweep();
        expect(
          EffectOption.getOrUndefined(
            EffectArray.findFirst(cycled.sweep.sources, source => source.source === 'threads'),
          ),
        ).toMatchObject({
          complete: false,
          error: {code: 'provider-pagination-race', retryable: true},
        });
        expect(cycled.sweep.ci.complete).toBe(false);
        expect(EffectArray.filter(cursorCycle.calls, call => apiEndpoint(call.args) === 'graphql')).toHaveLength(2);
      }),
  );

  effectIt.effect('fences CI to the original head and keeps an empty complete check source unready', () =>
    Effect.gen(function* () {
      let pullCount = 0;
      const pushed = harness((args, input, call, now) => {
        const endpoint = apiEndpoint(args);
        if (Effect2.pipe(endpoint, EffectString.endsWith('/pulls/7')))
          return {body: pull(++pullCount === 1 ? head : pushedHead)};
        return defaultReply(args, input, call, now);
      });
      const raced = yield* pushed.sweep();
      expect(raced.sweep.head).toBe(pushedHead);
      expect(raced.sweep.startedHead).toBe(head);
      expect(raced.sweep.ci).toMatchObject({head, complete: false});
      expect(
        EffectOption.getOrUndefined(EffectArray.findFirst(raced.sweep.sources, source => source.source === 'checks')),
      ).toMatchObject({complete: true, head});
      expect(
        EffectOption.getOrUndefined(EffectArray.findFirst(raced.sweep.sources, source => source.source === 'statuses')),
      ).toMatchObject({complete: true, head});

      const empty = harness((args, input, call, now) => {
        const endpoint = apiEndpoint(args);
        if (Effect2.pipe(endpoint, EffectString.includes('/check-runs'))) return {body: {check_runs: []}};
        if (Effect2.pipe(endpoint, EffectString.includes('/status?'))) return {body: {statuses: []}};
        return defaultReply(args, input, call, now);
      });
      const emptySweep = yield* empty.sweep();
      expect(emptySweep.sweep.ci).toMatchObject({complete: true, count: 0});
      const state = reconcileNativeWatch(initializeNativeWatch('watch-1', pr, 0), emptySweep.sweep);
      expect(state.ci).toBeNull();
      expect(EffectArray.some(state.events, event => event.kind === 'ci_complete')).toBe(false);
    }),
  );

  effectIt.effect(
    'stops API calls at rate limits, distinguishes authentication from permission and normalizes rerun CI',
    () =>
      Effect.gen(function* () {
        let rateDeadline = 0;
        const limited = harness((args, input, call, now) => {
          const endpoint = apiEndpoint(args);
          if (Effect2.pipe(endpoint, EffectString.includes('/issues/7/comments'))) {
            rateDeadline = now + 20 + 120_000;
            return {
              status: 429,
              headers: {
                'retry-after': '120',
                'x-ratelimit-remaining': '0',
                'x-ratelimit-reset': String(Math.ceil((now + 20 + 120_000) / 1000)),
              },
              body: {message: 'private rate response'},
            };
          }
          return defaultReply(args, input, call, now);
        });
        const rate = yield* limited.sweep();
        expect(limited.calls).toHaveLength(2); // pull before comments, then rate limit blocks every later API request
        expect(rate.retryAt).toBeGreaterThanOrEqual(rateDeadline);
        expect(
          EffectArray.some(rate.blockers, blocker => blocker.code === 'provider-rate-limit' && blocker.retryable),
        ).toBe(true);
        expect(JSON.stringify(rate)).not.toContain('private rate response');

        const unauthorized = harness((args, input, call, now) =>
          Effect2.pipe(args.at(-1), effectOptionalString =>
            effectOptionalString == null
              ? undefined
              : Effect2.pipe(effectOptionalString, EffectString.includes('/issues/7/comments')),
          )
            ? {status: 401, body: {message: 'private auth response'}}
            : defaultReply(args, input, call, now),
        );
        const auth = yield* unauthorized.sweep();
        expect(
          EffectOption.getOrUndefined(
            EffectArray.findFirst(auth.sweep.sources, source => source.source === 'comments'),
          ),
        ).toMatchObject({
          complete: false,
          error: {code: 'provider-authentication', retryable: false},
        });
        expect(unauthorized.calls).toHaveLength(2);

        const forbidden = harness((args, input, call, now) =>
          Effect2.pipe(args.at(-1), effectOptionalString =>
            effectOptionalString == null
              ? undefined
              : Effect2.pipe(effectOptionalString, EffectString.includes('/issues/7/comments')),
          )
            ? {status: 403, body: {message: 'private permission response'}}
            : defaultReply(args, input, call, now),
        );
        const permission = yield* forbidden.sweep();
        expect(
          EffectOption.getOrUndefined(
            EffectArray.findFirst(permission.sweep.sources, source => source.source === 'comments'),
          ),
        ).toMatchObject({
          complete: false,
          error: {code: 'provider-permission', retryable: false},
        });
        expect(forbidden.calls.length).toBeGreaterThan(2);

        let run = 0;
        const rerun = harness((args, input, call, now) => {
          const endpoint = apiEndpoint(args);
          if (Effect2.pipe(endpoint, EffectString.includes('/check-runs'))) {
            run++;
            return {body: {check_runs: [check(run === 1 ? 31 : 32, run === 1 ? 'success' : 'failure')]}};
          }
          return defaultReply(args, input, call, now);
        });
        const first = yield* rerun.sweep();
        const updated = yield* rerun.sweep(first.cache);
        const firstChecks = EffectOption.getOrUndefined(
          EffectArray.findFirst(first.sweep.sources, source => source.source === 'checks'),
        );
        const updatedChecks = EffectOption.getOrUndefined(
          EffectArray.findFirst(updated.sweep.sources, source => source.source === 'checks'),
        );
        expect(firstChecks?.complete && EffectArray.map(firstChecks.items, item => [item.id, item.kind])).toEqual([
          ['31', 'ci_update'],
        ]);
        expect(updatedChecks?.complete && EffectArray.map(updatedChecks.items, item => [item.id, item.kind])).toEqual([
          ['32', 'ci_error'],
        ]);
        expect(updated.sweep.ci.count).toBe(2);
        expect(updated.sweep.ci.failed).toBe(1);
        expect(updated.sweep.ci.version).not.toBe(first.sweep.ci.version);
      }),
  );

  effectIt.effect(
    'summarizes a failed Actions job from selected log lines and keeps the summary without re-reading',
    () =>
      Effect.gen(function* () {
        const jobUrl = 'https://github.com/example/project/actions/runs/9/job/41';
        const customerValue = 'customer-order-348715';
        const log = EffectArray.join(
          [
            '2026-11-27T16:22:32.1673244Z ##[group]Run tests',
            `2026-11-27T16:22:32.1700000Z ${secretBody}`,
            '2026-11-27T16:22:32.1892227Z \u001b[31m FAIL \u001b[39m apps/a.test.ts > suite > keeps limits',
            '2026-11-27T16:22:32.1892300Z ⎯⎯⎯',
            `2026-11-27T16:22:32.1893387Z AssertionError: expected ${customerValue} to equal a private value`,
            '2026-11-27T16:26:39.8144690Z \u001b]8;;https://example.invalid/target\u0007//apps/threadnote:test_heavy\u001b]8;;\u0007                    FAILED in 445.5s',
            `2026-11-27T16:26:40.0000000Z FAIL  apps/b.test.ts > handles ${customerValue} and \u202eghp_ABCDEFGHIJKLMNOPQRSTUVWX\u200b`,
          ],
          '\n',
        );
        let logReads = 0;
        let checkReads = 0;
        const provider = harness((args, input, call, now) => {
          const endpoint = apiEndpoint(args);
          if (Effect2.pipe(endpoint, EffectString.endsWith('/actions/jobs/41/logs'))) {
            logReads++;
            return {body: log};
          }
          if (Effect2.pipe(endpoint, EffectString.includes('/check-runs'))) {
            checkReads++;
            // The second sweep is not modified; the third returns a fresh page of the same immutable check run.
            if (checkReads === 2 && EffectArray.contains(args, 'If-None-Match: "checks-failed"'))
              return {status: 304, headers: {etag: '"checks-failed"'}, body: ''};
            return {
              headers: {etag: '"checks-failed"'},
              body: {check_runs: [{...check(41, 'failure'), name: 'Bazel shard · 3/8', html_url: jobUrl}]},
            };
          }
          return defaultReply(args, input, call, now);
        });
        const summaryOf = (result: Effect.Success<ReturnType<typeof provider.sweep>>) => {
          const checks = EffectOption.getOrUndefined(
            EffectArray.findFirst(result.sweep.sources, source => source.source === 'checks'),
          );
          return checks?.complete ? checks.items[0]?.summary : undefined;
        };
        const first = yield* provider.sweep();
        const summary = summaryOf(first);
        expect(summary).toBe(
          'Bazel shard · 3/8: failure | FAIL apps/a.test.ts | AssertionError | //apps/threadnote:test_heavy FAILED | FAIL apps/b.test.ts',
        );
        expect(summary).not.toContain(secretBody);
        expect(summary).not.toContain('ghp_');
        expect(summary).not.toContain('example.invalid');
        const state = reconcileNativeWatch(initializeNativeWatch('watch-1', pr, 0), first.sweep);
        expect(
          EffectOption.getOrUndefined(EffectArray.findFirst(state.events, event => event.kind === 'ci_error'))?.summary,
        ).toBe(summary);
        const cached = yield* provider.sweep(first.cache);
        const refreshed = yield* provider.sweep(cached.cache);
        expect(checkReads).toBe(3);
        expect(summaryOf(cached)).toBe(summary);
        expect(summaryOf(refreshed)).toBe(summary);
        expect(logReads).toBe(1);
        expect(JSON.stringify(refreshed.cache)).not.toContain(secretBody);
        expect(JSON.stringify(refreshed.cache)).not.toContain(customerValue);
        expect(JSON.stringify(state.events)).not.toContain(customerValue);
      }),
  );

  effectIt.effect('refreshes a pre-summary failed check page while reusing a healthy conditional page', () =>
    Effect.gen(function* () {
      const failed = {
        ...check(42, 'failure'),
        name: 'unit',
        html_url: 'https://github.com/example/project/actions/runs/9/job/42',
      };
      let attempts = 0;
      const conditionalPages: number[] = [];
      const provider = harness((args, input, call, now) => {
        const endpoint = apiEndpoint(args);
        if (EffectString.endsWith('/logs')(endpoint))
          return ++attempts === 1 ? {status: 500, body: ''} : {body: 'FAIL apps/c.test.ts > retries'};
        if (!EffectString.includes('/check-runs')(endpoint)) return defaultReply(args, input, call, now);
        const page = pageNumber(endpoint);
        const etag = `"checks-${page}"`;
        if (EffectArray.contains(args, `If-None-Match: ${etag}`)) {
          conditionalPages.push(page);
          return {status: 304, headers: {etag}, body: ''};
        }
        const checkRuns = page === 1 ? [failed, ...EffectArray.makeBy(99, index => check(100 + index))] : [check(200)];
        return {headers: {etag}, body: {check_runs: checkRuns}};
      });
      const initial = yield* provider.sweep();
      expect(initial.cache.jobLogs?.entries).toHaveLength(1);
      const legacy = {
        ...initial.cache,
        pages: EffectArray.map(initial.cache.pages, page =>
          page.etag === '"checks-1"'
            ? {
                ...page,
                projection: {
                  ...page.projection,
                  items: EffectArray.map(page.projection.items, ({summary: _old, ...item}) => item),
                },
              }
            : page,
        ),
      };
      const recovered = yield* provider.sweep(legacy);
      const state = reconcileNativeWatch(initializeNativeWatch('watch-1', pr, 0), recovered.sweep);
      expect(
        EffectOption.getOrUndefined(EffectArray.findFirst(state.events, event => event.kind === 'ci_error')),
      ).toMatchObject({summary: 'unit: failure | FAIL apps/c.test.ts'});
      expect(conditionalPages).toEqual([2]);
      expect(attempts).toBe(2);
    }),
  );

  const singleFailedCheck = (logReply: (read: number) => Reply, name = 'unit') => {
    let logReads = 0;
    const provider = harness((args, input, call, now) => {
      const endpoint = apiEndpoint(args);
      if (Effect2.pipe(endpoint, EffectString.endsWith('/actions/jobs/42/logs'))) return logReply(++logReads);
      if (Effect2.pipe(endpoint, EffectString.includes('/check-runs')))
        return {
          body: {
            check_runs: [
              {
                ...check(42, 'failure'),
                name,
                html_url: 'https://github.com/example/project/actions/runs/9/job/42',
              },
            ],
          },
        };
      return defaultReply(args, input, call, now);
    });
    const summaryOf = (result: Effect.Success<ReturnType<typeof provider.sweep>>) => {
      const checks = EffectOption.getOrUndefined(
        EffectArray.findFirst(result.sweep.sources, source => source.source === 'checks'),
      );
      return checks?.complete ? checks.items[0]?.summary : undefined;
    };
    return {provider, summaryOf, logReads: () => logReads};
  };

  effectIt.effect('retries an unreadable job log once in a later sweep instead of caching the failure', () =>
    Effect.gen(function* () {
      const recovering = singleFailedCheck(read =>
        read === 1 ? {status: 500, body: 'unavailable'} : {body: 'FAIL  apps/c.test.ts > retries'},
      );
      const first = yield* recovering.provider.sweep();
      expect(recovering.summaryOf(first)).toBe('unit: failure');
      const consumer = {id: 'consumer', wakeupId: 'wakeup'};
      const initial = reconcileNativeWatch(initializeNativeWatch('watch-1', pr, 0), first.sweep);
      const delivered = relayNativeWatch(
        attachNativeWatchConsumer(initial, consumer, first.sweep.at),
        consumer.id,
        first.sweep.at,
      );
      const second = yield* recovering.provider.sweep(first.cache);
      expect(recovering.summaryOf(second)).toBe('unit: failure | FAIL apps/c.test.ts');
      const updated = reconcileNativeWatch(delivered.state, second.sweep);
      expect(relayNativeWatch(updated, consumer.id, second.sweep.at).delivery).toEqual(delivered.delivery);
      const original = delivered.delivery!;
      const dispositions = EffectArray.map(original.events, event => ({
        eventId: event.id,
        status: 'ignored',
        reason: 'Test delivery recorded',
        evidence: 'Initial notice',
      }));
      const recorded = recordNativeWatchDispositions(updated, consumer.id, original.id, dispositions, second.sweep.at);
      const acknowledged = acknowledgeNativeWatch(recorded, consumer.id, original.id, second.sweep.at);
      expect(relayNativeWatch(acknowledged, consumer.id, second.sweep.at).delivery?.events).toMatchObject([
        {kind: 'ci_error', summary: 'unit: failure | FAIL apps/c.test.ts'},
      ]);
      const third = yield* recovering.provider.sweep(second.cache);
      expect(reconcileNativeWatch(updated, third.sweep).nextSequence).toBe(updated.nextSequence);
      expect(recovering.logReads()).toBe(2);

      const unavailable = singleFailedCheck(() => ({status: 500, body: 'unavailable'}));
      const failedOnce = yield* unavailable.provider.sweep();
      const failedTwice = yield* unavailable.provider.sweep(failedOnce.cache);
      expect(unavailable.summaryOf(failedTwice)).toBe('unit: failure');
      const settled = yield* unavailable.provider.sweep(failedTwice.cache);
      expect(unavailable.summaryOf(settled)).toBe('unit: failure');
      expect(unavailable.logReads()).toBe(2);
    }),
  );

  effectIt.effect('bounds a crafted long log line before redaction', () =>
    Effect.gen(function* () {
      const crafted = singleFailedCheck(
        () => ({body: 'FAIL apps/a.test.ts > ' + EffectString.repeat(80_000)('redis://a:')}),
        EffectString.repeat(4096)('x'),
      );
      // Wall time, not the test clock: unbounded redaction of this line took about 17 seconds.
      const started = performance.now();
      const first = yield* crafted.provider.sweep();
      const summary = crafted.summaryOf(first);
      expect(performance.now() - started).toBeLessThan(5000);
      expect(summary).toMatch(/: failure \| FAIL apps\/a\.test\.ts$/u);
      expect(summary?.length).toBeLessThanOrEqual(1024);
      expect(crafted.summaryOf(yield* crafted.provider.sweep(first.cache))).toBe(summary);
      expect(crafted.logReads()).toBe(1);
    }),
  );

  effectIt.effect('reserves the final event slot for required events instead of late job-log details', () =>
    Effect.gen(function* () {
      const recovering = singleFailedCheck(read =>
        read === 1 ? {status: 500, body: 'unavailable'} : {body: 'FAIL apps/c.test.ts > retries'},
      );
      const first = yield* recovering.provider.sweep();
      const initial = reconcileNativeWatch(initializeNativeWatch('watch-1', pr, 0), first.sweep);
      const events = [
        ...initial.events,
        ...EffectArray.makeBy(nativeWatchEventLimit - initial.events.length - 1, index => {
          const sequence = initial.nextSequence + index;
          return {...initial.events[0], sequence, id: `${initial.watchId}:${sequence}`};
        }),
      ];
      const nearCapacity = {...initial, events, nextSequence: nativeWatchEventLimit};
      const second = yield* recovering.provider.sweep(first.cache);
      expect(recovering.summaryOf(second)).toBe('unit: failure | FAIL apps/c.test.ts');
      expect(reconcileNativeWatch(nearCapacity, second.sweep).events).toHaveLength(nativeWatchEventLimit - 1);
      const merged = reconcileNativeWatch(nearCapacity, {...second.sweep, state: 'merged'});
      expect(merged.events).toHaveLength(nativeWatchEventLimit);
      expect(merged.events.at(-1)?.kind).toBe('merged');
    }),
  );

  effectIt.effect('returns complete source evidence when optional log enrichment times out', () =>
    Effect.gen(function* () {
      const logStarted = yield* Deferred.make<void>();
      const delayed = singleFailedCheck(read =>
        read === 1
          ? {body: '', delayUntil: Effect.andThen(Deferred.succeed(logStarted, undefined), Effect.never)}
          : {body: 'FAIL apps/c.test.ts > retries'},
      );
      const pending = yield* delayed.provider.sweep().pipe(Effect.forkChild);
      yield* Deferred.await(logStarted);
      expect(
        EffectArray.filter(delayed.provider.calls, call => EffectString.endsWith('/pulls/7')(apiEndpoint(call.args))),
      ).toHaveLength(2);
      yield* TestClock.adjust(5000);
      const first = yield* Fiber.join(pending);
      expect(first.sweep.ci.complete).toBe(true);
      expect(delayed.summaryOf(first)).toBe('unit: failure');
      expect(delayed.summaryOf(yield* delayed.provider.sweep(first.cache))).toBe('unit: failure | FAIL apps/c.test.ts');
      expect(delayed.logReads()).toBe(2);
    }),
  );

  effectIt.effect('keeps the canonical sweep complete and defers other log reads after provider throttling', () =>
    Effect.gen(function* () {
      const checks = EffectArray.map([43, 44], id => ({
        ...check(id, 'failure'),
        html_url: `https://github.com/example/project/actions/runs/9/job/${id}`,
      }));
      const provider = harness((args, input, call, now) => {
        const endpoint = apiEndpoint(args);
        if (EffectString.endsWith('/logs')(endpoint))
          return {status: 429, headers: {'Retry-After': '120'}, body: `Retry-After: 300\n${secretBody}\n`};
        if (EffectString.includes('/check-runs')(endpoint)) return {body: {check_runs: checks}};
        return defaultReply(args, input, call, now);
      });
      const started = provider.currentTime();
      const collected = yield* provider.sweep();
      expect(collected.sweep.ci.complete).toBe(true);
      expect(collected.retryAt).toBeGreaterThanOrEqual(started + 120_000);
      expect(collected.retryAt).toBeLessThan(started + 121_000);
      expect(JSON.stringify(collected)).not.toContain(secretBody);
      const logRequests = EffectArray.filter(provider.calls, call =>
        EffectString.endsWith('/logs')(apiEndpoint(call.args)),
      );
      expect(EffectArray.map(logRequests, call => apiEndpoint(call.args))).toEqual([
        'repos/example/project/actions/jobs/43/logs',
      ]);
    }),
  );

  effectIt.effect('keeps both log read attempts for a failed check that the per-sweep cap skipped', () =>
    Effect.gen(function* () {
      const reads = new Map<string, number>();
      const failedChecks = EffectArray.makeBy(7, index => ({
        ...check(51 + index, 'failure'),
        name: `unit-${51 + index}`,
        html_url: `https://github.com/example/project/actions/runs/9/job/${51 + index}`,
      }));
      const provider = harness((args, input, call, now) => {
        const endpoint = apiEndpoint(args);
        const job = /\/actions\/jobs\/(\d+)\/logs$/u.exec(endpoint)?.[1];
        if (job) {
          const attempt = (reads.get(job) ?? 0) + 1;
          reads.set(job, attempt);
          return job === '57' && attempt === 1
            ? {status: 500, body: 'unavailable'}
            : {body: `FAIL  apps/${job}.test.ts > fails`};
        }
        if (Effect2.pipe(endpoint, EffectString.includes('/check-runs'))) return {body: {check_runs: failedChecks}};
        return defaultReply(args, input, call, now);
      });
      const summaryOf57 = (result: Effect.Success<ReturnType<typeof provider.sweep>>) => {
        const checks = EffectOption.getOrUndefined(
          EffectArray.findFirst(result.sweep.sources, source => source.source === 'checks'),
        );
        return checks?.complete
          ? EffectOption.getOrUndefined(EffectArray.findFirst(checks.items, item => item.id === '57'))?.summary
          : undefined;
      };
      const capped = yield* provider.sweep();
      expect(reads.get('57')).toBeUndefined();
      expect(summaryOf57(capped)).toBe('unit-57: failure');
      const firstFailure = yield* provider.sweep(capped.cache);
      expect(summaryOf57(firstFailure)).toBe('unit-57: failure');
      const recovered = yield* provider.sweep(firstFailure.cache);
      expect(summaryOf57(recovered)).toBe('unit-57: failure | FAIL apps/57.test.ts');
      yield* provider.sweep(recovered.cache);
      expect(reads.get('57')).toBe(2);
      expect(reads.get('51')).toBe(1);
    }),
  );

  effectIt.effect('turns malformed or unknown responses into bounded errors without exposing bodies', () =>
    Effect.gen(function* () {
      const malformed = harness((args, input, call, now) =>
        Effect2.pipe(args.at(-1), effectOptionalString =>
          effectOptionalString == null
            ? undefined
            : Effect2.pipe(effectOptionalString, EffectString.includes('/issues/7/comments')),
        )
          ? {body: secretBody}
          : defaultReply(args, input, call, now),
      );
      const result = yield* malformed.sweep();
      expect(
        EffectOption.getOrUndefined(
          EffectArray.findFirst(result.sweep.sources, source => source.source === 'comments'),
        ),
      ).toMatchObject({
        complete: false,
        error: {code: 'provider-json'},
      });
      expect(JSON.stringify(result)).not.toContain(secretBody);

      const unknown = harness((args, input, call, now) =>
        Effect2.pipe(args.at(-1), effectOptionalString =>
          effectOptionalString == null
            ? undefined
            : Effect2.pipe(effectOptionalString, EffectString.includes('/issues/7/comments')),
        )
          ? {body: {unexpected: secretBody}}
          : defaultReply(args, input, call, now),
      );
      const unknownResult = yield* unknown.sweep();
      expect(
        EffectOption.getOrUndefined(
          EffectArray.findFirst(unknownResult.sweep.sources, source => source.source === 'comments'),
        ),
      ).toMatchObject({
        complete: false,
        error: {code: 'provider-shape'},
      });
      expect(JSON.stringify(unknownResult)).not.toContain(secretBody);
      expect(
        EffectArray.every(unknownResult.blockers, blocker => blocker.code.length <= 64 && blocker.source.length <= 32),
      ).toBe(true);
    }),
  );
});

describe('native pull mergeability projection', () => {
  effectIt.effect('propagates final PR truth and start/end base without extra requests', () =>
    Effect.gen(function* () {
      let reads = 0;
      const fake = harness((args, input, call, now) =>
        Effect2.pipe(apiEndpoint(args), EffectString.endsWith('/pulls/7'))
          ? {
              headers: {etag: '"new-pull"'},
              body: {
                ...pull(),
                base: {sha: Effect2.pipe(++reads === 1 ? 'c' : 'd', EffectString.repeat(40))},
                mergeable: reads === 1 ? true : false,
              },
            }
          : defaultReply(args, input, call, now),
      );
      const result = yield* fake.sweep();
      expect(result.sweep).toMatchObject({
        base: Effect2.pipe('d', EffectString.repeat(40)),
        startedBase: Effect2.pipe('c', EffectString.repeat(40)),
        mergeable: false,
      });
      expect(fake.calls).toHaveLength(7);
      expect(result.metrics.requests).toBe(7);
    }),
  );
  effectIt.effect('refreshes legacy pull once in the scheduled request and preserves explicit null across 304', () =>
    Effect.gen(function* () {
      const seeded = yield* harness().sweep();
      const legacy: NativeWatchProviderCache = {
        pages: EffectArray.map(seeded.cache.pages, page =>
          page.key === 'pull' ? {...page, projection: {...page.projection, pull: {head, state: 'open'}}} : page,
        ),
      };
      let reads = 0;
      const fake = harness((args, input, call, now) => {
        if (!Effect2.pipe(apiEndpoint(args), EffectString.endsWith('/pulls/7')))
          return defaultReply(args, input, call, now);
        reads++;
        if (reads === 1) {
          expect(
            EffectArray.some(
              args,
              arg =>
                Effect2.pipe(arg, EffectString.startsWith('If-None-Match:')) ||
                Effect2.pipe(arg, EffectString.startsWith('If-Modified-Since:')),
            ),
          ).toBe(false);
          return {
            headers: {etag: '"fresh"'},
            body: {...pull(), base: {sha: Effect2.pipe('c', EffectString.repeat(40))}},
          };
        }
        expect(args).toContain('If-None-Match: "fresh"');
        return {status: 304, body: ''};
      });
      const result = yield* fake.sweep(legacy);
      expect(fake.calls).toHaveLength(7);
      expect(result.sweep).toMatchObject({
        base: Effect2.pipe('c', EffectString.repeat(40)),
        startedBase: Effect2.pipe('c', EffectString.repeat(40)),
        mergeable: null,
      });
      expect(
        EffectOption.getOrUndefined(EffectArray.findFirst(result.cache.pages, page => page.key === 'pull'))?.projection
          .pull,
      ).toMatchObject({mergeable: null});
      const cached = harness((args, input, call, now) =>
        Effect2.pipe(apiEndpoint(args), EffectString.endsWith('/pulls/7'))
          ? {status: 304, body: ''}
          : defaultReply(args, input, call, now),
      );
      const next = yield* cached.sweep(result.cache);
      expect(next.sweep.mergeable).toBeNull();
      expect(cached.calls).toHaveLength(7);
    }),
  );
  for (const metadata of [{mergeable: 'dirty'}, {mergeable: 0}, {base: {sha: 'invalid'}}]) {
    effectIt.effect('rejects malformed PR metadata ' + JSON.stringify(metadata), () =>
      Effect.gen(function* () {
        const fake = harness((args, input, call, now) =>
          Effect2.pipe(apiEndpoint(args), EffectString.endsWith('/pulls/7'))
            ? {body: {...pull(), ...metadata}}
            : defaultReply(args, input, call, now),
        );
        const result = yield* fake.sweep().pipe(Effect.result);
        expect(result._tag).toBe('Failure');
        if (result._tag === 'Failure') expect(result.failure.code).toBe('provider-shape');
        expect(fake.calls).toHaveLength(1);
      }),
    );
  }
});

effectIt.effect('binds an existing PR receipt to exact source, destination and state without provider mutation', () =>
  Effect.gen(function* () {
    const original = {
      number: 7,
      url: pr,
      baseRepository: 'example/project',
      headRepository: 'Example/Project',
      baseBranch: 'main',
      headBranch: 'feature/work',
      headSha: head,
      state: 'open',
      merged: false,
      mergeCommit: null,
    };
    let raw: Record<string, unknown> = original;
    let calls = 0;
    const command = CommandExecutor.of({
      execute: (executable, args, options) => {
        expect(executable).toBe('gh');
        expect(args).toContain('GET');
        expect(args).not.toContain('POST');
        expect(options?.maxOutputBytes).toBe(16_384);
        calls++;
        return Effect.succeed({exitCode: 0, stderr: '', stdout: JSON.stringify(raw)});
      },
      executeStreaming: () => Effect.die('Unexpected streaming'),
    });
    const expected = {head, baseBranch: 'main', headBranch: 'feature/work'};
    const observe = () => verifyNativeWatchBoundPr(pr, expected).pipe(Effect.provideService(CommandExecutor, command));
    expect(yield* observe()).toEqual({
      url: pr,
      headSha: head,
      baseBranch: 'main',
      headBranch: 'feature/work',
      state: 'open',
    });
    for (const drift of [
      {headSha: pushedHead},
      {baseBranch: 'other'},
      {headBranch: 'other'},
      {baseRepository: 'foreign/project'},
      // A PR from a fork, or from a deleted head repository, is not the same-repository PR.
      {headRepository: 'fork/project'},
      {headRepository: null},
      {url: 'https://github.com/foreign/project/pull/7'},
      {number: 8},
    ]) {
      raw = {...original, ...drift};
      const result = yield* observe().pipe(Effect.result);
      expect(result._tag).toBe('Failure');
      if (result._tag === 'Failure') expect(result.failure.code).toBe('watch-binding-drift');
    }
    raw = {...original, state: 'closed', merged: true, mergeCommit: pushedHead};
    expect(yield* observe()).toMatchObject({state: 'merged', mergeCommit: pushedHead});
    expect(
      (yield* verifyNativeWatchBoundPr(pr, {...expected, state: 'open'}).pipe(
        Effect.provideService(CommandExecutor, command),
        Effect.result,
      ))._tag,
    ).toBe('Failure');
    expect(calls).toBe(11);
  }),
);

effectIt.effect(
  'reuses before/after sweep PR observations for exact candidate destination and counts every request',
  () =>
    Effect.gen(function* () {
      const bound = {head, baseBranch: 'main', headBranch: 'feature/work'};
      let pulls = 0;
      let drift = false;
      const h = harness((args, input, call, now) => {
        if (apiEndpoint(args) === 'repos/example/project/pulls/7') {
          pulls++;
          return {
            body: {
              ...pull(drift && pulls === 2 ? pushedHead : head),
              number: 7,
              html_url: pr,
              base: {sha: pushedHead, ref: 'main', repo: {full_name: 'example/project'}},
              head: {sha: drift && pulls === 2 ? pushedHead : head, ref: 'feature/work'},
            },
          };
        }
        return defaultReply(args, input, call, now);
      });
      const observed = yield* h.sweep(undefined, bound);
      expect(pulls).toBe(2);
      expect(observed.metrics.requests).toBe(h.calls.length);
      expect(observed.sweep.head).toBe(head);
      pulls = 0;
      drift = true;
      expect(yield* h.sweep(undefined, bound).pipe(Effect.result)).toMatchObject({
        failure: {code: 'watch-binding-drift'},
      });
    }),
);

effectIt.effect(
  'keeps transient sweep unavailability retryable and accepts the same exact candidate after recovery',
  () =>
    Effect.gen(function* () {
      let transient = true;
      const h = harness((args, input, call, now) => {
        if (apiEndpoint(args) === 'repos/example/project/pulls/7') {
          if (transient) {
            transient = false;
            return {status: 503, body: {message: 'temporary'}};
          }
          return {
            body: {
              ...pull(),
              number: 7,
              html_url: pr,
              base: {sha: pushedHead, ref: 'main', repo: {full_name: 'example/project'}},
              head: {sha: head, ref: 'feature/work'},
            },
          };
        }
        return defaultReply(args, input, call, now);
      });
      const expected = {head, baseBranch: 'main', headBranch: 'feature/work'};
      expect(yield* h.sweep(undefined, expected).pipe(Effect.result)).toMatchObject({
        failure: {code: 'provider-server', retryable: true},
      });
      expect((yield* h.sweep(undefined, expected)).sweep.head).toBe(head);
    }),
);
