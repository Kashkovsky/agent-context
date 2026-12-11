import {Array as EffectArray, Option, Schema, String as EffectString} from 'effect';
import {constantTimeHexEqual, hmacSha256HexWithTextKey} from '@threadnote/platform/hmac';
import type {TeamMemoryShare} from './config.js';

/** The optional GitHub push webhook route. It is served only when the config names a webhook secret file. */
export const TEAM_MEMORY_GITHUB_WEBHOOK_PATH = '/webhooks/github';
/** The publish notification route of `threadnote share publish`; its body is `{"share": "<id>"}`. */
export const TEAM_MEMORY_PUBLISH_NOTIFICATION_PATH = '/notifications/share-published';
/** The largest publish notification body: it carries only the share ID. */
export const TEAM_MEMORY_PUBLISH_NOTIFICATION_MAX_BYTES = 1024;

const SIGNATURE_PREFIX = 'sha256=';

/**
 * True when `X-Hub-Signature-256` is the HMAC-SHA256 of the raw body with the webhook secret. The comparison takes
 * the same time wherever the digests differ. No secret, no header, or another algorithm never matches.
 */
export function githubSignatureMatches(
  secret: string | undefined,
  body: Uint8Array,
  header: string | undefined,
): boolean {
  if (secret === undefined || secret.length === 0 || header === undefined) return false;
  const trimmed = EffectString.trim(header);
  if (!EffectString.startsWith(SIGNATURE_PREFIX)(trimmed)) return false;
  return constantTimeHexEqual(
    hmacSha256HexWithTextKey(secret, body),
    EffectString.toLowerCase(EffectString.slice(SIGNATURE_PREFIX.length)(trimmed)),
  );
}

/**
 * A Git remote as `host/owner/repository`, lower case, without a scheme, user, port, or `.git`, so the HTTPS, SSH and
 * scp-style forms of one repository compare equal. `undefined` for a local path or a remote that does not parse.
 */
export function normalizeGitRemote(remote: string): string | undefined {
  const trimmed = EffectString.toLowerCase(EffectString.trim(remote));
  const scp = /^(?:[^@/\s]+@)?(?<host>[^:/\s]+):(?!\/)(?<path>.+)$/u.exec(trimmed);
  let host: string | undefined;
  let path: string | undefined;
  if (scp?.groups !== undefined && !/^[a-z][a-z0-9+.-]*:\/\//u.test(trimmed)) {
    host = scp.groups.host;
    path = scp.groups.path;
  } else {
    if (!URL.canParse(trimmed)) return undefined;
    const url = new URL(trimmed);
    if (url.hostname.length === 0) return undefined;
    host = url.hostname;
    path = url.pathname;
  }
  const joined = EffectArray.join(
    EffectArray.filter(EffectString.split('/')(path), segment => segment.length > 0),
    '/',
  );
  const name = EffectString.endsWith('.git')(joined) ? EffectString.slice(0, -'.git'.length)(joined) : joined;
  return name.length === 0 ? undefined : `${host}/${name}`;
}

const PushPayload = Schema.Struct({
  repository: Schema.Struct({
    clone_url: Schema.optionalKey(Schema.String),
    git_url: Schema.optionalKey(Schema.String),
    html_url: Schema.optionalKey(Schema.String),
    ssh_url: Schema.optionalKey(Schema.String),
  }),
});
const decodePushPayload = Schema.decodeUnknownOption(Schema.fromJsonString(PushPayload));

/** The configured shares whose remote is the repository of a GitHub push payload. */
export function sharesOfGitHubPush(body: string, shares: readonly TeamMemoryShare[]): readonly string[] {
  const payload = decodePushPayload(body);
  if (Option.isNone(payload)) return [];
  const repository = payload.value.repository;
  const names = new Set(
    EffectArray.flatMap([repository.clone_url, repository.ssh_url, repository.git_url, repository.html_url], url => {
      const normalized = url === undefined ? undefined : normalizeGitRemote(url);
      return normalized === undefined ? [] : [normalized];
    }),
  );
  return EffectArray.flatMap(shares, share => {
    const normalized = share.remote === undefined ? undefined : normalizeGitRemote(share.remote);
    return normalized !== undefined && names.has(normalized) ? [share.id] : [];
  });
}

/** What the webhook route answers, and the shares that it signals. */
export interface GitHubWebhookOutcome {
  readonly status: 200 | 202 | 401 | 404;
  readonly body: Readonly<Record<string, unknown>>;
  readonly shares: readonly string[];
}

/**
 * Handles one GitHub webhook delivery. Without a configured secret the route does not exist (`404`). A signature
 * that does not verify gets `401` and signals nothing. A verified `ping` gets `200`; a verified `push` signals the
 * shares of its repository; any other event is accepted and ignored.
 */
export function handleGitHubWebhook(input: {
  readonly secret: string | undefined;
  readonly event: string | undefined;
  readonly signature: string | undefined;
  readonly body: Uint8Array;
  readonly shares: readonly TeamMemoryShare[];
}): GitHubWebhookOutcome {
  if (input.secret === undefined) return {body: {error: 'not-found'}, shares: [], status: 404};
  if (!githubSignatureMatches(input.secret, input.body, input.signature))
    return {body: {error: 'bad-signature'}, shares: [], status: 401};
  if (input.event === 'ping') return {body: {status: 'ok'}, shares: [], status: 200};
  if (input.event !== 'push') return {body: {status: 'ignored'}, shares: [], status: 202};
  const shares = sharesOfGitHubPush(new TextDecoder().decode(input.body), input.shares);
  return {body: {shares: shares.length, status: 'accepted'}, shares, status: 202};
}

const PublishNotification = Schema.Struct({
  share: Schema.String.check(Schema.isPattern(/^(?!\.+$)[a-z0-9][a-z0-9._-]*$/u)),
});
const decodePublishNotification = Schema.decodeUnknownOption(Schema.fromJsonString(PublishNotification));

/** The share ID of a publish notification body, or `undefined` when the body is not `{"share": "<id>"}`. */
export const publishNotificationShare = (body: string): string | undefined =>
  Option.getOrUndefined(Option.map(decodePublishNotification(body), notification => notification.share));
