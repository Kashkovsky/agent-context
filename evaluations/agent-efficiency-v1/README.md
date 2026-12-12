# Agent Efficiency v1

This study measures whether a coding agent with Threadnote 6 installed completes real repository tasks with fewer
provider tokens and in less wall time than the same agent without Threadnote. Read [PROTOCOL.md](PROTOCOL.md) for the
design, hypotheses, metrics and analysis.

## Status

The protocol is a **draft**. No task is sampled and no run has started. The fields that are `null` in
[study.json](study.json) get their values when the protocol is frozen.

## Files

| File              | Contents                                                                         |
| ----------------- | -------------------------------------------------------------------------------- |
| `PROTOCOL.md`     | The pre-registered design. It is frozen by a tag before any run.                 |
| `study.json`      | The pinned parameters: arms, repositories, test patterns, budgets, agent, model. |
| `DEVIATIONS.md`   | Every change made after the freeze, with its reason.                             |
| `tools/`          | The study tools. One entry point for each step, run by Bun.                      |
| `tasks/`          | Pool, sampled order, qualification records, selection and run schedule.          |
| `runs/`           | One directory for each run attempt: input, stream, diff, run and verify records. |
| `results/`        | Index cost, fixed cost and the report.                                           |
| `work/` (ignored) | Clones, checkouts and Threadnote homes. Not published.                           |

## Requirements

- Bun 1.4 or later, git, and `gh` signed in to GitHub (read-only use, for `build-pool` only).
- The Claude Code CLI and the Threadnote release pinned in `study.json`, on `PATH`.
- A provider API key for the pinned model in `ANTHROPIC_API_KEY` (for `run` and `fixed-cost` only).
- The toolchains of the repositories: Node.js and pnpm for `microsoft/vscode`, Go for `kubernetes/kubernetes`.
- macOS (`sandbox-exec`) or Linux (`unshare`) for the offline verifier. On other systems pass `--isolation none` and
  report it.

All paths in the commands are relative to this directory. The tools take `--help`.

## Reproduction

1. Build the pool. The dates are an example: use the merge window that the frozen protocol names. A window after the
   training cutoff of the model lowers the risk of task leakage.

   ```sh
   bun tools/build-pool.ts --since 2026-07-01 --until 2026-09-30
   ```

2. Make the sampled order. The seed is the SHA-256 of the frozen protocol commit ID.

   ```sh
   bun tools/sample.ts --protocol-commit "$(git rev-list -n 1 agent-efficiency-v1-protocol)"
   ```

3. Prepare and qualify tasks in the sampled order. `sample --finalize` lists the tasks that it still needs. Repeat
   until it writes `tasks/selection.json` and `tasks/schedule.json`.

   ```sh
   bun tools/sample.ts --protocol-commit "$(git rev-list -n 1 agent-efficiency-v1-protocol)" --finalize
   bun tools/prepare.ts --task 'kubernetes#143727'
   ```

   `prepare` writes `tasks/qualification/<task>.json` and, for a qualified task, the Threadnote home and
   `results/index-cost/<task>.json`.

4. Run the schedule in its order. A recorded run is skipped, so the loop can start again after a stop.

   ```sh
   bun -e 'for (const r of (await Bun.file("tasks/schedule.json").json()).runs) console.log(r.taskId, r.arm, r.repetition)' |
     while read -r task arm rep; do bun tools/run.ts --task "$task" --arm "$arm" --repetition "$rep"; done
   ```

5. Verify every run attempt without network access.

   ```sh
   find runs -name run.json -exec dirname {} \; | sort | while read -r dir; do bun tools/verify.ts --run "$dir"; done
   ```

6. Measure the fixed cost for each turn on one prepared task of each repository.

   ```sh
   bun tools/fixed-cost.ts --task 'kubernetes#143727'
   ```

7. Make the report: `results/report.json` and `results/report.md`.

   ```sh
   bun tools/report.ts
   ```

## Tool checks

The tools are outside the Threadnote application. Their checks do not call a model or the network:

```sh
bun test tools/test
bun ../../node_modules/typescript/bin/tsc -p tsconfig.json
bun tools/test/smoke.ts
```

`smoke.ts` makes a small fixture repository and runs `sample`, `prepare`, `run`, `verify`, `fixed-cost` and `report`
with a fake Claude Code CLI (`tools/test/fake-claude/claude`), which prints a stream-json sample. It uses the
Threadnote on `PATH` for the Threadnote home; pass `--no-threadnote` to leave that part out.

## What an evaluator compares

The study publishes `tasks/`, `runs/` and `results/`. An evaluator runs the same steps with the same pins and compares
their records with the published records. Ratios between arms are comparable across machines; absolute times are not.
