import {Console, Duration, Effect, Layer, String as EffectString} from 'effect';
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

const LOOPBACK_HOSTS = new Set(['localhost', '[::1]']);

/** Only `https:`, or `http:` to a loopback host, so a share ID never crosses the network in clear text. */
export const isAllowedSharePublishNotificationEndpoint = (endpoint: string) => {
  if (!URL.canParse(endpoint)) return false;
  const url = new URL(endpoint);
  if (url.username.length > 0 || url.password.length > 0) return false;
  if (url.protocol === 'https:') return true;
  const host = EffectString.toLowerCase(url.hostname);
  return url.protocol === 'http:' && (LOOPBACK_HOSTS.has(host) || /^127(?:\.\d{1,3}){3}$/u.test(host));
};

/** An endpoint that is not allowed is reported once per process. */
let warnedInvalidEndpoint = false;

/** The configured notification endpoint, or `undefined` when none is set. */
export const sharePublishNotificationEndpoint = Effect.gen(function* () {
  const value = (yield* SystemInfo).environment()[SHARE_PUBLISH_NOTIFY_URL_ENV];
  const trimmed = value === undefined ? '' : EffectString.trim(value);
  return trimmed.length === 0 ? undefined : trimmed;
});

/**
 * Sends one publish notification: a POST whose JSON body carries only the share ID. Redirects are not followed, so
 * the body never goes to another host. A status outside 2xx, a network error, or no answer within the timeout fails.
 */
export const sendSharePublishNotification = (endpoint: string, share: string) =>
  Effect.gen(function* () {
    const client = HttpClient.filterStatusOk(yield* HttpClient.HttpClient);
    const request = HttpClientRequest.post(endpoint).pipe(
      HttpClientRequest.bodyText(JSON.stringify({share}), 'application/json'),
    );
    yield* Effect.scoped(client.execute(request));
  }).pipe(
    Effect.provideService(FetchHttpClient.RequestInit, {credentials: 'omit', redirect: 'manual'}),
    Effect.timeout(Duration.millis(SHARE_PUBLISH_NOTIFICATION_TIMEOUT_MILLISECONDS)),
  );

/**
 * Tells the team memory server that a share changed, after a successful push of `threadnote share publish`. It runs
 * only when an endpoint is configured, and an endpoint that is not `https:` or loopback `http:` is skipped with a
 * warning. A failure logs a warning and never fails the publish: the server reconcile check finds the change later.
 * It sends with the fetch client; tests replace `FetchHttpClient.Fetch`.
 */
export const notifySharePublished = (share: string) =>
  Effect.gen(function* () {
    const endpoint = yield* sharePublishNotificationEndpoint;
    if (endpoint === undefined) return;
    if (!isAllowedSharePublishNotificationEndpoint(endpoint)) {
      if (warnedInvalidEndpoint) return;
      warnedInvalidEndpoint = true;
      yield* Console.error(
        `Warning: ${SHARE_PUBLISH_NOTIFY_URL_ENV} must be an https: URL, or http: to a loopback host; no notification was sent.`,
      );
      return;
    }
    const client = yield* Effect.scoped(Layer.build(FetchHttpClient.layer));
    yield* sendSharePublishNotification(endpoint, share).pipe(
      Effect.provideContext(client),
      Effect.catch(error =>
        Console.error(
          `Warning: the team memory server was not notified of the publish to ${share}; it finds the change within 10 minutes. (${EffectString.split('\n')(error.message)[0] ?? 'unknown error'})`,
        ),
      ),
    );
  });
