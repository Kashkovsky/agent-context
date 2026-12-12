import * as BunServices from '@effect/platform-bun/BunServices';
import {it as effectIt} from '@effect/vitest';
import {Effect, Fiber, Layer} from 'effect';
import {TestClock} from 'effect/testing';
import {expect} from 'vitest';
import {ChildEnvironmentPolicy} from '../../src/child-environment-policy.js';
import {CommandExecutor, type CommandSessionOptions} from '../../src/command.js';
import {RuntimeEntrypoint} from '../../src/runtime-entrypoint.js';
import {SystemInfo} from '../../src/system.js';

const policy = Layer.succeed(ChildEnvironmentPolicy, {
  preserveIntendedChild: value => value,
  sanitizeExternal: value => value,
});
const system = SystemInfo.layer.pipe(
  Layer.provide(Layer.merge(Layer.succeed(RuntimeEntrypoint, {developmentEntrypoint: import.meta.path}), policy)),
);
const layer = CommandExecutor.layer.pipe(Layer.provideMerge(Layer.mergeAll(BunServices.layer, system, policy)));

// Answers each line with its own pid and text. `slow` stalls, `big` writes a long line, `last` exits after its
// answer, `stray` writes an extra line right after its answer, `IGNORE_EOF` keeps the child alive after stdin ends and `UNREQUESTED` writes a line before any request.
const worker = `
if (process.env.UNREQUESTED) process.stdout.write('unrequested\\n');
let pending = '';
process.stdin.on('data', chunk => {
  pending += chunk;
  for (let index = pending.indexOf('\\n'); index !== -1; index = pending.indexOf('\\n')) {
    const line = pending.slice(0, index);
    pending = pending.slice(index + 1);
    if (line === 'slow') continue;
    process.stdout.write(line === 'big' ? 'pri' + 'vate-' + 'x'.repeat(4096) + '\\n' : JSON.stringify({pid: process.pid, line}) + '\\n');
    if (line === 'stray') process.stdout.write('stray\\n');
    if (line === 'last') process.exit(0);
  }
});
process.stdin.on('end', () => { if (!process.env.IGNORE_EOF) process.exit(0); });
if (process.env.IGNORE_EOF) setInterval(() => undefined, 1000);
`;

const sessionOptions = (env?: NodeJS.ProcessEnv): CommandSessionOptions => ({
  ...(env === undefined ? {} : {env: {...process.env, ...env}}),
  forceKillAfterMilliseconds: 0,
  verifyOwnedProcessExit: process.platform === 'win32' ? 'leader' : 'group',
});

const open = (env?: NodeJS.ProcessEnv) =>
  Effect.gen(function* () {
    const command = yield* CommandExecutor;
    if (command.openSession === undefined) return yield* Effect.die('The live executor opens sessions.');
    return yield* command.openSession(process.execPath, ['-e', worker], sessionOptions(env));
  });

const text = (value: string) => new TextEncoder().encode(value);
const bounds = {maxOutputBytes: 1024, timeoutMs: 5_000};

effectIt.layer(layer)('command session', it => {
  it.effect('serves ordered requests from one child that exits on its own when stdin ends', () =>
    Effect.gen(function* () {
      const session = yield* open();
      const first = JSON.parse(yield* session.request(text('one'), bounds));
      const second = JSON.parse(yield* session.request(text('two'), bounds));
      expect([first.line, second.line]).toEqual(['one', 'two']);
      expect(second.pid).toBe(first.pid);
      expect(session.processId).toBe(first.pid);
      yield* session.close;
      expect(session.usable()).toBe(false);
      const system = yield* SystemInfo;
      expect(system.isProcessRunning(first.pid)).toBe(false);
    }).pipe(TestClock.withLive),
  );

  it.effect('kills the child on a timeout, an output limit or an interruption and refuses later requests', () =>
    Effect.gen(function* () {
      const system = yield* SystemInfo;
      const unbounded = {maxOutputBytes: 1024, timeoutMs: 0};
      for (const [input, options, outcome] of [
        ['slow', {maxOutputBytes: 1024, timeoutMs: 200}, 'CommandTimedOut'],
        ['big', bounds, 'CommandOutputLimitExceeded'],
        ['slow', unbounded, 'interrupted'],
      ] as const) {
        const session = yield* open();
        const {pid} = JSON.parse(yield* session.request(text('ready'), bounds));
        if (outcome === 'interrupted') {
          const fiber = yield* Effect.forkChild(session.request(text(input), options));
          yield* Effect.sleep(100);
          yield* Fiber.interrupt(fiber);
        } else {
          const error = yield* session.request(text(input), options).pipe(Effect.flip);
          expect(error._tag).toBe(outcome);
          // Output is never copied into a failure; the script builds this text at runtime.
          expect(JSON.stringify(error)).not.toContain('private-');
        }
        expect(system.isProcessRunning(pid)).toBe(false);
        expect(session.usable()).toBe(false);
        expect((yield* session.request(text('again'), bounds).pipe(Effect.flip))._tag).toBe('CommandFailed');
        // A fresh session serves the next request.
        const next = yield* open();
        expect(JSON.parse(yield* next.request(text('again'), bounds)).pid).not.toBe(pid);
        yield* next.close;
      }
    }).pipe(TestClock.withLive),
  );

  it.effect('kills a child that outlives its closed stdin and verifies its exit', () =>
    Effect.gen(function* () {
      const command = yield* CommandExecutor;
      if (command.openSession === undefined) return yield* Effect.die('The live executor opens sessions.');
      const session = yield* command.openSession(process.execPath, ['-e', worker], sessionOptions({IGNORE_EOF: '1'}));
      const {pid} = JSON.parse(yield* session.request(text('one'), bounds));
      yield* session.close;
      const system = yield* SystemInfo;
      expect(system.isProcessRunning(pid)).toBe(false);
    }).pipe(TestClock.withLive),
  );

  it.effect('stops serving after its child exits and after output that no request asked for', () =>
    Effect.gen(function* () {
      const system = yield* SystemInfo;
      const session = yield* open();
      const {pid} = JSON.parse(yield* session.request(text('last'), bounds));
      while (session.usable()) yield* Effect.sleep(10);
      // The session retires when the child's output ends, which can come a moment before the child exits.
      for (let waited = 0; system.isProcessRunning(pid) && waited < 5_000; waited += 10) yield* Effect.sleep(10);
      expect(system.isProcessRunning(pid)).toBe(false);
      yield* session.close;
      const chatty = yield* open({UNREQUESTED: '1'});
      // The unrequested line alone makes the session unusable, so a caller replaces it before its next request.
      while (chatty.usable()) yield* Effect.sleep(10);
      expect((yield* chatty.request(text('one'), bounds).pipe(Effect.flip))._tag).toBe('CommandFailed');
      yield* chatty.kill;
      expect(system.isProcessRunning(chatty.processId)).toBe(false);
      // A stray line that arrives while its request settles also retires the session.
      const trailing = yield* open();
      JSON.parse(yield* trailing.request(text('stray'), bounds));
      yield* Effect.sleep(50);
      expect(trailing.usable()).toBe(false);
      yield* trailing.kill;
      expect(system.isProcessRunning(trailing.processId)).toBe(false);
    }).pipe(TestClock.withLive),
  );
});
