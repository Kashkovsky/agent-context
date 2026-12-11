import {Array as EffectArray, Option, Schema, String as EffectString} from 'effect';
import {constantTimeHexEqual, hmacSha256HexWithTextKey} from '@threadnote/platform/hmac';
import {normalizeGitRemoteUrl} from '@threadnote/remote-memory/git/canonical_store';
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
 * the same time wherever the digests differ. An empty secret, no header, or another algorithm never matches.
 */
export function githubSignatureMatches(secret: string, body: Uint8Array, header: string | undefined): boolean {
  if (secret.length === 0 || header === undefined) return false;
  const trimmed = EffectString.trim(header);
  if (!EffectString.startsWith(SIGNATURE_PREFIX)(trimmed)) return false;
  return constantTimeHexEqual(
    hmacSha256HexWithTextKey(secret, body),
    EffectString.toLowerCase(EffectString.slice(SIGNATURE_PREFIX.length)(trimmed)),
  );
}

/** A Git remote in the form that compares HTTPS, SSH and scp-style forms of one repository; GitHub names ignore case. */
const remoteName = (remote: string) => EffectString.toLowerCase(normalizeGitRemoteUrl(remote));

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
      const normalized = url === undefined ? '' : remoteName(url);
      return normalized.length === 0 ? [] : [normalized];
    }),
  );
  return EffectArray.flatMap(shares, share => {
    const normalized = share.remote === undefined ? '' : remoteName(share.remote);
    return normalized.length > 0 && names.has(normalized) ? [share.id] : [];
  });
}

const PublishNotification = Schema.Struct({
  share: Schema.String.check(Schema.isPattern(/^(?!\.+$)[a-z0-9][a-z0-9._-]*$/u)),
});
const decodePublishNotification = Schema.decodeUnknownOption(Schema.fromJsonString(PublishNotification));

/** The share ID of a publish notification body, or `undefined` when the body is not `{"share": "<id>"}`. */
export const publishNotificationShare = (body: string): string | undefined =>
  Option.getOrUndefined(Option.map(decodePublishNotification(body), notification => notification.share));
