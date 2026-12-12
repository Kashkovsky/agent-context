# Agent Efficiency v1: protocol

Status: **draft**. This protocol is not frozen. No run has started. The protocol is frozen when the tag
`agent-efficiency-v1-protocol` points at a commit that changes this file. After the freeze, every change goes into
[DEVIATIONS.md](DEVIATIONS.md) with its reason and date.

## 1. Question

Does a coding agent with Threadnote 6 installed complete real repository tasks with fewer provider tokens and in less
wall time than the same agent without Threadnote?

This study tests Threadnote 6 as a user installs it. It does not isolate single features. The Threadnote arm can use
task-grounded navigation, `context_brief`, the code graph, semantic queries and memory. The agent decides which tools to
use. The protocol does not script tool calls.

## 2. Hypotheses

The hypotheses are fixed before any run.

- **H1 (primary):** On cross-file tasks, the Threadnote arm uses fewer provider tokens per verified completion than the
  bare arm.
- **H2:** On cross-file tasks, the Threadnote arm uses less wall time per verified completion than the bare arm.
- **H3:** On all tasks, the verified completion rate of the Threadnote arm is not lower than the bare arm by more than
  10 percentage points (non-inferiority).

Local tasks (section 4.3) are reported for each metric, but the study makes no claim for them. We expect a tie or a
small loss there, because each turn carries the fixed cost of the tool definitions.

## 3. Arms

Both arms use the same agent executable, the same model, the same parameters, the same task text, the same repository
checkout and the same step and token budgets. Only the items in the table are different.

| Item               | `bare`                                            | `threadnote`                                                  |
| ------------------ | ------------------------------------------------- | ------------------------------------------------------------- |
| MCP servers        | None (`--strict-mcp-config` with an empty config) | Threadnote only, installed by `threadnote mcp-install claude` |
| Agent instructions | None beyond the agent default                     | The instructions and skills that `mcp-install` installs       |
| Code graph         | Not built                                         | Built and ready before the timer starts                       |
| Semantic index     | Not built                                         | Set up and ready before the timer starts                      |
| Memory             | None                                              | Empty Threadnote home. No memory is seeded.                   |
| Built-in tools     | Read, search, edit, shell                         | The same                                                      |

Memory starts empty, so no arm gets a handoff or prior knowledge of the task. This makes the comparison stricter than
the GraphMem Continuation v1 study, which gave its Threadnote arm a handoff.

## 4. Tasks

### 4.1 Repositories

- `microsoft/vscode` (TypeScript, large)

The study uses one repository. The repository is pinned to one clone URL. Each task pins its own base commit.

### 4.2 Candidate pool

A script builds the candidate pool from merged pull requests. A pull request is a candidate only when all these
conditions are true:

1. It is merged into the default branch and links an issue that describes the defect or change.
2. It adds or changes at least one test that fails on the parent commit and passes on the merge commit
   (fail-to-pass).
3. The verifier for the task runs in less than 10 minutes on the reference machine (section 7).
4. Its non-test change has between 5 and 400 changed lines.
5. It does not change only documentation, generated files, dependencies or build configuration.
6. The issue text does not contain the patch or name the exact lines to change.

The pool, the commit of the selection script and the query date are committed to `tasks/pool.json` before sampling.

The rules are mechanical. `study.json` gives the patterns of test files, runnable tests and excluded files for the
repository.

- Rule 1: the pull request has a GitHub closing issue reference. When there are more, the issue with the lowest number
  is used. The issue text must have at least 40 characters after the clean-up of section 4.5.
- Rules 2 and 3 need a real test run. `build-pool` only checks that the pull request changes a runnable test file.
  `prepare` runs the tests in the sampled order (section 4.4). A task that fails rule 2 or 3 is not a pool task, and
  the next task in the order takes its place. The qualification record of each task is committed.
- Rule 4 counts the added and deleted lines of all non-test files.
- Rule 6 rejects an issue that contains a diff, or that names a changed file with a line number (`path:12` or
  `path#L12`).

### 4.3 Categories

The category of a task comes from its reference patch, not from a judgment:

- **cross-file:** the non-test change touches 3 or more files, or it touches 2 or more top-level source directories.
  A top-level source directory is a source root from `study.json` and the next path segment (for example
  `src/vs/workbench` or `extensions/git`), or the first path segment when no root matches.
- **local:** all other tasks.

### 4.4 Sampling

The study samples 12 cross-file tasks and 6 local tasks from the pool, all from `microsoft/vscode`. The sampler is
deterministic. Its seed is the SHA-256 of
the frozen protocol commit ID, as lowercase hexadecimal text. In each category, the tasks are sorted by
the SHA-256 of the seed, a line feed and the task ID. A different seed or a
replacement task is a deviation. The only allowed replacement is a task whose verifier fails on the merge commit in the
reference environment. That task is replaced by the next task from the same sampled order, and the replacement is
recorded.

### 4.5 Task input

The agent gets the issue title and body, as plain text, with links and images removed. The agent gets no file names,
no test names and no patch hints from the pull request. The checkout is the parent commit with the fail-to-pass tests
removed. The verifier adds those tests again after the run.

- The prompt is `agent.promptTemplate` in `study.json` with the issue title and body.
- The checkout is a repository with one commit: the tree of the parent commit. It has no git history, so the agent
  cannot read the merge commit. A test file that the reference pull request changes keeps its parent content; the
  verifier replaces it with the merge-commit content.
- The repository setup commands (for example the package install) run in the checkout before the run.
- Pilot change (iteration 2, not frozen): the prompt names the unit-test command, with the same text in both arms. It
  names the command pattern (build, then run one test file), not a test file, so it does not point to the reference
  tests. Reason: in pilot iteration 1 neither arm built or tested its change, so success depended on the first edit
  only. The pilot prompt is in `pilot/study.json`.
- Pilot change (iteration 3, not frozen): the prompt requires the test run ("Before you finish, run the unit tests
  that cover your change this way and make them pass."), with the same text in both arms. Reason: in pilot iteration 2
  neither arm ran a test although the prompt named the command, so the runs measured first edits only.
- Pilot change (before iteration 4, not frozen): the verifier and the prompt run tests with `pnpm run test-node
  --run <file>`, the repository's own script, in place of a direct `mocha test/unit/node/index.ts`. Reason: older
  vscode commits have `test/unit/node/index.js`, so the direct command found no tests (vscode#348805 qualification).
  The script names the right runner file at each commit.

## 5. Runs

- 18 tasks × 2 arms × 3 repetitions = 108 runs.
- The run order is a random permutation from the same seed. Arms of the same task run next to each other in random
  order, so changes in provider latency affect both arms equally. A block is one task and one repetition. Blocks are
  sorted by the SHA-256 of the seed and the block. The first hexadecimal digit of a second hash sets the arm order.
- All runs use the same checkout path and the same home path, so the prompts of the two arms are equal.
- Both arms run with `--dangerously-skip-permissions` and without the `WebFetch` and `WebSearch` tools, so the agent
  cannot read the pull request on the web. The shell can still reach the network; this is a known limit.
- Each run uses a fresh agent configuration directory, a fresh Threadnote home (Threadnote arm) and a fresh checkout.
  No state crosses between runs.
- Budgets for each run: 150 agent steps, 5,000,000 provider tokens and 45 minutes wall time. A run that reaches a
  budget ends as a failure and its usage counts.
- The step budget is `--max-turns`. The harness stops the agent when the counted tokens pass the token budget or when
  the wall time passes the time budget.
- An infrastructure failure (provider error before the first agent turn, or a crash of the harness) is run again one
  time. Every run again is logged. A second infrastructure failure is a failed run. The harness records a provider
  error before the first agent turn when the stream has no assistant message and the agent exits with an error.

## 6. Measurements

### 6.1 Primary metric

**Provider tokens per verified completion** for each arm: the sum of all tokens of all runs in the arm (input, cache
read, cache write and output), divided by the number of verified completions. Failed runs count in the numerator. The tokens of a run come from the per-model usage in the final `result` event of
the stream, which includes background models. When a run has no `result` event (a budget stop), the tokens are the sum
of the usage of each distinct assistant message.

### 6.2 Secondary metrics

- Wall time per verified completion (from the start to the end of the agent process).
- Cache-adjusted cost per verified completion, with the provider's public price table on the freeze date.
- Verified completion rate.
- Agent turns and tool calls for each run.
- Turns until the agent first reads a file from the reference patch: the turn of the first tool call whose input
  names a non-test file of the reference patch.
- Threadnote tool calls by tool (Threadnote arm only).

### 6.3 Costs reported apart

These costs are reported apart and are not in the primary metric:

- **Fixed cost for each turn:** the tokens of the system prompt and tool definitions in each arm, measured with a
  one-turn run that asks for the reply `OK`. The value is the input, cache-write and cache-read tokens of that run,
  median of 3 measurements.
- **Index cost:** the wall time, CPU time and disk use to build the code graph and the semantic index for each
  repository, measured one time for each base commit. The wall time includes the wait until the graph and its vectors
  are ready. Semantic setup only turns on the compiler-backed analysis (TypeScript only in this release); the compiler
  starts at the first semantic query, so that start is in the run.

### 6.4 Verification

A run is a verified completion only when the verifier passes:

1. Apply the agent's final diff to a clean checkout of the base commit.
2. Add the fail-to-pass tests from the reference pull request.
3. Run the fail-to-pass tests. All must pass.
4. Run the pass-to-pass tests recorded for the task. All must pass.

The verifier runs without the agent and without network access. A model does not judge the result.

- A test unit is a node unit test file of `microsoft/vscode`.
- The fail-to-pass units are the runnable test units that the reference pull request changes.
- The pass-to-pass units are existing test units next to the changed source files that pass on the parent commit and
  on the merge commit: the test files in `test/` folders in the directory of a changed file or up to two levels above
  it. At most 10 units.
- The build and test steps run in a sandbox that blocks all network access except loopback (`sandbox-exec` on macOS,
  a network namespace on Linux).

## 7. Environment

- Agent: Claude Code CLI in headless mode (`claude -p --output-format stream-json`). The stream gives the provider
  usage for each turn. The exact CLI version and its SHA-256 are pinned in `study.json`.
- Model: one model ID and one set of parameters, pinned in `study.json`.
- Threadnote: one release, pinned by version and binary SHA-256 in `study.json`. It must include the fix for the
  MCP query-time regression found during 6.0.0 beta 2 work, or the speed result will measure a known defect. The
  Threadnote home of the arm is made with `threadnote install --no-start --no-model-setup` (run from a copy of the
  pinned version folder in the home's own installation root), `threadnote models install` and `models select` (the bundled embedding
  model), `threadnote mcp-install claude --apply`, `threadnote graph index --wait-vectors` and `threadnote semantic setup --yes`.
  The index cost (section 6.3) is the full build, structure plus embedding. The time until the structure is ready for
  queries is recorded as a second number.
- Reference machine: recorded in `study.json` (CPU, memory, OS, disk). Evaluators on other machines report their
  machine. They compare ratios between arms, not absolute times.

## 8. Analysis

- Results are paired by task. For each metric, the effect is the ratio of the Threadnote arm to the bare arm.
- Confidence intervals: 95% bootstrap with 10,000 resamples, clustered by task.
- H1 and H2 pass when the upper bound of the interval for cross-file tasks is below 1.0.
- H3 passes when the lower bound of the completion-rate difference is above −10 percentage points.
- Results are reported for cross-file tasks, local tasks and all tasks, and for each task.
- The report shows every run, including failures and runs again.

## 9. Threats to validity

- **Task leakage:** the model can know a fixed public defect from training data. Both arms have the same risk. The
  report gives the date of each merge commit and the training cutoff of the model.
- **Agent choice:** the result applies to the tested agent and model. Other agents can use the tools differently.
- **Prompt caching:** caching can hide the fixed cost of tool definitions. The report gives raw and cache-adjusted
  values.
- **Small sample:** 18 tasks are a small sample. The study is a measurement of these tasks, not a general claim.
- **Author bias:** the Threadnote authors wrote this protocol. The study controls this with a pre-registered protocol,
  deterministic sampling, a verifier that does not use a model, and public raw records.

## 10. Reproduction

An external evaluator follows [README.md](README.md). The evaluator needs only the items in this directory, the pinned
releases and a provider API key. The study publishes these records for each run: the task input, the agent stream
with usage, the final diff, the verifier log and the timing. The records contain no credentials and no machine-local
secrets.
