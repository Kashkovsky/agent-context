# Agent Efficiency v1

This study measures whether a coding agent with Threadnote 6 installed completes real repository tasks with fewer
provider tokens and in less wall time than the same agent without Threadnote. Read [PROTOCOL.md](PROTOCOL.md) for the
design, hypotheses, metrics and analysis.

## Status

The protocol is a **draft**. No task is sampled and no run has started. The fields that are `null` in
[study.json](study.json) get their values when the protocol is frozen.

## Files

| File            | Contents                                                          |
| --------------- | ----------------------------------------------------------------- |
| `PROTOCOL.md`   | The pre-registered design. It is frozen by a tag before any run.  |
| `study.json`    | The pinned parameters: arms, repositories, budgets, agent, model. |
| `DEVIATIONS.md` | Every change made after the freeze, with its reason.              |

## Planned work

These items come in later changes, in this order:

1. `tools/build-pool`: builds `tasks/pool.json` from merged pull requests by the rules in protocol section 4.2.
2. `tools/sample`: picks the tasks from the pool with the frozen seed (section 4.4).
3. `tools/prepare`: makes each task checkout and, for the Threadnote arm, a Threadnote home with a ready graph and
   semantic index.
4. `tools/run`: runs one task in one arm with an isolated agent configuration and records the agent stream.
5. `tools/verify`: applies the diff and the held-out tests and runs the verifier (section 6.4).
6. `tools/report`: computes the metrics and intervals of section 8 from the run records.
7. `tools/fixed-cost`: measures the fixed cost for each turn in each arm (section 6.3).

## Reproduction

When the tools exist, an evaluator needs:

- this directory at the frozen tag;
- the Claude Code CLI and the Threadnote release pinned in `study.json`;
- a provider API key for the pinned model.

The evaluator runs the tools in the order above and compares the published run records with their own.
