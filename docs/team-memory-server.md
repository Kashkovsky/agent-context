# Team memory server operator guide

This guide is for the operator of the Threadnote team memory server as a single server, and for the scaled deployment
with reader replicas and one writer (see
[Scaled deployment: readers and one writer](#scaled-deployment-readers-and-one-writer)). The server gives remote
agents, such as Cursor Cloud agents, the memory tools `recall_context`, `read_context`, `list_context`,
`remember_context`, and `memory_write_status` through one server entry of your MCP gateway or remote MCP client. The
agents need no Threadnote installation, no share clone, and no repository credential.

The platform manifests (Deployment, Service, volume, secrets, and scrape config) live in the company deployment
repository. This guide gives the values that they must have.

## Current limits

- Run one pod. It runs every role (`--role all`): the HTTP tools, the writer, the change feed, and the snapshots.
- Every request resolves to the shared `gateway` principal, and every configured share is allowed.
- Server commits use the GitHub App bot as author. Laptop publishes keep the real author of the person.
- Memory metadata records the client name from `X-Forwarded-User-Agent` in `source_agent_client` with the prefix
  `unverified:`. The gateway does not prove the name.
- The server does not read the checkout of a remote agent: `callerCwd` gives a handoff no project and no workspace
  scope, and a write with `codeRefs` is refused. Agents must pass `project` explicitly on each handoff write; the
  `threadnote-team-memory` skill of the Cursor plugin tells them to.

## Image

Build the image from `deploy/team-memory/Dockerfile` at the repository root. The image is not part of the laptop
release payload.

```sh
docker build -f deploy/team-memory/Dockerfile \
  --build-arg THREADNOTE_VERSION=<version> \
  --build-arg THREADNOTE_RELEASE_SHA256=<sha256> \
  --build-arg THREADNOTE_GIT_APP_SLUG=<app slug> \
  --build-arg THREADNOTE_GIT_APP_ID=<bot user id> \
  -t <registry>/threadnote-team-memory:<version> .
```

- `THREADNOTE_VERSION` is the published release, without the `v`. It is required.
- `THREADNOTE_RELEASE_SHA256` is the checksum of `threadnote-linux-x64.tar.gz` (or `-arm64`) from the `.sha256`
  asset of the release. It is required. The build fails when the archive has a different checksum.
- `THREADNOTE_MODEL_SHA256` has the checksum of the bundled core embedding model as its default. The build fails when
  the release does not bundle that model. Change it only with a release that changes the model.
- `THREADNOTE_GIT_APP_SLUG` and `THREADNOTE_GIT_APP_ID` are the slug of the GitHub App and the user ID of its bot
  account (`GET https://api.github.com/users/<slug>%5Bbot%5D` returns it). They are required. The build writes them
  into `deploy/team-memory/gitconfig`, which the image installs as `/etc/gitconfig`, so server commits have the author
  `<slug>[bot] <<id>+<slug>[bot]@users.noreply.github.com>`.
- Build one architecture per build, because the release checksum is per archive.

The image runs `threadnote serve --http --role all` as the non-root user `10001` on port 8080. The admin routes listen
on the loopback port 8081 only.

### Embedding model

Recall uses the bundled core embedding model (`bge-small-en-v1.5-q8`). The build checks that the release bundles it
with the pinned checksum. At each start, before it serves recall, the server installs the model from the executable
into the data home, verifies its checksum, and selects it. This needs no network, and a start with an installed model
only verifies it. If the install or the selection fails, `/readyz` answers 503 with the reason
`embedding-model-unavailable`, and the server log has the cause. Fix the cause and restart the pod. If the data home
already selects another embedding model, the server keeps that selection and installs that model instead. Only the core
model is in the executable: a data home that selects another model downloads it at start, so that pod needs network
egress to the model source.

### Pod security context

The volume of the data home must be writable by the user `10001`. Set this pod security context, so that the kubelet
gives a new volume to the group `10001`:

```yaml
securityContext:
  runAsUser: 10001
  runAsGroup: 10001
  runAsNonRoot: true
  fsGroup: 10001
containers:
  - name: threadnote
    securityContext:
      allowPrivilegeEscalation: false
      readOnlyRootFilesystem: true
      capabilities: {drop: [ALL]}
    volumeMounts:
      - {name: data, mountPath: /var/lib/threadnote}
      - {name: tmp, mountPath: /tmp}
```

With `readOnlyRootFilesystem`, mount an `emptyDir` at `/tmp` for Git and temporary files. The server writes only to the
data home and to `/tmp`.

## Configuration

The image reads `/etc/threadnote/team-memory/config.json`. Mount it from a ConfigMap. Relative file paths in the
config resolve from the directory of the config file.

```json
{
  "version": 1,
  "bearerTokenFile": "/var/run/secrets/threadnote/bearer/token",
  "objectStore": {"bucket": "<bucket>", "prefix": "<deployment>", "region": "<region>"},
  "shares": [
    {"id": "threadnote", "remote": "https://github.com/<org>/threadnote-memory.git"},
    {"id": "<team>", "remote": "https://github.com/<org>/<team>-memory.git"}
  ]
}
```

- `bearerTokenFile`: the token that your MCP gateway sends. The server reads the file again when it changes.
- The GitHub App installation token file is named by the environment variable `THREADNOTE_GIT_TOKEN_FILE`. The image
  sets it to `/var/run/secrets/threadnote/git-token/token`, which is also the default. The credential helper reads the
  token from it, and the writer exports its age.
- `objectStore`: the S3 bucket for the change feed and the snapshots. The server does not start without it.
- `writerUrl`: only for the scaled deployment reader role, the internal URL of the writer Service, for example
  `http://threadnote-writer:8080`. Give only the origin: a user name, a password, a path, a query, or a fragment is
  refused. Plain `http` is allowed for a Service in the cluster.
- `limits` is optional. A change of `limits` applies only after a restart. Other config changes apply without a
  restart.

### Object store credentials

The server uses the Bun S3 client. It reads credentials only from the environment: `AWS_ACCESS_KEY_ID`,
`AWS_SECRET_ACCESS_KEY`, `AWS_SESSION_TOKEN`, and `AWS_REGION` (the `S3_` names also work). It does not read AWS profile
files, instance metadata, or web identity tokens. Thus IRSA and EKS Pod Identity do not work. Put an access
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

The image config gives the helper to Git only for `https://github.com`, and the helper answers only a request with
`protocol=https` and `host=github.com`. Thus the token never goes to another host, a redirect target, or a proxy. The
server refuses a share `remote` that starts with `http://`.

The server sets the Git transport settings in each share clone: a low-speed limit for HTTPS, and a `core.sshCommand`
with `BatchMode`, a connect timeout, and keepalives for SSH. The clone setting wins over `GIT_SSH` and over a global
`core.sshCommand`. Only the environment variable `GIT_SSH_COMMAND` overrides it.

To rotate the App private key, make a new key in the App settings, update the External Secrets source, wait for the
next token, and then delete the old key. To stop all access at once, suspend the App installation.

## Server entry

Add one server entry to your MCP gateway or remote MCP client with the name `threadnote`. It points to
`http://<service>:8080/mcp` and sends the bearer token from `bearerTokenFile`. The entry does not change when you add a
share.

## Add a team share

1. Install the GitHub App on the share repository.
2. Add one entry to `shares` in the config, with the `id` and the HTTPS `remote`.
3. Roll out the config change like any config change. The server clones the share within about 15 seconds. You do not
   create a new deployment, and the server entry does not change.
4. Read `/readyz`. It names a share that is not served yet.

## Health and alerts

- `/healthz` answers when the process runs. `/readyz` answers when the embedding model is installed and every
  configured share is served.
- `/healthz/shares` (bearer token) gives the health of each share: `healthy`, `degraded`, or `stuck`, and the
  `pendingRestores` count of a volume recovery.
- `/metrics` (bearer token) gives the Prometheus metrics.

### Request log

The server writes one JSON line to stdout for each request to `/mcp`, with `"event": "mcp-request"`. Collect stdout
with your log pipeline. A line has these fields only:

| Field        | Value                                                                                                |
| ------------ | ---------------------------------------------------------------------------------------------------- |
| `timestamp`  | The end of the request (ISO 8601)                                                                    |
| `requestId`  | The `X-Request-Id` of the gateway, or a server ID when the request has none                          |
| `role`       | `all` or `reader`                                                                                    |
| `method`     | The MCP method, for example `tools/call`                                                             |
| `tool`       | The team memory tool of a `tools/call` (`other` for another name)                                    |
| `outcome`    | `ok`, the failure code of the tool (for example `busy`), `forwarded`, `rejected`, or `http-<status>` |
| `status`     | The HTTP status                                                                                      |
| `durationMs` | The time from the request to the response                                                            |
| `sequence`   | The change-feed sequence of a write that succeeded                                                   |
| `caller`     | The gateway principal and the client name, as in `source_agent_client` (`unverified:<name>`)         |

A line never has the tool arguments, memory content, the bearer token, or other headers. On a reader, a call that
it forwards to the writer has the outcome `forwarded`; the line of the writer has the same `requestId` and the outcome.
A `tools/call` that the server refused before its tool ran (for example invalid arguments) has the outcome `rejected`.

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

In a single server, an upgrade restarts the one pod with the `Recreate` strategy. All tools are unavailable during the
restart. Tool calls fail until the new pod is ready, and then they succeed. A restart loses no acknowledged write: the
writer commits each durable write locally before its receipt, and on start it pushes the commits that the remote does
not have.

1. Build and push the image of the new release.
2. Change the image tag in the Deployment and roll it out.
3. Read `/readyz` and `/healthz/shares`.

Before a release that changes the handoff format, take an EBS snapshot of the writer volume. Handoffs are only on the
volume and in the object store, never in Git.

## Scaled deployment: readers and one writer

The scaled deployment splits the one pod into reader replicas and one writer. Keep the single server (`--role all`)
until you need more read capacity: the writer serves reads in the `all` role as before.

| Workload | Kind        | Command                                 | Volume                       |
| -------- | ----------- | --------------------------------------- | ---------------------------- |
| Writer   | StatefulSet | `threadnote serve --http --role all`    | the writer volume (one, RWO) |
| Readers  | Deployment  | `threadnote serve --http --role reader` | `emptyDir` for the data home |

- The writer is a StatefulSet with one replica and the writer volume, as in a single server. Give it its own Service,
  for example `threadnote-writer`, and set that URL as `writerUrl` in the config of the readers.
- The readers are a Deployment behind the Service that the server entry names. Scale it for read load. A reader keeps
  no state that a restart loses: it starts from the newest snapshot in the object store and follows the change feed.
  After the start-up ingest of the configured shares, the writer publishes a snapshot when the bucket has none, or
  only one older than the feed head. Thus a reader that starts before the first write is ready from a snapshot that
  has the clone of each share.
  It needs read access to the bucket prefix, no Git access, and no Git token.
- A reader serves only the stateless MCP protocol `2026-07-28`. A 2025 handshake gets `400`. Make sure that your MCP
  gateway uses the stateless protocol upstream before you route agents to the readers.
- A reader serves `recall_context`, `read_context`, and `list_context` from its copy. Each result has the snapshot and
  overlay sequences in `_meta`.
- A reader applies a snapshot or a change-feed record atomically at sequence granularity, not as one file swap: the
  files of the set change one by one, and the served overlay sequence moves only after the full set. A read without
  `minSequence` can see part of a set in progress; a read with `minSequence` sees the full set.
- A reader forwards `remember_context` and `memory_write_status` to the writer. It forwards only the headers
  `authorization`, `content-type`, `accept`, `mcp-protocol-version`, `mcp-method`, `mcp-name`,
  `x-forwarded-user-agent`, and `x-request-id`, and it passes on a writer answer of at most 32 MiB. A forwarded call
  waits 5 seconds longer than the tool deadline of the writer, so a slow write gets the answer of the writer, but at
  most 58 seconds, so the agent gets `writer-answer-lost` before the 60-second call limit that many gateways use. A read
  with a `minSequence` that the reader has not reached in 2 seconds goes to the writer too, so an agent reads its own
  writes.
- A memory whose newest change came in the change feed without its body (a very large Git change) is stale on the
  reader until the next snapshot. `read_context` of it, in any accepted URI form, goes to the writer. A recall or a
  list over it gets a staleness notice that names it.
- While the writer restarts, a write through a reader returns `busy` with `retryAfterMs`, and nothing is written. A
  write that reached the writer but lost its answer (a timeout, or a failure of the answer stream) returns
  `writer-answer-lost`: it may have been written, so check `memory_write_status`; the same write is safe to send
  again. A read that needs the writer returns the reader copy with a staleness notice.
- `/readyz` of a reader answers 503 with `reader-starting` until it has loaded a snapshot and followed the change feed
  to its head. A start that cannot do this, for example because no kept snapshot loads or the feed has a gap, fails
  and tries again. After the start, a reader that cannot follow the feed serves an older sequence, logs an error, and
  counts `threadnote_reader_follow_failures_total` (only the background follow counts; the extra polls of reads that
  wait for a `minSequence` do not); the alert `ThreadnoteTeamMemoryReaderBehind` opens a ticket. The counter is
  exported at 0 from the start, so the alert sees the first failure.

### Scaled deployment rollout order

Roll out readers before the writer. A reader reads the snapshot and change-feed format of its own release and of the
next one, so new readers can serve the data of an old writer and of a new writer.

1. Build the image of the new release.
2. Roll out the reader Deployment with a rolling update. Recall stays available, because old and new readers serve at
   the same time.
3. Roll out the writer StatefulSet. During the writer restart, reads continue from the readers and writes return
   `busy` with a retry hint.
4. Read `/readyz` of the writer and of the readers, and `/healthz/shares` of the writer.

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

## Writer lease

The writer holds a lease on its data home. A writer that stops cleanly releases the lease. When a writer stops without
a release (a crash, a kill, or a node failure), the next writer takes the lease as follows:

- A restart of the same container (the same boot and host name) takes the lease at once.
- After a node reboot, a move to another node, or a recreated container (a new pod name), the new writer waits up to the
  10-minute stale age of the lease. Until then, each start waits 30 seconds, fails, and the orchestrator restarts it
  (a crash loop). This is expected; do not delete the lock file by hand while an earlier writer can still run.

On Linux, the writer reads the container identity from `/proc/sys/kernel/random/boot_id` and
`/proc/sys/kernel/hostname`. When a file is empty or cannot be read, the writer does not start, and the error names
the file: a lease without the identity would fall back to PID checks, which another container can pass.

Do not run the server behind an init wrapper (for example `docker run --init`, Compose `init: true`, or
`shareProcessNamespace`) together with `hostNetwork` or a fixed host name that two live pods share. Two such pods have
the same container identity but different PID namespaces, so a new writer can take the lease of a live writer.

## Handoff cleanup

The writer cleans up server handoffs a minute after the start and then once a day. A pass changes only handoffs on the
volume, never a durable memory. It archives an active handoff by the retention rules (and a pending or blocked one at 45
days), and deletes an archived handoff 30 days after its archive. Each change goes through the journal and the change
feed, so a volume recovery never brings a removed handoff back. A pass that fails runs again the next day.

## Local replica

`deploy/team-memory/local/` runs the deployment on one machine with Docker Compose, for checks before the pilot and
after server changes. It uses the real image and the real server; only the platform parts are stand-ins.

```sh
bun deploy/team-memory/local/build-release.ts   # Linux release archive of the committed HEAD
bun deploy/team-memory/local/smoke.ts           # image, single, scaled, then removes its containers and volumes
```

- `build-release.ts` runs the CI release build (`bun run build:release` and `bun run archive:release`) in the pinned
  manylinux2014 container of `scripts/assemble-native-inference.ts`, from a clean clone of HEAD. Uncommitted edits do
  not reach the archive. A first build takes about 5 minutes.
- The image builds from `deploy/team-memory/Dockerfile` with `--build-context local-release=<directory>`: the
  archive comes from that directory instead of the GitHub release. The checksum, release metadata, model, bot
  identity and non-root user checks are the same as in production.
- The pods run as user `10001` with a read-only root file system, `/tmp` as tmpfs, and no capabilities. The writer
  has a named volume; the readers have a tmpfs data home and no Git credentials.
- Stand-ins: an SSH Git server for the share remotes, SeaweedFS as the S3 object store (the public MinIO images are
  no longer published), nginx as the MCP gateway (it replaces the caller credentials with the bearer token, sets
  `X-Forwarded-User-Agent` and `X-Request-Id`, has no session affinity, and stops a call after 60 seconds), and
  Prometheus with `alerts.yaml`.
- The smoke records PASS, FAIL, or GAP (a known product gap) for each scenario in
  `$THREADNOTE_REPLICA_WORK/smoke-results.json`. Use `--keep` to keep the containers, `--skip-build` to reuse the
  image, and `--only single` or `--only scaled`.

What it proves: the image build path, the stateless protocol through a gateway, the tool contract, routing, content
hash conflicts, retries without duplicates, the bot author, the change feed and snapshots in an S3 API, push retry,
rebase, conflicts, a stuck share and `retry-share`, crash and volume recovery, scaled-deployment read-your-writes, write
forwarding, a writer that is down or hung, a new reader from a snapshot, the metrics, and the alert rules.

What it cannot prove:

- Your real MCP gateway: which protocol revision it uses upstream, its real timeout behavior, and its headers.
  nginx applies its 60 seconds to each read, not to the full call, so the smoke measures the call time itself.
- GitHub: the App installation token, its expiry and a `401` on push, `403` and protected-branch replies, and the
  webhook delivery. The image gives the token only to `https://github.com`, so the replica uses SSH remotes and checks
  the credential helper and the token file rotation without a push.
- AWS: S3 behavior beyond the S3 API of SeaweedFS, IRSA, and EBS snapshots. Kubernetes: secret volume updates by the
  kubelet (the smoke replaces the file with one rename), `fsGroup`, probes, and the `Recreate` and rolling updates.
- Cursor Cloud agents, the plugin, and load at company scale.

The smoke checks the request log in the container log of the writer: the line of a write has the gateway
`X-Request-Id`, the tool, the outcome, and the sequence, and the log has no memory text and no bearer token.
