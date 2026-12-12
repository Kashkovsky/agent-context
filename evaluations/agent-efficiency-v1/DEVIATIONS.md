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

## 2026-12-12, section 4.4 (pilot): task vscode#350666 replaced by vscode#349930

- Change: a stricter selection check (decision H6 of pilot iteration 2). The issue must describe the defect that the
  fail-to-pass test checks, and the issue must allow only one correct behavior. A task whose test fixes one design
  among several reasonable ones is rejected. A task whose only behavior tests cannot run with the named test command
  (browser or electron tests) is also rejected.
- Reason: in vscode#350666 the issue allows several blue accents and does not describe the hover defect. Both arms
  chose a reasonable blue other than the badge accent and failed (pilot iteration 2).
- Tasks checked in sampled order and rejected:
  - `vscode#350666`: see above.
  - `vscode#350385`: several designs can separate the debug console colors from editor customizations; the tests
    check one new color resolution API.
  - `vscode#350776`: several fixes are possible (do not start the agent host, or do not pre-warm a session); the tests
    check one warming design.
  - `vscode#349909`: the issue describes a frozen window; the test checks a text buffer change that the issue does not
    describe.
  - `vscode#349354`: the behavior tests are browser and electron-browser tests.
  - `vscode#349732`: several ways to warn about an unknown routed model are possible; the tests check one catalog and
    picker design.
- Selected: `vscode#349930` (a sandboxed canvas extension cannot write its private state). The issue states one
  expected behavior: the extension can write its own private state, and only that. The node test checks that the
  launcher creates the granted `extension-data` directory before the session starts, so a first save works, and that
  it does not create it when the sandbox does not grant it.

## 2026-12-12, section 4.4 (pilot): vscode#349930 is invalid; replaced by vscode#348805

- Change: the pilot results on vscode#349930 (iteration 3) are recorded as invalid for effect claims, and the task is
  not run again.
- Reason (pilot H8): vscode#348961 has the same issue as vscode#349930 and was merged before the parent commit of
  vscode#349930. It added the `extension-data` write grant, which is most of what the issue asks. What was left (the
  launcher must create the folder, because the sandbox cannot create it in a protected parent) is not in the issue
  text. Neither arm could find it from the issue.
- The iteration 3 records stay as product evidence (`context_brief` as the first call, P10, P11, P7).
- Candidates checked after vscode#349930 in sampled order: see `pilot/iteration-3.md`, section "After the decisions".
- Selected: `vscode#348805` ("send_message to a session evicted as idle fails with 'Unknown chat owner' instead of
  restoring it"). The fail-to-pass node tests check that `send_message` restores an evicted session before the turn.
  Caveat: the issue also accepts a fallback, "say the target is evicted and must be reopened", if restoring is not
  possible. An arm that takes the fallback fails the test. The analysis of the run records whether an arm takes the
  fallback, and why.
