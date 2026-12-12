# Agent Efficiency v1: deviations

Record each change to the frozen protocol here: the date, the section, the change and the reason.

The protocol is not frozen yet. The entries below are pilot changes.

## 2026-12-12, section 4.4 (pilot): task vscode#350545 replaced by vscode#350666

- Change: the pilot adds a selection check (decision H3 of pilot iteration 1). Before a task is used, its
  fail-to-pass test must agree with the issue text: the test checks behavior that the issue asks for, through code
  that exists at the parent commit or that the issue names. Issues that describe behavior and do not name files or
  identifiers are preferred. The check is a manual reading of the issue and the reference test diff.
- Reason: the fail-to-pass test of vscode#350545 expects the new color to have no default. The issue asks for a
  fallback to `textLink.foreground`. Both arms followed the issue and failed (pilot iteration 1).
- Tasks checked in sampled order and rejected:
  - `vscode#350545`: the test contradicts the issue (see above).
  - `vscode#349891`: the tests call a new `commit(uri, message, {all, signCommit})` method that the issue does not name.
  - `vscode#349275`: the tests check new parser fields (`pubkeyAuthentication`, `preferredAuthentications`) and
    `PreferredAuthentications` behavior that the issue does not ask for.
  - `vscode#349302`: the tests check internal session plumbing (`rpc.agent.getCurrent`, parsed-agent fields).
  - `vscode#351264`: the runnable test checks worktree ownership and concurrent removals, not the host label in the
    issue.
- Selected: `vscode#350666` (remote indicator color in the 2026 themes). The test uses existing color identifiers and
  checks behavior: the remote indicator background is the theme accent (the badge color), the hover is darker with
  the same hue, and both states have a contrast of 4.5 or more. Caveat: in the dark theme the badge accent
  (`#307E9F`) and the button color (`#297AA0`) differ, and "the blue/cyan used by other elements" can mean either.
