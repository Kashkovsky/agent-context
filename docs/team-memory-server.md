# Team memory server operator guide

This guide is for the operator of the Threadnote team memory server in phase 1. The server gives remote agents, such as
Cursor Cloud agents, the memory tools `recall_context`, `read_context`, `list_context`, `remember_context`, and
`memory_write_status` through one MCP Gateway catalog entry. The agents need no Threadnote installation, no share
clone, and no repository credential.

The platform manifests (Deployment, Service, volume, secrets, and scrape config) live in the company deployment
repository. This guide gives the values that they must have.

## Phase 1 rules

- Run one pod. It runs every role (`--role all`): the HTTP tools, the writer, the change feed, and the snapshots.
- Every request resolves to the shared `gateway` principal, and every configured share is allowed.
- Serve only the `threadnote` share and one team share. Do not add a third share in phase 1.
- Server commits use the GitHub App bot as author. Laptop publishes keep the real author of the person.
- Memory metadata records the client name from `X-Forwarded-User-Agent` in `source_agent_client` with the prefix
  `unverified:`. The gateway does not prove the name.

## Image

Build the image from `deploy/team-memory/Dockerfile` at the repository root. The image is not part of the laptop
release payload.

```sh
docker build -f deploy/team-memory/Dockerfile \
  --build-arg THREADNOTE_VERSION=<version> \
  --build-arg THREADNOTE_RELEASE_SHA256=<sha256> \
  -t <registry>/threadnote-team-memory:<version> .
```

- `THREADNOTE_VERSION` is the published release, without the `v`. It is required.
- `THREADNOTE_RELEASE_SHA256` is the checksum of `threadnote-linux-x64.tar.gz` (or `-arm64`) from the `.sha256`
  asset of the release. It is required. The build fails when the archive has a different checksum.
- `THREADNOTE_MODEL_SHA256` has the checksum of the bundled core embedding model as its default. The build fails when
  the release does not bundle that model. Change it only with a release that changes the model.
- Build one architecture per build, because the release checksum is per archive.

Before you build, set the App slug and the bot user ID in `deploy/team-memory/gitconfig`. The image installs this
file as `/etc/gitconfig`, with the Git credential helper `git-credential-token-file`. The image runs
`threadnote serve --http --role all` as the non-root user `10001` on port 8080. The admin routes listen on the loopback
port 8081 only.

## Configuration

The image reads `/etc/threadnote/team-memory/config.json`. Mount it from a ConfigMap. Relative file paths in the
config resolve from the directory of the config file.

```json
{
  "version": 1,
  "bearerTokenFile": "/var/run/secrets/threadnote/bearer/token",
  "gitTokenFile": "/var/run/secrets/threadnote/git-token/token",
  "objectStore": {"bucket": "<bucket>", "prefix": "<deployment>", "region": "<region>"},
  "shares": [
    {"id": "threadnote", "remote": "https://github.com/<org>/threadnote-memory.git"},
    {"id": "<team>", "remote": "https://github.com/<org>/<team>-memory.git"}
  ]
}
```

- `bearerTokenFile`: the token that MCP Gateway sends. The server reads the file again when it changes.
- `gitTokenFile`: the GitHub App installation token. The writer exports its age. Set the same path in the environment
  variable `THREADNOTE_GIT_TOKEN_FILE`, which the credential helper reads. The image sets the default path above.
- `objectStore`: the S3 bucket for the change feed and the snapshots. The writer does not start without it.
- `limits` is optional. A change of `limits` applies only after a restart. Other config changes apply without a
  restart.

### Object store credentials

The server uses the Bun S3 client. It reads credentials only from the environment: `AWS_ACCESS_KEY_ID`,
`AWS_SECRET_ACCESS_KEY`, `AWS_SESSION_TOKEN`, and `AWS_REGION` (the `S3_` names also work). It does not read AWS profile
files, instance metadata, or web identity tokens. Thus IRSA and EKS Pod Identity do not work in phase 1. Put an access
key of a user that can only read and write the bucket prefix in a Kubernetes secret, give it to the pod as environment
variables, and rotate it on your normal schedule.

### Local object store

A local directory object store (`"objectStore": {"directory": "<path>"}`) does not survive the loss of the machine.
The writer refuses it unless `THREADNOTE_TEAM_MEMORY_ALLOW_LOCAL_OBJECT_STORE=1` is set. Use it only for local runs and
tests, never in the pilot.

## Git credentials and token rotation

1. Create one GitHub App with `contents: write` and install it only on the share repositories.
2. Let External Secrets make a new installation token every 30 minutes. An installation token expires after one
   hour.
3. Mount the secret as a volume, not as an environment variable and not with `subPath`. The kubelet then replaces the
   file when the secret changes.
4. The credential helper reads the file on each fetch and push. A new token takes effect on the next Git call without a
   restart.

To rotate the App private key, make a new key in the App settings, update the External Secrets source, wait for the
next token, and then delete the old key. To stop all access at once, suspend the App installation.

## Catalog entry

Add one MCP Gateway catalog entry with the name `threadnote`. It points to `http://<service>:8080/mcp` and sends the
bearer token from `bearerTokenFile`. The entry does not change when you add a share.

## Add a team share

1. Install the GitHub App on the share repository.
2. Add one entry to `shares` in the config, with the `id` and the HTTPS `remote`.
3. Roll out the config change like any config change. The server clones the share within about 15 seconds. You do not
   create a new deployment, and the catalog entry does not change.
4. Read `/readyz`. It names a share that is not served yet.

Keep the phase 1 limit: the `threadnote` share and one team share.

## Health and alerts

- `/healthz` answers when the process runs. `/readyz` answers when every configured share is served.
- `/healthz/shares` (bearer token) gives the health of each share: `healthy`, `degraded`, or `stuck`, and the
  `pendingRestores` count of a volume recovery.
- `/metrics` (bearer token) gives the Prometheus metrics.

Load `deploy/team-memory/alerts.yaml` into Prometheus. Name the scrape job of the writer pod
`threadnote-team-memory-writer`, or change the job label in the writer-down rule.

| Alert          | Condition                                                  | Severity |
| -------------- | ---------------------------------------------------------- | -------- |
| Share stuck    | A share is `stuck` for 1 minute                            | page     |
| Writer down    | No writer scrape for 2 minutes                             | page     |
| Token failure  | A push fails with 401 after a retry in the last 15 minutes | ticket   |
| Token file old | The token file is older than 45 minutes, or unreadable     | ticket   |
| Share degraded | A share is `degraded` for 15 minutes                       | ticket   |
| Share conflict | A new share conflict in the last 5 minutes                 | notice   |

## Retry a stuck share

A share is `stuck` when Git rejects pushes permanently (for example, the App lost access), when a rebase cannot finish,
or when unpushed commits are too old or too many. A stuck share refuses writes. Reads continue.

1. Read `/healthz/shares` and the server log to find the cause.
2. Fix the cause, for example install the App on the repository again.
3. In the writer pod, run `threadnote serve admin retry-share <share>`.
4. Read `/healthz/shares` again. The share is `healthy` when the push succeeds.

To see a rebase conflict, run `threadnote serve admin conflicts <share>`, and `--id <conflict>` for both versions.
After you recover or drop the local version, run `threadnote serve admin resolve-conflict <share> --id <conflict>`.

## Upgrade

In phase 1, an upgrade restarts the one pod with the `Recreate` strategy. All tools are unavailable during the restart.
Tool calls fail until the new pod is ready, and then they succeed. A restart loses no acknowledged write: the writer
commits each durable write locally before its receipt, and on start it pushes the commits that the remote does not
have.

1. Build and push the image of the new release.
2. Change the image tag in the Deployment and roll it out.
3. Read `/readyz` and `/healthz/shares`.

Before a release that changes the handoff format, take an EBS snapshot of the writer volume. Handoffs are only on the
volume and in the object store, never in Git.

## Rollback

Roll back by a revert of the image tag in the deployment repository. If the older version cannot read the indexes, the
writer builds them again. A rollback across a handoff format change needs the EBS snapshot from before the upgrade.

## Volume recovery

When the writer starts on an empty volume, it restores the volume from the object store: the latest snapshot that
restores whole, and the change feed after it. Only a batch that was acknowledged but never uploaded is missing.

- Handoffs go back to the store at once.
- Durable memories that may be missing in Git wait in `threadnote/team-memory/recovery.json` until their share is
  served. `pendingRestores` in `/healthz/shares` counts them. New snapshots pause until the count is zero.
- When a share leaves the config before its restore finishes, the writer drops its restored memories and adds them to
  `threadnote/team-memory/recovery-dropped.json` on the volume. Read that file to recover them by hand.

## Handoff cleanup

The writer cleans up server handoffs a minute after the start and then once a day. A pass changes only handoffs on the
volume, never a durable memory. It archives an active handoff by the retention rules (and a pending or blocked one at 45
days), and deletes an archived handoff 30 days after its archive. Each change goes through the journal and the change
feed, so a volume recovery never brings a removed handoff back. A pass that fails runs again the next day.
