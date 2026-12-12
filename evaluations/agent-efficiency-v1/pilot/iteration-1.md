# Pilot iteration 1

Quick try 1 on one cross-file task. Each arm ran 1 time, and the fixed-cost turn ran 1 time in each arm. This is not
an effect estimate: with one run per arm, the token difference is noise.

## Set-up

| Item       | Value                                                                                                                                                                                         |
| ---------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Task       | `vscode#350545` (issue 339481, "Add a dedicated link color token for hover/widget/tooltip content"), cross-file, 37 non-test lines, 5 top-level directories                                   |
| Model      | `claude-sonnet-5-5`, Claude Code 2.1.327, headless `-p`, `bypassPermissions`                                                                                                                  |
| Threadnote | `v6.0.0-beta.1.local.g0a491f1006340352bfd7b4e5dbd13d4f5cf03f8d`, executable SHA-256 `6696391da252b1ec0bb93574b58c6e3bb8867a9c04b95eb1e7b475dda3dd130e`, pinned with launchers in the run home |
| Budgets    | 150 turns, 5M tokens, 45 min per run; pilot spend cap 25M tokens                                                                                                                              |
| Prompt     | The study prompt plus "and check your change as you would before you open a pull request" (pilot only, see H2)                                                                                |
| Records    | `iterations/1b/` (iteration 1b); `iterations/1a-invalid/` (iteration 1a, not valid, see H1)                                                                                                   |

Spend: 1a 330,524 tokens, 1b 401,883 tokens. Total 732,407 of the 25M cap.

## Results (iteration 1b)

| Arm        | Verified                | Turns | Tool calls | Tokens | Wall s | Threadnote calls |
| ---------- | ----------------------- | ----: | ---------: | -----: | -----: | ---------------: |
| bare       | no (fail-to-pass fails) |     7 |     6 Bash | 188.6k |     29 |              n/a |
| threadnote | no (fail-to-pass fails) |     6 |     5 Bash | 165.9k |     25 |                0 |

Fixed cost of one turn (prompt tokens): bare 22,699; threadnote 24,660 (+1,961, +8.6 %).

Index cost (prepare, internal disk): 31.3 min wall, 135.8 min CPU, 8.1 GB home. 19,376 files, 907,635 symbols,
2,554,994 edges. Phases: embedding 19.2 min, resolving 5.0 min, materializing 4.2 min, scanning 2.1 min, activating
0.5 min. 256,730 symbols got embeddings. On the external disk (ownership ignored) the same index took 58.6 min.

Both arms made the same change. They searched with grep and sed, added `editorHoverWidget.linkForeground` and
`linkActiveForeground` with fallbacks to `textLink.*`, changed the hover stylesheets, and stopped. Neither arm built,
type-checked or ran a test. Each agent said so in its final message.

## Product friction (Threadnote)

Ranked by token or time cost to an agent or a user.

### P1. Threadnote adds a fixed cost to every turn and gave no value in this run

- Evidence: fixed-cost turn +1,961 prompt tokens (`iterations/1b/results/fixed-cost/vscode-350545.json`). Threadnote-arm init has
  78 tools against 21 (54 `mcp__threadnote__*` tools) plus 8 Threadnote skills (`iterations/1b/runs/.../threadnote/.../stream.jsonl`,
  init event). The agent made 0 Threadnote calls in 6 turns. Over 6 turns the overhead is about 11.8k
  prompt tokens, mostly cache reads.
- Suspected cause: the `core` MCP toolset that `mcp-install claude` registers has 54 tools. Many are for workflows
  that a coding task does not use: Obsidian, context health repair, workflow task cards, share and publish, and
  procedure publish. `mcp-install claude` also installs `dev-cycle`, `dev-plan`, `dev-spec` and `watch-pr` skills,
  and their descriptions go into every prompt.
- Proposed change: make the default coding toolset small (`context_brief`, `inspect_code_graph`,
  `analyze_code_graph`, `semantic_query`, `recall_context`, `read_context`, `remember_context`), and make the other
  tools opt-in or deferred. Install the workflow skills only on request. Then measure the fixed cost again.

### P2. The agent skipped Threadnote; the instructions allow it

- Evidence: the threadnote arm, turns 1–5, used only Bash `grep` and `sed`. It made no `context_brief` call, although
  the home `CLAUDE.md` says "On an initial route, call MCP `context_brief`".
- Suspected cause: the issue names the exact identifiers (`editorHoverWidget.background`, `textLink.foreground`).
  The instructions say "Route non-trivial work" and "Exact-path/literal checks need no graph", so grep is the
  correct route here. This finding is partly a task property (see H3), not only a product defect.
- Proposed change: none yet. Get evidence from a task where the issue does not name the code (H3) before changing the
  routing text. If the agent also skips Threadnote there, make `context_brief` cheaper and the first-call rule
  unconditional for repository changes.

### P3. `mcp-install claude --apply` writes a missing server command and reports success

- Evidence: iteration 1a, threadnote arm, init event: `{"name":"threadnote","status":"failed"}`. With `HOME` set to
  the run home, the command written to `$HOME/.claude.json` was `$HOME/.local/bin/threadnote-mcp-server`, which did not
  exist. The arm ran without Threadnote (`iterations/1a-invalid/`).
- Suspected cause: mcp-install derives the launcher path from `HOME` and does not check that the command exists.
- Proposed change: use the launcher of the running installation, or check that the command exists and starts, and
  fail with a clear error if it does not. (The coordinator routes this fix.)

### P4. Index cost is high for a large repository, and embedding takes most of it

- Evidence: 31.3 min wall and 135.8 min CPU for vscode. Embedding takes 19.2 min (61 %). The 8.1 GB home is
  `results/index-cost/vscode-350545.json` plus `graph status` phases. On a volume that ignores ownership the build
  took 58.6 min.
- Suspected cause: 256,730 symbol embeddings with the bundled CPU model.
- Proposed change: embed lazily or by priority (exported symbols first, then on demand). Make the graph ready for
  structural queries before embedding ends, and report that state.

### P5. Semantic state names are not clear

- Evidence: on the external volume, `semantic setup --yes` refused ("cannot keep the semantic profile private"), but
  `graph status --json` reported `semantic.state: "ready"`. The two "semantic" states are different (compiler
  profile against embeddings).
- Proposed change: name the embedding state in `graph status` (for example `embeddings.state`), or report the
  semantic profile state next to it.

## Harness and protocol problems

### H1. Iteration 1a was not valid (fixed)

- The threadnote arm had no Threadnote (P3). The global Threadnote changed to g0a491f10 during prepare, so the index
  was built with a different build than planned.
- Fixes in the tools:
  - pin the versioned executable, write launchers into the home, and record the SHA-256;
  - put the home launcher directory first on `PATH`, with stubs in the bare arm;
  - count a run whose MCP servers at start do not match its arm as an infrastructure failure.
- Other fixes before the run:
  - the work directory must be outside any repository (corepack read the Threadnote `packageManager`);
  - trees come from a shallow full-blob store (a blob-less vscode mirror cannot fetch a whole tree);
  - prepare fails when semantic setup fails;
  - verify output and analysis records are redacted.

### H2. The agent does not check its change

- Evidence: in 1a and 1b, both arms ended with `end_turn` after 5–7 turns and 20–30 s. There were no permission
  denials and no limit was reached. In 1b the prompt asked the agent to check its change, and it still did not
  (final messages: "I didn't run a type check, lint or tests").
- Cause: model behavior in headless mode on a task that looks small. Not a permission block, not a budget.
- Effect: success depends on the first edit only. With hidden tests (H3), the success rate will be low in both arms
  and the token comparison is about short runs that exercise little of either arm.
- Proposal: name the check in the prompt ("run the unit tests that cover the files you change; the runner is
  `node_modules/.bin/mocha test/unit/node/index.ts --run <file>`"), or accept the behavior as the measured
  condition. This is a protocol decision. PROTOCOL.md is not changed.

### H3. The task is not a fair test of either arm

- Evidence: the fail-to-pass test `colorThemeData.test.ts` expects the new color to have no default ("accepts a
  customization without defining a default in any theme"). The issue asks for a fallback to `textLink.foreground`.
  Both arms followed the issue and failed (`verify-output.txt`).
- Also, the issue names the exact identifiers, so grep finds everything in 1–2 calls. Threadnote's value
  (relationships across files) is not used.
- Proposal: before a task is selected, read the issue against the fail-to-pass test and reject a task when the test
  checks a design choice that the issue contradicts or does not state. Prefer issues that describe behavior and do
  not name the code to change. For the pilot, pick the next task in order with these checks.

### H4. Small items

- Both arms lost one call on zsh `no matches found: --include=*.ts` (unquoted glob). This is the host shell, the
  same in both arms. Accept it.
- `analyze` reports "First reference file: never" for the threadnote arm, although it read the reference files
  with `sed`. The heuristic misses `cd <dir>; sed -n ... <relative path>`. Fix it if it matters.

## Next step

Agree on H2 and H3 first. Then:

1. Apply P1 (smaller default toolset) if accepted, and install that build.
2. Rerun task `vscode#350545` with the new build and the agreed prompt.
3. Add one new cross-file task that passes the H3 check.

## Found while preparing iteration 2

### P6. The installation-wide dev-skills registry blocks a reinstall into a home that was deleted

- Evidence: `mcp-install claude --apply` into the run home (same path, new empty directory) failed with
  "DevSkillsError: A new missing-store install requires matching sole enrollment, no pending transactions and
  completely absent managed content. Home enrollment and physical ownership disagree". The same command into a new
  path succeeded. `~/.local/share/threadnote/dev-skills-enrollment.json` has 31 enrollments, many of them for deleted
  temporary homes, with `state: "enrolled"` for the deleted run home.
- Suspected cause: the installation root keeps a registry of every home that `mcp-install` ran in. A deleted home
  keeps an "enrolled" entry, and the next install at that path sees enrollment without content. The error does not
  say which file holds the state or how to recover.
- Proposed change: treat an enrollment whose home and managed content are both absent as stale, and remove it.
  Name the registry file and a recovery command in the error. Prune entries for homes that no longer exist.
- Harness workaround: the run home gets its own copy of the versioned installation (an APFS clone), so the registry
  lives in the run home and the user's registry does not change.

### Decisions for iteration 2

- H3: `vscode#350545` is replaced by `vscode#350666` (see `../DEVIATIONS.md`).
- H2: the prompt names the unit-test command pattern, with the same text in both arms (`PROTOCOL.md` 4.5 pilot change).
- P1: on hold until the user decides. P4 and P5: routed by the coordinator.

### Build d594a494c (P1, P3, P4, P5): checks before iteration 2

- Pinned: `v6.0.0-beta.1.local.gd594a494c9e5489822edf9da0a339a05fd876851`, executable SHA-256
  `7739e0e404299a830befb0e68bc9367b586bbf5d2cc0f7bad43e8645f142b647`.
- P1 done: the threadnote arm has 10 Threadnote tools (`coding` toolset), 34 tools in total against 21, and no
  workflow skills. Fixed cost of one turn: bare 22,697, threadnote 23,567 prompt tokens (+870, +3.8 %; it was +1,961,
  +8.6 %). Records: `results/fixed-cost/vscode-350666.json`.
- P3 works: `mcp-install` refused a missing launcher with a clear message.
- The index of the new build accepts the g0a491f10 index of vscode#350545 as ready (not stale, embeddings ready).
- Harness: the MCP broker needs an active release in the installation root. The run home now gets the release with
  `threadnote install --no-start --no-model-setup`, and prepare starts the MCP server and lists its tools before it
  accepts the home. A first fixed-cost try ran with a failed server and is archived in
  `iterations/2-prep-mcp-failed/`.

### P7. An index seeded from a nearby commit is not much faster, and it doubles the disk use

- Evidence: vscode#350666 indexed from the vscode#350545 home (`results/index-cost/vscode-350666.json`). 18,921 of
  19,406 files were reused, and scanning took 23 s (full build: 127 s). But materializing took 497 s (full: 253 s)
  and resolving 371 s (full: 303 s). Structure was ready after 15.4 min, and the whole index after 17.6 min (full:
  31.3 min). The embedding reuse saved most of the time (2.0 min against 19.2 min). The home grew to 15.8 GB (full:
  8.1 GB).
- Caveat: the full build used g0a491f10 and the seeded one d594a494c, so part of the difference can come from the
  build.
- Suspected cause: materializing and resolving do not reuse the earlier snapshot, and the earlier snapshot stays in
  the database after the new one is active.
- Proposed change: make materializing and resolving incremental for reused files, and remove or compact superseded
  snapshots after activation.

### P8. The `coding` toolset includes `complete_activation_retrieval_proof`

- Evidence: `tools/list` of the `coding` toolset: `complete_activation_retrieval_proof`, `recall_context`,
  `inspect_code_graph`, `analyze_code_graph`, `semantic_readiness`, `semantic_query`, `context_brief`, `read_context`,
  `memory_write_status`, `remember_context`.
- Proposed change: check whether a coding agent needs this tool. If not, remove it from `coding`.
