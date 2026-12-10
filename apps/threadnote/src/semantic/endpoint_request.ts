import {Effect, Option, Schema} from 'effect';
import {fromPromiseInterruptible} from '@threadnote/platform/errors';
import type {SemanticRequest} from './coordinator.js';
import {LspFault} from './lsp_transport.js';

/** A bounded status probe of a live coordinator, or a shutdown that it accepted; any failure gives false. */
export const semanticEndpointReplies = (
  socket: string,
  token: string,
  operation: 'status' | 'shutdown',
  milliseconds: number,
) =>
  requestSemanticEndpoint(socket, token, {operation}).pipe(
    Effect.timeoutOption(milliseconds),
    Effect.map(result => {
      const reply = Option.getOrUndefined(result);
      if (typeof reply !== 'object' || reply === null) return false;
      return operation === 'status'
        ? Reflect.get(reply, 'experimental') === true
        : Reflect.get(reply, 'status') === 'shutting-down';
    }),
    Effect.orElseSucceed(() => false),
  );
/** Promise conversion is limited to this local OS IPC boundary; cancellation aborts the HTTP request. */
export function requestSemanticEndpoint(socket: string, token: string, body: SemanticRequest, capability?: string) {
  return fromPromiseInterruptible(
    async signal => {
      const response = await fetch('http://threadnote.semantic/', {
        unix: socket,
        method: 'POST',
        signal,
        headers: {
          authorization: `Bearer ${token}`,
          'content-type': 'application/json',
          ...(capability ? {'x-threadnote-view': capability} : {}),
        },
        body: JSON.stringify(body),
      });
      const reader = response.body?.getReader();
      if (!reader) throw LspFault.make({code: 'protocol'});
      const decoder = new TextDecoder('utf-8', {fatal: true});
      let text = '';
      let bytes = 0;
      try {
        for (;;) {
          const chunk = await reader.read();
          if (chunk.done) break;
          bytes += chunk.value.length;
          if (bytes > 32 * 1024 * 1024) {
            await reader.cancel();
            throw LspFault.make({code: 'capacity'});
          }
          text += decoder.decode(chunk.value, {stream: true});
        }
        text += decoder.decode();
      } finally {
        reader.releaseLock();
      }
      const json: unknown = JSON.parse(text);
      return json;
    },
    error => (Schema.is(LspFault)(error) ? error : LspFault.make({code: 'protocol'})),
  ).pipe(
    Effect.timeoutOption(45000),
    Effect.flatMap(result =>
      Option.isSome(result)
        ? Schema.decodeUnknownEffect(Schema.Json)(result.value).pipe(
            Effect.mapError(() => LspFault.make({code: 'protocol'})),
          )
        : Effect.fail(LspFault.make({code: 'timeout'})),
    ),
  );
}
