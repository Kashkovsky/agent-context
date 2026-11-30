import {randomBytes} from 'node:crypto';
import {basename, dirname} from 'node:path';
import {Cause, Context, Effect, Exit} from 'effect';
import {
  runtimeClosePrivateWriterDirectory,
  runtimeOpenPrivateWriterDirectory,
  runtimePublishPrivateWriterFile,
  runtimeReadPrivateWriterFile,
  type RuntimePrivateWriterDirectory,
} from '@threadnote/platform/system';

type Phase =
  | 'host-query'
  | 'host-request'
  | 'coordinator-query'
  | 'attach'
  | 'configuration'
  | 'use'
  | 'java-runtime'
  | 'jdt-ready'
  | 'jdt-references';
type Edge = 'start' | 'ok' | 'failed' | 'interrupted';
type Event = {phase: Phase; edge: Edge; milliseconds: number};
type Trace = {started: number; events: Event[]};
const active = Context.Reference<Trace | undefined>('P11JavaArmPhase', {defaultValue: () => undefined});
const marker = 'p11-java-arm64-phase-v1';
const markerBytes = new TextEncoder().encode(marker);
const publish = (directory: RuntimePrivateWriterDirectory, file: string, bytes: Uint8Array) =>
  runtimePublishPrivateWriterFile(directory, file, bytes, {
    mode: 'exclusive',
    nonce: randomBytes(16).toString('hex'),
    assertCurrentSync: () => {},
  }).status;

function withStage<A>(read: (directory: RuntimePrivateWriterDirectory) => A): A | undefined {
  if (process.platform !== 'win32' || process.arch !== 'arm64') return undefined;
  const executable = process.execPath;
  const packageDirectory = dirname(executable);
  if (basename(executable) !== 'threadnote.exe' || basename(packageDirectory) !== 'extracted-release') return undefined;
  try {
    const directory = runtimeOpenPrivateWriterDirectory(dirname(packageDirectory));
    try {
      const observed = runtimeReadPrivateWriterFile(directory, marker, markerBytes.length);
      if (observed && new TextDecoder().decode(observed.bytes) === marker) return read(directory);
    } finally {
      runtimeClosePrivateWriterDirectory(directory);
    }
  } catch {
    // An unavailable trace has no effect on the query or cleanup.
  }
  return undefined;
}

const edge = (exit: Exit.Exit<unknown, unknown>): Edge =>
  Exit.isSuccess(exit) ? 'ok' : Cause.hasInterrupts(exit.cause) ? 'interrupted' : 'failed';

export const measureP11JavaArmPhase = <A, E, R>(phase: Phase | undefined, work: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const trace = yield* active;
    if (!trace || !phase) return yield* work;
    const mark = (state: Edge) => {
      if (trace.events.length < 24)
        trace.events.push({
          phase,
          edge: state,
          milliseconds: Math.min(300000, Math.floor(performance.now() - trace.started)),
        });
    };
    mark('start');
    return yield* work.pipe(Effect.onExit(exit => Effect.sync(() => mark(exit.pipe(edge)))));
  });

// Temporary CI only. Each role keeps its own first query, which may come from a different request.
export const traceP11JavaArmReferences = <A, E, R>(
  role: 'host' | 'coordinator',
  request: {language?: string; operation?: string; view?: unknown; cursor?: unknown},
  work: Effect.Effect<A, E, R>,
) =>
  Effect.suspend(() => {
    if (request.language !== 'java' || request.operation !== 'references' || request.view || request.cursor)
      return work;
    const slot = `${marker}-${role}`;
    // The first request keeps its slot even if a later request finishes first.
    if (withStage(directory => publish(directory, slot + '.claim', markerBytes)) !== 'published') return work;
    const trace: Trace = {started: performance.now(), events: []};
    return measureP11JavaArmPhase(role === 'host' ? 'host-query' : 'coordinator-query', work).pipe(
      Effect.provideService(active, trace),
      Effect.ensuring(
        Effect.sync(() => {
          if (trace.events.length === 0) return;
          const bytes = new TextEncoder().encode(JSON.stringify(trace.events));
          withStage(directory => publish(directory, slot + '.json', bytes));
        }),
      ),
    );
  });
