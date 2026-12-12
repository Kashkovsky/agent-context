# Development workflows

Threadnote ships `dev-spec`, `dev-plan`, `dev-cycle` and the supporting `watch-pr` skill with its release. They connect requirements, source investigation, implementation and validation to Threadnote's context and memory.

| Workflow    | Use it to                                                                                                          |
| ----------- | ------------------------------------------------------------------------------------------------------------------ |
| `dev-spec`  | Define behavior, requirements and acceptance scenarios.                                                            |
| `dev-plan`  | Ground an implementation plan in current source and connect its phases.                                            |
| `dev-cycle` | Implement, review and validate the plan, then preserve verified knowledge.                                         |
| `watch-pr`  | Monitor a PR, investigate actionable failures, fix issues within the task's scope, validate and continue watching. |

Invoke a skill using your agent host's skill picker or supported invocation syntax, for example `$dev-plan` in Codex. Installation makes the workflows available; it does not run them. Small tasks can use Threadnote's core context and memory skills directly.

The dev-cycle orchestrator requires an independent background correctness review and a separate simplicity review by a distinct agent. The orchestrator does not count itself as a reviewer. Simplicity checks duplication, unnecessary complexity and simpler equivalent designs; additional specialist lanes depend on the change and its risks.

Team feature-memory publication is author-owned (`dev-cycle`). Independent review of someone else's PR may recall shared knowledge for alignment; it must not publish feature memory or ask which team to share to. Authors refresh and publish when they land the change or address review that alters durable contracts.

## Install and manage

Agent setup installs these workflows only on request. Pass `--dev-skills` to `setup`, `agents install`, `mcp-install`, or a personal Codex or Cursor cloud bootstrap, or run `dev-skills install`. Without the flag, setup creates no enrollment and keeps an existing enabled enrollment current. Pass `--no-dev-skills` to persist a disabled enrollment. Repeating setup or repairing an integration respects that choice; explicit `dev-skills install` enables them again. The workflows call `workflow_task_*` MCP tools, which the default `coding` toolset omits. With `agents install` or `mcp-install`, `--dev-skills` therefore also selects the `core` toolset unless you pass `--toolset`. `setup` keeps the surface's current toolset; without `core` the workflows use the `threadnote workflow-automation` CLI.

```sh
threadnote dev-skills list
threadnote dev-skills install --agent codex --dry-run
threadnote dev-skills install --agent codex
threadnote dev-skills status --agent codex
threadnote dev-skills update --agent codex
threadnote dev-skills remove --agent codex
```

The mutation verbs apply immediately. Add `--dry-run` to inspect an action without changing files, or `--json` for structured results. `list` shows the supported hosts, platforms and native scopes. `status` without an agent shows recorded installations.

Use `--scope project --cwd /path/to/repository` for a host that declares project skill support. Unsupported scope or platform combinations report a reason. A recorded installation keeps its original destination even if a host environment variable later changes. Select the recorded scope and project when several installations match.

Installation uses the bundle in the current Threadnote release and works offline without a sharing team. Repeating installation for the same generation is a no-op. `threadnote update` refreshes enabled workflow installations with the new release. Use `dev-skills update` to refresh one target from the currently installed payload without downloading a separate skill release.

Restart or reload your agent host after installation or an update, then open its skill picker. New invocations use the selected bundle generation. The native runtime validates existing workflow identities and state before reuse.

## Manager

Run `threadnote manage` and open **Development workflows**. Choose the host/profile and scope; project scopes require an exact registered project or an existing installation. Review the destination, installed generation, enrollment and readiness before choosing **Preview install**, **Preview update** or **Preview remove**.

The preview lists the file changes and shared consumers. Confirm that preview to apply it. Changing the target or changing files on disk invalidates the preview; inspect the new state and preview again. Canceling a preview changes no workflow files. Installation can succeed while prerequisites remain missing, and the page reports those separately.

## Readiness

Installation status and workflow readiness are separate. The skills use Threadnote's compiled workflow command; Python is not required. Planning needs Git and the host's core Threadnote integration. PR operations also need GitHub CLI and repository credentials. Status reports missing prerequisites; installing workflows does not configure MCP, hooks or agent instructions.

Configuration checks do not prove that a task's repository, publication credentials or approved content are ready. Those are checked when the workflow runs. Private local planning does not need a Git sharing team. Durable publication follows the user's sharing rules and requires the configured destination and concrete approved content.

## Personal cloud agents

Select the personal cloud profile explicitly:

```sh
threadnote dev-skills install --agent codex --profile codex-cloud-personal
threadnote dev-skills install --agent cursor --profile cursor-cloud-personal
```

Use these commands inside the corresponding supported cloud environment. Configuration readiness uses the existing personal profile; file installation does not bootstrap it. Corporate and remote-hybrid profiles are outside this workflow's support.

Personal bootstrap installs the workflows with `--dev-skills`. A personal agent's start command maintains its existing enabled enrollment, including after an image update. Missing enrollment requires setup; start never silently re-enrolls a removed or disabled target. Run the update inside each cloud environment: updating a laptop does not update a different machine or provider image.

Cloud spec and plan drafts stay private to the task. They may be lost when an ephemeral workspace disappears. Durable closeout publishes approved, sanitized knowledge to the configured personal Git share and verifies the final graph before retiring drafts. A denied approval, unavailable credentials or failed publication keeps the drafts and reports closeout pending.

## Ownership, updates and removal

Each host target has a recorded owner and a verified bundle generation. Shared targets list every consumer affected by an update. Retained generations preserve ownership and recovery records; native workflows execute through Threadnote rather than copied helper scripts.

Generation verification tolerates regular `.DS_Store` metadata files, which macOS may add at a generation root or in a skill directory. Other unexpected files, changed owned files and symbolic links still report a conflict. After a development install activates and doctor-verifies the exact-HEAD executable, it best-effort refreshes each enrolled, enabled target marked `update-available`; target outcomes are reported individually, and a failed refresh does not undo activation.

Manual and automatic Threadnote updates refresh recorded targets across data homes. Workflow refresh runs independently of optional integration repair. An edited or inaccessible target remains pending while other targets can finish. Status distinguishes the active Threadnote version from each workflow target's installed generation and last refresh result. Resolve the reported conflict and run `threadnote update` again, even when the active version is already current.

`threadnote update --check` and `--dry-run` do not write homes, caches, locks or refresh intents. Candidate workflow compatibility remains unchecked until the verified release is available during apply. Known incompatible runtime replacements are rejected before activation; inaccessible ownership remains explicitly unverified and pending.

Edited files, extra files, symlinked paths and unowned copies are preserved and reported. For conflicting manual or team-pack copies, inspect the reported paths, back up local edits, move only the obsolete Threadnote entrypoints outside the host's discovery roots, then retry. Threadnote does not adopt matching files or remove team packs automatically.

Removal disables the selected enrollment. Shared entrypoints remain while another consumer uses them. Final removal deletes only unchanged owned entrypoints and preserves edited content, other skills and retained bundle generations. Full Threadnote uninstall uses the same ownership rules. Interrupted operations report recovery needed and retry the recorded transaction; conflicting external changes require inspection before retry.

## Watching a PR

`watch-pr` treats actionable CI failures and review feedback as work to investigate and address. The main agent makes scoped fixes, runs focused validation, commits and pushes when authorized, then watches the new head. By default when addressing review comments, the author refreshes feature memory (and publishes only when authorized); that is not a reviewer-pack duty. The native collector only delivers events. Acknowledging an event does not resolve the issue.

Use standalone setup when the user asks to monitor a specific PR without a Threadnote workflow: provide the explicit PR URL, absolute checkout path, and actual registered host wakeup configuration. No workflow run, task card, validation reference, or delivery reference is needed. Save the returned opaque `watchRef`; resume every later operation with that exact reference and checkout path. Standalone watches are monitor-only and do not establish workflow validation or grant merge authority. Workflow-bound setup continues to require its current task and validated references; do not invent or mix references between the two routes. See the installed `watch-pr` skill and `workflow_task_watch_pr` schema or CLI `watch-pr --help` for operation fields.

Explicit monitoring-only or local-only instructions remain effective. Watching does not authorize merging, force-pushing, dismissing reviews or changing branch protection. A bounded repair budget prevents endless retries. Background monitoring can wake the conversation only when the agent host provides a supported wake mechanism.
