import {Cause, Console, Duration, Effect, Option, Schema, String as EffectString} from 'effect';
import * as FetchHttpClient from 'effect/http/FetchHttpClient';
import * as HttpClient from 'effect/http/HttpClient';
import * as HttpClientRequest from 'effect/http/HttpClientRequest';
import {SystemInfo} from '@threadnote/platform/system';

/**
 * The publish notification endpoint of the team memory server, for example
 * `https://team-memory.example/notifications/share-published`. Without it, a publish sends no notification.
 */
export const SHARE_PUBLISH_NOTIFY_URL_ENV = 'THREADNOTE_SHARE_PUBLISH_NOTIFY_URL';

/** A notification never delays a publish by more than this. */
export const SHARE_PUBLISH_NOTIFICATION_TIMEOUT_MILLISECONDS = 3000;

export class SharePublishNotificationTimeout extends Schema.TaggedError<
  SharePublishNotificationTimeout,
  {readonly brand: unique symbol}
>()('SharePublishNotificationTimeout', {message: Schema.String}) {}

/** The configured notification endpoint, or `undefined` when none is set. */
export const sharePublishNotificationEndpoint = Effect.gen(function* () {
  const value = (yield* SystemInfo).environment()[SHARE_PUBLISH_NOTIFY_URL_ENV];
  const trimmed = value === undefined ? '' : EffectString.trim(value);
  return trimmed.length === 0 ? undefined : trimmed;
});

/**
 * Sends one publish notification: a POST whose JSON body carries only the share ID. A status outside 2xx, a
 * network error, or no answer within the timeout fails.
 */
export const sendSharePublishNotification = (endpoint: string, share: string) =>
  Effect.gen(function* () {
    const client = HttpClient.filterStatusOk(yield* HttpClient.HttpClient);
    const request = HttpClientRequest.post(endpoint).pipe(
      HttpClientRequest.bodyText(JSON.stringify({share}), 'application/json'),
    );
    yield* Effect.scoped(client.execute(request));
  }).pipe(
    Effect.timeoutOrElse({
      duration: Duration.millis(SHARE_PUBLISH_NOTIFICATION_TIMEOUT_MILLISECONDS),
      orElse: () =>
        Effect.fail(
          SharePublishNotificationTimeout.make({
            message: `No answer within ${SHARE_PUBLISH_NOTIFICATION_TIMEOUT_MILLISECONDS} ms.`,
          }),
        ),
    }),
  );

/**
 * Tells the team memory server that a share changed, after a successful push of `threadnote share publish`. It runs
 * only when an endpoint is configured. A failure logs a warning and never fails the publish: the server reconcile
 * check finds the change later. A caller may provide its own HTTP client; otherwise the fetch client is used.
 */
export const notifySharePublished = (share: string) =>
  Effect.gen(function* () {
    const endpoint = yield* sharePublishNotificationEndpoint;
    if (endpoint === undefined) return;
    const provided = yield* Effect.serviceOption(HttpClient.HttpClient);
    const send = sendSharePublishNotification(endpoint, share);
    yield* (
      Option.isSome(provided)
        ? send
        : // oxlint-disable-next-line effecttsgo/strict-effect-provide -- One request at the end of a CLI publish.
          send.pipe(Effect.provide(FetchHttpClient.layer))
    ).pipe(
      Effect.catchCause(cause =>
        Cause.hasInterrupts(cause)
          ? Effect.interrupt
          : Console.error(
              `Warning: the team memory server was not notified of the publish to ${share}; it finds the change within 10 minutes. (${EffectString.split('\n')(Cause.pretty(cause))[0] ?? 'unknown error'})`,
            ),
      ),
    );
  });
