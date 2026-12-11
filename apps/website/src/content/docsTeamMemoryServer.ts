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
        'Deploy one `threadnote serve --http` image behind MCP Gateway, bootstrap its Git repositories, object store, and token, and give Cursor Cloud agents the memory contract.',
      keywords: [
        'serve --http',
        'MCP Gateway',
        'Kubernetes',
        'GitHub App',
        'S3 object store',
        'reader',
        'writer',
        'Cursor Cloud',
      ],
      body: [
        {
          type: 'note',
          text: 'The server needs a Threadnote release that includes `threadnote serve --http`. The image build takes a published release version and its checksum, so build it only after such a release exists. This page is a short setup guide. The [operator guide](' +
            operatorGuideUrl +
            ') in the repository has the full detail.',
        },
        {type: 'heading', text: 'What it is'},
        {
          type: 'paragraph',
          text: 'Cursor Cloud agents use Threadnote team memory through one MCP Gateway entry named `threadnote`. The entry points to one service. The service runs one image with `threadnote serve --http`. The agents need no Threadnote installation, no share clone, and no repository credential.',
        },
        {
          type: 'table',
          headers: ['Part', 'Purpose'],
          rows: [
            ['Git share repositories', 'The source of truth for durable memories. Laptops and the server use the same repositories.'],
            ['S3 bucket', 'Holds the change feed and the index snapshots. Readers start from them.'],
            ['Writer', 'The only process that changes the data home. It commits, pushes, and publishes snapshots.'],
            ['Reader', 'Serves `recall_context`, `read_context`, and `list_context`. It forwards write tools to the writer.'],
          ],
        },
        {type: 'heading', text: 'Architecture'},
        {
          type: 'list',
          items: [
            'Phase 1: one pod runs every role (`--role all`). The pod has one volume for the data home. Use this first.',
            'Phase 2: a reader Deployment serves reads and forwards writes to one writer StatefulSet (`--role reader` and `--role all`). Move to it only when you need more read capacity.',
            'A reader serves only the stateless MCP protocol `2026-07-28`. Check that MCP Gateway uses it upstream before you route agents to readers.',
          ],
        },
        {type: 'heading', text: 'Bootstrap'},
        {type: 'heading', text: '1. Prerequisites'},
        {
          type: 'list',
          items: [
            'A Kubernetes cluster that can run one pod with a writable volume.',
            'An S3 bucket, and an access key that can read and write only the bucket prefix.',
            'A GitHub App with `contents: write`, installed only on the share repositories.',
            'An MCP Gateway portal where you can add a catalog entry.',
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
          text: 'Mount a ConfigMap at `/etc/threadnote/team-memory/config.json`. The `objectStore` is required. Add `writerUrl` only for phase 2 readers. It is the origin of the writer Service, for example `http://threadnote-writer:8080`.',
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
        {type: 'heading', text: '4. Mount and rotate the GitHub App token'},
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
          text: 'Roll out the Deployment with the `Recreate` strategy, one replica, and the volume for the data home. Read `/readyz`. It answers when the embedding model is installed and every configured share is served. For phase 2, add the writer StatefulSet with its own Service and a reader Deployment that sets `writerUrl`.',
        },
        {type: 'heading', text: '6. Add the catalog entry'},
        {
          type: 'paragraph',
          text: 'Add one MCP Gateway catalog entry named `threadnote`. It points to `http://<service>:8080/mcp` and sends the bearer token from `bearerTokenFile`. The entry does not change when you add a share.',
        },
        {type: 'heading', text: '7. Onboard a team share'},
        {
          type: 'list',
          items: [
            'Install the GitHub App on the share repository.',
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
              'Phase 1 restarts the one pod, so tools are unavailable for a short time. In phase 2, roll out readers before the writer.',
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
          text: 'See the [operator guide](' + operatorGuideUrl + ') for the pod security context, token rotation, share conflicts, and rollback.',
        },
        {type: 'heading', text: 'Limits in phase 1'},
        {
          type: 'list',
          items: [
            'Every request uses one shared gateway principal, and every configured share is allowed. Serve only shares that suit company-wide visibility.',
            'Serve only the `threadnote` share and one team share.',
            'Server commits use the GitHub App bot as author. The metadata records the client name as unverified, so you cannot audit which person made a Cloud agent write.',
            'All Cloud agent handoffs sit in one pool that every caller can read. Do not put anything in a handoff that the whole company must not see.',
            'Handoffs stay on the server volume and in the object store. They never go to Git.',
          ],
        },
      ],
    },
  ],
};
