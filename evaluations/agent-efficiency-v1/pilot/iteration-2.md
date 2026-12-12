# Pilot iteration 2

Quick try 2 on task `vscode#350666`, with 1 run per arm. This is not an effect estimate.

## Set-up

| Item       | Value                                                                                                                                                  |
| ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Task       | `vscode#350666`: "The background color of the Remote Indicator on the status bar is wrong in new Experiment 2026 theme". Cross-file, 10 non-test lines |
| Model      | `claude-sonnet-5-5`, Claude Code 2.1.327, headless `-p`, `bypassPermissions`                                                                           |
| Threadnote | `v6.0.0-beta.1.local.gd594a494c9e5489822edf9da0a339a05fd876851`, SHA-256 `7739e0e4…b647`. Includes P1 (10-tool `coding` toolset), P3, P4, P5           |
| Index      | Seeded from the vscode#350545 home: 17.6 min wall, 15.8 min CPU. Structure ready at 15.4 min                                                           |
| Prompt     | The study prompt with the unit-test command pattern (decision H2), the same text in both arms                                                          |
| Records    | `runs/vscode-350666/`, `results/`                                                                                                                      |

Spend: 361,649 tokens for the two runs, plus 46,272 for the fixed-cost turns. The pilot total is about 1.2M of the
25M cap.

## Results

| Arm        | Verified                | Turns | Tool calls | Tokens | Wall s | Threadnote calls | Tests run |
| ---------- | ----------------------- | ----: | ---------: | -----: | -----: | ---------------: | --------: |
| bare       | no (fail-to-pass fails) |     6 |     5 Bash | 154.3k |     23 |              n/a |         0 |
| threadnote | no (fail-to-pass fails) |     6 |     5 Bash | 161.1k |     24 |                0 |         0 |

Fixed cost of one turn: bare 22,697, threadnote 23,567 prompt tokens (+870, +3.8 %). The threadnote arm used 6.8k
more tokens. That is close to 6 turns × 870, so it is the fixed cost, with no value in return.

Both arms did the same thing: grep for the remote color keys, read `src/vs/workbench/common/theme.ts`, add
`statusBarItem.remote*` keys to both 2026 theme files with `sed` or `python3`, try a JSON check that failed on JSONC,
and stop. Both chose a background other than the badge accent (threadnote: `#297AA0` = `button.background`; bare:
`#3994BC`). The hidden test wants the badge accent (`#307E9F`) and a darker hover with the same hue. In both arms,
`matchesBadge` and `darkerHover` fail.

## Does the threadnote arm use Threadnote? No, and why

The MCP server connected (`init.mcp_servers: threadnote connected`). The agent got everything that tells it about
Threadnote (transcript attachments in `runs/vscode-350666/threadnote/rep-1/attempt-1/transcript/`):

- `instructions`: the user `CLAUDE.md`, "Route non-trivial work by situation … On an initial route, call MCP
  `context_brief` …";
- `skill_listing`: `threadnote-context`, `threadnote-code-graph`, `threadnote-memory`, `threadnote-health`;
- `mcp_instructions_delta`: the Threadnote server instructions;
- `deferred_tools_delta`: **all 10 `mcp__threadnote__*` tools are deferred.** The agent sees only their names. To call
  one, it must first call `ToolSearch` to load the schema.

The agent made 0 `ToolSearch` calls, 0 `Skill` calls and 0 Threadnote calls. Its first call (turn 1) was a Bash grep
for a guessed key name (`statusBarItem.remoteBackground`). Its thinking blocks are empty in the record, so the
transcript cannot say why. What the evidence does show:

1. Using Threadnote costs two steps (`ToolSearch`, then the tool), and grep costs one. A deferred tool loses against
   a tool that is already loaded.
2. The routing text leaves the choice to the agent ("non-trivial work"; "Exact-path/literal checks need no graph").
   The issue names a UI element and a theme, so a guessed literal grep looks good enough.
3. This issue does not name files or identifiers (the H3 condition), and the agent still skipped Threadnote. So P2
   from iteration 1 is a product problem, not only a task property.

## Product friction (Threadnote)

Ranked by token or time cost.

### P9. The Threadnote tools are deferred in Claude Code, and the agent never loads them

- Evidence: see above. Every turn pays the fixed cost (+870 prompt tokens). The 10 tools were never loaded or used in
  iteration 1b or 2.
- Suspected cause: Claude Code defers MCP tools behind `ToolSearch`. The Threadnote instructions tell the agent to
  call `context_brief`, but they do not say that the tool must be loaded first.
- Proposed change: 1) Say in the user instructions and in `threadnote-context` that the tools are loaded with
  `ToolSearch` (`select:mcp__threadnote__context_brief`). 2) Check whether Claude Code lets a server mark a small set
  of tools as always loaded, and use it for `context_brief`. Test the effect in iteration 3 with a cheap diagnostic:
  the same task, with the tools not deferred (if Claude Code allows it), to separate "deferred" from "routing".

### P2 (again, now with evidence). The routing text makes Threadnote optional for a bug report

- Evidence: iteration 2 meets the H3 condition (behavior, no code names), and the agent did not route through
  `context_brief`.
- Proposed change: make the first step unconditional for a repository change ("Before you search the repository for
  a reported problem or a requested change, call `context_brief`"), and keep the literal-check exemption for
  follow-up checks only.

### P8 (open). `complete_activation_retrieval_proof` is in the `coding` toolset

Routed by the coordinator.

## Harness and protocol problems

### H5. The agents do not run the tests, even with the command in the prompt

- Evidence: both arms ended with `end_turn` after 6 turns and about 23 s. Neither ran
  `pnpm run transpile-client` or mocha. Both tried an ad hoc JSON check, it failed on JSONC, and they stopped with
  "I didn't run the unit tests".
- Cause: model behavior in headless mode. The prompt asks for a check and names the command, but does not require
  it.
- Proposal (protocol decision): require it ("Run the relevant unit tests before you finish, and fix failures") or
  accept that the runs measure first-attempt edits. With first-attempt edits, H1/H2 token comparisons say little,
  because neither arm explores or verifies.

### H6. The issue-to-test check missed an ambiguity

- Evidence: the test needs the badge accent `#307E9F`. The issue says "the blue/cyan used by other elements". In the
  dark theme the button color `#297AA0` and the prominent color `#3994BC` are also blue. Both arms chose one of
  those. The H3 check named this caveat (`../DEVIATIONS.md`), and it decided the outcome.
- Also, the parent already resolves the background to the badge accent (`theme.ts`: `STATUS_BAR_REMOTE_ITEM_BACKGROUND`
  falls back to `ACTIVITY_BAR_BADGE_BACKGROUND`). The real defect is the hover (`darkerHover`), and the issue does not
  describe the hover.
- Proposal: in the H3 check, reject a task when the issue allows more than one reasonable value and the test accepts
  only one. For the next try, use a bug with one correct behavior (a crash, a wrong result, a missing case in logic).

### H7. Small items

- `analyze` again reports "First reference file: never". It misses relative paths after `cd`.
- zsh `no matches found: --include=*.ts` cost one call in each arm, as in iteration 1.

## Next step (needs agreement)

1. Decide H5: require the test run in the prompt, or accept first-attempt edits.
2. Product: P9 (load instruction, or always-loaded `context_brief`) and P2 (unconditional first step). After a build,
   rerun.
3. Choose the next task with the stricter H3 check (H6), and prepare it seeded from the vscode#350666 home.

## After the decisions (preparation for iteration 3)

- H5: the prompt now requires the test run in both arms (PROTOCOL.md 4.5, pilot change for iteration 3).
- H6: vscode#350666 is replaced by vscode#349930 under the stricter check (`../DEVIATIONS.md`). It qualified:
  fail-to-pass `src/vs/platform/agentHost/test/node/copilotSessionLauncher.test.ts`, verifier 13 s.
- P7, more evidence: vscode#349930 was seeded from the vscode#350666 home. The index took 19.3 min wall (structure
  ready at 15.5 min), and the home grew again, from 15.8 GB to 23.6 GB. Each seeded build keeps the old snapshots, so
  the size keeps growing.
