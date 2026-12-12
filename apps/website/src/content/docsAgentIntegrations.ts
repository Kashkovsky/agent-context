import {Array as EffectArray} from 'effect';
import {agentCapabilityNames, agentIntegrations, capabilityLabel, tierLabels} from './agentIntegrations.js';
import type {DocsArticle, DocsSection} from './docsTypes.js';

function agentDetailsArticle(integration: (typeof agentIntegrations)[number]): DocsArticle {
  const capabilityRows = EffectArray.map(agentCapabilityNames, capability => {
    const details = integration.capabilities[capability];
    return [capabilityLabel(capability), details.status, details.reason ?? 'Managed as described by this surface.'];
  });
  capabilityRows.push([
    'Project guidance',
    integration.projectGuidance.status,
    integration.projectGuidance.status === 'managed'
      ? `Managed target: ${integration.projectGuidance.targetPath}.`
      : integration.projectGuidance.reason,
  ]);
  const officialLinks = EffectArray.join(
    EffectArray.map(integration.officialDocs, (url, index) => `[Official documentation ${index + 1}](${url})`),
    ' · ',
  );

  return {
    id: `agent-${integration.id}`,
    title: integration.displayName,
    summary: `${tierLabels[integration.tier]} support for the ${integration.id} surface.`,
    keywords: [integration.agentId, integration.id, ...integration.aliases],
    body: [
      {
        type: 'paragraph',
        text: `**Surface:** \`${integration.id}\` · **Product:** ${integration.agentId} · **Tier:** ${tierLabels[integration.tier]}.`,
      },
      {type: 'table', headers: ['Capability', 'Status', 'Notes'], rows: capabilityRows},
      {type: 'heading', text: 'Bundled development workflows'},
      {
        type: 'paragraph',
        text:
          integration.devSkills.status === 'managed'
            ? `Profile: ${integration.devSkills.profile}. Native skill scopes: ${EffectArray.join(integration.devSkills.scopes, ', ')}. Platforms: ${EffectArray.join(integration.devSkills.platforms, ', ')}. Layout: ${integration.devSkills.layout}. ${integration.devSkills.scopeReason ?? ''} See [Development workflows](/docs/development-workflows/).`
            : `Bundled development workflow installation is unsupported: ${integration.devSkills.reason}`,
      },
      {type: 'heading', text: 'Scope and platform'},
      {
        type: 'paragraph',
        text: `Scopes: ${integration.scopes.length ? EffectArray.join(integration.scopes, ', ') : 'No managed install scope.'} · Platforms: ${EffectArray.join(integration.platforms, ', ')}.`,
      },
      {type: 'heading', text: 'Setup and verification'},
      {
        type: 'list',
        items: [...integration.setup, `Last verified: ${integration.lastVerified}.`, integration.verification],
      },
      ...(integration.caveats.length
        ? ([{type: 'warning' as const, text: EffectArray.join(integration.caveats, ' ')}] as const)
        : []),
      {type: 'paragraph', text: officialLinks},
    ],
  };
}

export const agentIntegrationDocsSection: DocsSection = {
  id: 'agent-integrations',
  title: 'Agent integrations',
  description: 'Catalog-backed support tiers, lifecycle guidance, limitations, and exact surface details.',
  articles: [
    {
      id: 'development-workflows',
      title: 'Development workflows',
      summary: 'Use Threadnote skills to agree on a change, plan it from source, and preserve what you verify.',
      keywords: ['dev-spec', 'dev-plan', 'dev-cycle', 'watch-pr', 'dev-skills', 'cloud', 'memory', 'closeout'],
      body: [
        {
          type: 'paragraph',
          text: 'Threadnote ships four skills that guide your agent through a code change. Each skill gives the agent a procedure and uses Threadnote to save or read the records for that task.',
        },
        {
          type: 'paragraph',
          text: 'Choose a skill from your agent’s skill picker. In Codex, use `$dev-spec`, `$dev-plan`, `$dev-cycle`, or `$watch-pr`. For a small change with clear acceptance criteria, `dev-cycle` can start with a short plan.',
        },
        {type: 'heading', text: 'From idea to verified change'},
        {
          type: 'code',
          language: 'mermaid',
          code: `flowchart TD
    accTitle: Development skill sequence
    accDescr: Approve the specification before planning. Approve the plan before implementation and review. Watch a pull request when the task uses one.
    Spec["dev-spec"] -->|Approve the spec| Plan["dev-plan"]
    Plan -->|Approve the plan| Cycle["dev-cycle"]
    Cycle -.->|If the task uses a PR| Watch["watch-pr"]`,
        },
        {
          type: 'list',
          items: [
            '**`dev-spec`** defines the feature from the user’s point of view. Threadnote saves a private specification with requirements, acceptance scenarios, scope, and relevant domain rules and contracts. Review the full specification before you approve it.',
            '**`dev-plan`** reads the approved spec and current code. It saves a private plan linked to the spec and evidence. It also saves separate records for current architecture, proposed architecture, and design decisions.',
            '**`dev-cycle`** implements each phase and obtains separate reviews for correctness and simplicity. Threadnote records the source revision, review results, validation, and delivery evidence.',
            '**`watch-pr`** follows GitHub CI and review feedback. Threadnote records events and their status. If you authorize fixes, the agent can address issues within scope and verify the new commit. A standalone watch monitors an existing PR on its own. A watch grants no merge authority.',
          ],
        },
        {type: 'heading', text: 'What the plan keeps'},
        {
          type: 'paragraph',
          text: 'The plan preserves the approved requirements and acceptance scenarios. Each phase states its outcome, dependencies, affected files, and how to verify acceptance. The design records explain which options the agent considered and why it selected one.',
        },
        {
          type: 'paragraph',
          text: 'Threadnote links the records to the plan revision so the next session can resume from the same evidence. Review the full plan before you approve it. When you ask to share an approved plan, Threadnote copies the plan, linked spec, and eligible evidence to the selected team. The original task stays private.',
        },
        {
          type: 'note',
          text: 'For example, a spec can require that a retry never creates a second payment. The plan can cite the payment handler, explain the choice to reuse the original idempotency key, and name the test that proves it.',
        },
        {type: 'heading', text: 'What happens at closeout'},
        {
          type: 'paragraph',
          text: 'After the required phases and delivery steps finish, `dev-cycle` checks the final source against the approved acceptance criteria. Threadnote saves the implemented architecture, verified behavior where applicable, and the reasons for design decisions. The handoff records the outcome, checks, and any remaining work. It stays private.',
        },
        {
          type: 'code',
          language: 'mermaid',
          code: `flowchart TD
    accTitle: Memory closeout
    accDescr: Threadnote verifies the records before it archives task drafts. If verification fails, Threadnote keeps the drafts.
    Final["Check the final change"] --> Save["Save feature knowledge"]
    Save --> Read{"Records verified?"}
    Read -->|Yes| Archive["Archive task drafts"]
    Read -->|No| Keep["Keep task drafts"]`,
        },
        {
          type: 'paragraph',
          text: 'Threadnote archives only drafts that belong to the task, and only after verification succeeds. If closeout stops, the agent resumes the same operation.',
        },
        {
          type: 'paragraph',
          text: 'The author owns feature memory and shares it only with authorization. In a personal cloud workspace, approve the exact share preview before Threadnote publishes the selected knowledge. Threadnote verifies the published records before it archives the drafts. Private drafts can disappear when the cloud workspace ends.',
        },
        {type: 'heading', text: 'Set up and manage the skills'},
        {
          type: 'paragraph',
          text: 'Standard setup installs the skills on supported agents. The Threadnote executable runs the workflows without Python. Planning needs Git and your agent’s Threadnote integration. Pull request operations also need the GitHub CLI (`gh`) and repository access.',
        },
        {
          type: 'paragraph',
          text: 'Run `threadnote dev-skills list` to see supported agents and scopes. Check installation and readiness with `threadnote dev-skills status --agent codex`. Skill files can install offline, and private planning needs no sharing team.',
        },
        {
          type: 'code',
          language: 'sh',
          code: `threadnote dev-skills list
threadnote dev-skills status --agent codex
threadnote dev-skills install --agent codex --dry-run
threadnote dev-skills install --agent codex
threadnote dev-skills update --agent codex
threadnote dev-skills remove --agent codex`,
        },
        {
          type: 'paragraph',
          text: 'Run `threadnote manage` to open Manager. Select **Development workflows**. Choose the agent and scope. Preview the change before you confirm it. Reload the agent after a skill install or update.',
        },
        {
          type: 'paragraph',
          text: 'Setup installs the skills only on request: pass `--dev-skills` to `agents install` or `mcp-install` (this also selects the `core` toolset), or run `threadnote dev-skills install`. Use `--no-dev-skills` to keep them disabled. Threadnote updates refresh enabled installations. If an update reports edited or inaccessible files, inspect the reported paths before you retry.',
        },
        {
          type: 'paragraph',
          text: 'For personal Codex or Cursor cloud, manage the skills inside that environment. Select `codex-cloud-personal` or `cursor-cloud-personal` as the profile. Use the [supported agents matrix](/agents/) to check available profiles.',
        },
      ],
    },
    {
      id: 'agent-integrations',
      title: 'Supported agents',
      summary: 'Choose an exact product surface from the catalog-backed support matrix.',
      keywords: ['agents', 'integrations', 'support matrix', 'support tiers', 'catalog'],
      body: [
        {
          type: 'paragraph',
          text: 'Threadnote supports concrete host surfaces, not an undifferentiated product list. See the [supported agents matrix](/agents/) for the current catalog, including official sources and verification dates.',
        },
        {type: 'heading', text: 'Support tiers'},
        {
          type: 'table',
          headers: ['Tier', 'Meaning'],
          rows: [
            ['Full', 'Threadnote manages MCP, instructions, skills, and the lifecycle hooks the host exposes.'],
            ['Core', 'Threadnote manages MCP, instructions, and skills; the host has no suitable lifecycle API.'],
            [
              'Project-only',
              'A dedicated project artifact is safe to manage, but no stable global surface is claimed.',
            ],
            [
              'Manual / compatible',
              'Threadnote CLI and shared conventions work, but this surface has no stable managed MCP install.',
            ],
            [
              'Experimental',
              'The schema, path, or upstream contract remains version-sensitive; read the capability row before applying.',
            ],
          ],
        },
        {
          type: 'note',
          text: 'A catalog entry is not a blanket promise that every capability is managed. Use the exact surface page to check MCP, instructions, skills, hooks, scope, caveats, and setup.',
        },
      ],
    },
    {
      id: 'agent-integration-lifecycle',
      title: 'Install and manage an integration',
      summary:
        'Preview a selected supported surface, apply only the planned changes, then use doctor, repair, and uninstall.',
      keywords: ['mcp-install', 'dry run', 'doctor', 'repair', 'uninstall', 'scope'],
      body: [
        {type: 'heading', text: 'Choose a surface and scope'},
        {
          type: 'paragraph',
          text: 'Start from the [supported agents matrix](/agents/) and select the exact surface rather than assuming a product name maps to one config location. A surface may support user scope, project scope, neither, or a compatibility-only path.',
        },
        {
          type: 'code',
          language: 'sh',
          code: `# Inspect a supported surface's setup instructions first.
threadnote agents install <surface>
threadnote agents install <surface> --apply
threadnote doctor
threadnote doctor --repair
threadnote agents remove <surface>
threadnote agents remove <surface> --apply`,
        },
        {
          type: 'paragraph',
          text: 'Dry run is the review boundary: inspect the selected root, scope, and owned artifacts before applying. Doctor reports the registered integration state; repair and uninstall must preserve unrelated host configuration and use the recorded installation root.',
        },
      ],
    },
    {
      id: 'agent-integration-limitations',
      title: 'Capabilities and limitations',
      summary: 'Interpret managed, partial, and unsupported capability states without overclaiming host support.',
      keywords: ['managed', 'partial', 'unsupported', 'hooks', 'cloud', 'legacy'],
      body: [
        {
          type: 'table',
          headers: ['Status', 'Meaning'],
          rows: [
            ['managed', 'Threadnote owns a documented integration artifact for that capability.'],
            [
              'partial',
              'The host exposes some related behavior, but the catalog caveat or reason limits what Threadnote installs or verifies.',
            ],
            ['unsupported', 'Do not expect Threadnote to write or repair this capability for that surface.'],
          ],
        },
        {type: 'heading', text: 'Project-only, cloud, and legacy surfaces'},
        {
          type: 'paragraph',
          text: 'Project-only surfaces intentionally avoid global configuration. Cloud surfaces can have different writable roots and lifecycle events from their desktop counterpart. Legacy and migration entries document compatibility boundaries; they are not a recommendation to start a new managed installation.',
        },
      ],
    },
    {
      id: 'contributing-agent-integrations',
      title: 'Contribute an agent integration',
      summary:
        'Add a static adapter, one catalog surface, representative fixtures, and the shared conformance coverage together.',
      keywords: ['adapter', 'catalog', 'fixtures', 'conformance', 'contributor'],
      body: [
        {
          type: 'list',
          items: [
            'Add one static adapter for the concrete host surface; keep product identity separate from install roots and schema details.',
            'Add the matching catalog row with tier, capability status/reasons, scope, platform, official docs, setup, caveats, verification text, and last-verified date.',
            'Add path/version fixtures and run the shared conformance checks for plan, dry run, install, doctor, repair, and uninstall.',
            'Verify catalog, adapter registry, CLI output, and this site agree before requesting review.',
          ],
        },
        {
          type: 'note',
          text: 'Do not add a hand-maintained public support list. The catalog is the source for the supported-agents page and per-surface documentation.',
        },
      ],
    },
    ...EffectArray.map(agentIntegrations, agentDetailsArticle),
  ],
};
