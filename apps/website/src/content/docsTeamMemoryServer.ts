import type {DocsSection} from './docsTypes.js';

const operatorGuideUrl = 'https://github.com/threadnote/threadnote/blob/main/docs/team-memory-server.md';

export const teamMemoryServerDocsSection: DocsSection = {
  id: 'team-memory-server',
  title: 'Remote memory server',
  description: 'Run one remote Threadnote memory service for Cursor Cloud agents.',
  articles: [
    {
      id: 'team-memory-server-setup',
      title: 'Remote memory server setup',
      summary:
        'Deploy one `threadnote serve --http` image behind an MCP gateway, bootstrap its Git repositories, object store, and token, and give Cursor Cloud agents the memory contract.',
      keywords: [
        'serve --http',
        'MCP gateway',
        'Kubernetes',
        'Git host app',
        'S3 object store',
        'reader',
        'writer',
        'Cursor Cloud',
      ],
      body: [
        {
          type: 'note',
          text:
            'The server needs a Threadnote release that includes `threadnote serve --http`. The image build takes a published release version and its checksum, so build it only after such a release exists. This page is a short setup guide. The [operator guide](' +
            operatorGuideUrl +
            ') in the repository has the full detail.',
        },
        {type: 'heading', text: 'What it is'},
        {
          type: 'paragraph',
          text: 'Remote coding agents, such as Cursor Cloud agents, use Threadnote team memory through one MCP server entry named `threadnote`. A client reaches it through an MCP gateway, or any remote MCP client, that calls a Streamable HTTP endpoint with the stateless protocol `2026-07-28`, sends a bearer token, and may add identity and request headers. The service runs one image with `threadnote serve --http`. The agents need no Threadnote installation, no share clone, and no repository credential.',
        },
        {
          type: 'table',
          headers: ['Part', 'Purpose'],
          rows: [
            [
              'Git share repositories',
              'The source of truth for durable memories. Laptops and the server use the same repositories.',
            ],
            ['S3 bucket', 'Holds the change feed and the index snapshots. Readers start from them.'],
            ['Writer', 'The only process that changes the data home. It commits, pushes, and publishes snapshots.'],
            [
              'Reader',
              'Serves `recall_context`, `read_context`, and `list_context`. It forwards write tools to the writer.',
            ],
          ],
        },
        {type: 'heading', text: 'Architecture'},
        {
          type: 'code',
          language: 'mermaid',
          code: `flowchart TD
    accTitle: Remote memory server architecture
    accDescr: Remote agents call an MCP gateway or client with the stateless protocol. Readers serve reads and forward writes to one writer. The writer commits to the Git share repositories and publishes the change feed and snapshots to the S3 bucket. Readers start from the snapshots and follow the change feed. A single server runs the reader and writer roles in one pod.
    Agents["Remote coding agents"] --> Client["MCP gateway or remote MCP client"]
    Client -->|Stateless MCP 2026-07-28| Readers["Readers<br/>--role reader"]
    Readers -->|Forward writes| Writer["Writer<br/>--role all"]
    Writer -->|Commit and push| Git[("Git share repositories")]
    Writer -->|Change feed and snapshots| S3[("S3 bucket")]
    S3 -.->|Start from snapshot, follow feed| Readers`,
        },
        {
          type: 'list',
          items: [
            'The diagram shows the scaled deployment. In a single server, the client calls the writer directly and there are no readers.',
            'Single server: one pod runs every role (`--role all`) with one volume for the data home. Use it for small teams. Start here.',
            'Scaled deployment: a reader Deployment (`--role reader`) serves reads and forwards writes to one writer StatefulSet (`--role all`) through `writerUrl`. Move to it when read load needs more replicas.',
            'A reader serves only the stateless MCP protocol `2026-07-28`. Check that your gateway or client uses it before you route agents to readers.',
          ],
        },
        {type: 'heading', text: 'Bootstrap'},
        {type: 'heading', text: '1. Prerequisites'},
        {
          type: 'list',
          items: [
            'Kubernetes or any container host that can run one container with a writable volume. The examples use Kubernetes.',
            'An S3-compatible bucket, and an access key that can read and write only the bucket prefix.',
            'A Git host app or token with contents write access, limited to the share repositories. The examples use a GitHub App.',
            'An MCP gateway, or an MCP client configuration, where you can add one server entry.',
          ],
        },
        {type: 'heading', text: '2. Build the image'},
        {
          type: 'code',
          language: 'sh',
          code: `docker build -f deploy/team-memory/Dockerfile \\
  --build-arg THREADNOTE_VERSION=<version> \\
  --build-arg THREADNOTE_RELEASE_SHA256=<sha256> \\
  --build-arg THREADNOTE_GIT_APP_SLUG=<app slug> \\
  --build-arg THREADNOTE_GIT_APP_ID=<bot user id> \\
  -t <registry>/threadnote-team-memory:<version> .`,
        },
        {
          type: 'paragraph',
          text: 'All four build arguments are required. The build fails when the release archive has a different checksum. The App slug and bot user ID set the author of server commits. Build one architecture per build. The image runs as the non-root user `10001` on port 8080.',
        },
        {type: 'heading', text: '3. Create the config'},
        {
          type: 'paragraph',
          text: 'Mount a ConfigMap at `/etc/threadnote/team-memory/config.json`. The `objectStore` is required. Add `writerUrl` only for readers in a scaled deployment. It is the origin of the writer Service, for example `http://threadnote-writer:8080`.',
        },
        {
          type: 'code',
          language: 'json',
          code: `{
  "version": 1,
  "bearerTokenFile": "/var/run/secrets/threadnote/bearer/token",
  "objectStore": {"bucket": "<bucket>", "prefix": "<deployment>", "region": "<region>"},
  "shares": [
    {"id": "threadnote", "remote": "https://github.com/<org>/threadnote-memory.git"},
    {"id": "<team>", "remote": "https://github.com/<org>/<team>-memory.git"}
  ]
}`,
        },
        {
          type: 'paragraph',
          text: 'Give the S3 credentials to the pod as the environment variables `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, and `AWS_REGION`. The server reads only the environment, so IRSA and EKS Pod Identity do not work. Set the pod security context so the volume is writable by user `10001`, and mount an `emptyDir` at `/tmp`.',
        },
        {type: 'heading', text: '4. Mount and rotate the Git token'},
        {
          type: 'list',
          items: [
            'Make a new installation token every 30 minutes, for example with External Secrets. A token expires after one hour.',
            'Mount the secret as a volume at `/var/run/secrets/threadnote/git-token/token`. Do not use an environment variable or `subPath`, because the kubelet then cannot replace the file.',
            'The credential helper reads the file on each Git call and answers only for `https://github.com`. A new token needs no restart.',
          ],
        },
        {type: 'heading', text: '5. Deploy'},
        {
          type: 'paragraph',
          text: 'Roll out the Deployment with the `Recreate` strategy, one replica, and the volume for the data home. Read `/readyz`. It answers when the embedding model is installed and every configured share is served. For a scaled deployment, add the writer StatefulSet with its own Service and a reader Deployment that sets `writerUrl`.',
        },
        {type: 'heading', text: '6. Add the server entry'},
        {
          type: 'paragraph',
          text: 'Add one server entry named `threadnote` to your MCP gateway or client. It points to `http://<service>:8080/mcp`, uses the stateless protocol `2026-07-28`, and sends the bearer token from `bearerTokenFile`. The entry does not change when you add a share.',
        },
        {type: 'heading', text: '7. Onboard a team share'},
        {
          type: 'list',
          items: [
            'Give the Git app or token access to the share repository.',
            'Add one entry to `shares` with the `id` and the HTTPS `remote`, and roll out the config.',
            'The server clones the share within about 15 seconds. Read `/readyz`: it names a share that is not served yet.',
          ],
        },
        {type: 'heading', text: '8. Install the Cursor plugin skill'},
        {
          type: 'paragraph',
          text: 'A remote server cannot write files into a Cloud VM. Publish the Threadnote Cursor plugin, with its remote skills, to your team marketplace. The skills teach agents the memory contract:',
        },
        {
          type: 'list',
          items: [
            'Call `recall_context` at the start of a task.',
            'Write a handoff with `remember_context` at the end.',
            'Pass `project` explicitly, because the server cannot see the checkout.',
            'Pass `share` when the project is new.',
          ],
        },
        {type: 'heading', text: 'Operating it'},
        {
          type: 'table',
          headers: ['Task', 'How'],
          rows: [
            [
              'Health',
              '`/healthz` shows the process runs. `/readyz` shows the model and shares are ready. `/healthz/shares` and `/metrics` need the bearer token.',
            ],
            [
              'Alerts',
              'Load `deploy/team-memory/alerts.yaml` into Prometheus. It pages for a stuck share or a writer that is down.',
            ],
            [
              'Upgrade',
              'A single server restarts its one pod, so tools are unavailable for a short time. In a scaled deployment, roll out readers before the writer, because readers read the data format of their own release and the next one.',
            ],
            [
              'Recovery',
              'A writer on an empty volume restores from the latest snapshot and the change feed. Retry a stuck share with `threadnote serve admin retry-share <share>`.',
            ],
            [
              'Handoff cleanup',
              'The writer archives and deletes old handoffs on a schedule. It never changes a durable memory.',
            ],
          ],
        },
        {
          type: 'paragraph',
          text:
            'See the [operator guide](' +
            operatorGuideUrl +
            ') for the pod security context, token rotation, share conflicts, and rollback.',
        },
        {type: 'heading', text: 'Current limits'},
        {
          type: 'list',
          items: [
            'Every request uses one shared caller identity, so every configured share is visible to every caller. Serve only shares that suit that visibility.',
            'Server commits use the bot account of the Git app as author. The metadata records the client name as unverified, so you cannot audit which person made a remote agent write.',
            'All remote agent handoffs sit in one pool that every caller can read. Do not put anything in a handoff that every caller must not see.',
            'Handoffs stay on the server volume and in the object store. They never go to Git.',
          ],
        },
      ],
    },
  ],
};
