# Pilot iteration 3

Quick try 3 on task `vscode#349930`, with 1 run per arm. This is not an effect estimate.

## Set-up

| Item       | Value                                                                                                                 |
| ---------- | --------------------------------------------------------------------------------------------------------------------- |
| Task       | `vscode#349930`: "Sandbox blocks canvas extension from writing its private state". Cross-file, 21 non-test lines      |
| Model      | `claude-sonnet-5-5`, headless `-p`, `bypassPermissions`                                                               |
| Threadnote | `v6.0.0-beta.2.local.g7757867aaf3cbdb5fc6de76c2f678f099a251827`, SHA-256 `26a783de…3029`. Includes P2, P6, P7, P8, P9 |
| Index      | The d594a494c index of the same task was accepted. The update took 41 s, and the structure was ready at 9 s           |
| Prompt     | Requires the test run (decision H5), the same text in both arms                                                       |
| Records    | `runs/vscode-349930/`, `results/`; iteration 2 records moved to `iterations/2/`                                       |

Spend: 2,214,063 tokens for the two runs and 46,182 for the fixed-cost turns. The pilot total is about 3.5M of the
25M cap.

## Results

| Arm        | Verified                | Turns | Tool calls                 |  Tokens | Wall s | Tests run                           |
| ---------- | ----------------------- | ----: | -------------------------- | ------: | -----: | ----------------------------------- |
| bare       | no (empty diff)         |    25 | 24 Bash                    | 1045.1k |    101 | `sandboxConfigForSdk.test.ts`: pass |
| threadnote | no (fail-to-pass fails) |    25 | 1 `context_brief`, 24 Bash | 1076.5k |    109 | `sandboxConfigForSdk.test.ts`: pass |

- H5 worked: both arms built and ran a test file. Neither ran the launcher test (the fail-to-pass file).
- Both arms found that the `extension-data` write grant already exists (`sandboxConfigForSdk.ts`,
  `getExtensionSandboxDefaults`), and traced it through `copilotSessionSandbox.ts` and `copilotSessionLauncher.ts`.
  Neither found the real cause: the sandbox can write inside `extension-data` but cannot create the folder in the
  protected parent, so the launcher must create it first.
- bare changed nothing and asked the user a question. threadnote changed how a nested deny withholds the grant
  (a guess, which it said), and the fail-to-pass test still fails.

## The questions from the coordinator

1. **Was `context_brief` the first call?** Yes. In turn 1 the agent called `context_brief` with a good task text
   ("Sandbox blocks canvas extension from writing private state under extension-data; …"), in parallel with a Bash
   grep. `context_brief` is loaded upfront: the transcript `deferred_tools_delta` lists the other 8 Threadnote tools
   but not `context_brief`.
2. **Its cost against what it saved.** Cost: 429 result tokens, 10.3k tokens carried in later turns, 3.7 s. Fixed
   cost: +1,534 prompt tokens per turn (+6.9 %; it was +870 before `context_brief` was always loaded), about 38k over
   25 turns. Saving: none. The brief pointed to the wrong code (see P10), the agent did not use it, and its first
   correct file came from grep in turn 4. In total the threadnote arm used 31k more tokens (+3.0 %) and 8 s more.
3. **Test pass or fail.** Both arms fail the hidden test. Both passed the test file that they chose to run.
4. **Home size after P7.** The vscode#349930 home is 22 GB. The graph database is 19.8 GB, with 1 active and 2 retired
   snapshots. Only 1.1 GB is reclaimable (5.5 %, below the 20 % compaction threshold). A cold build of vscode is
   8.1 GB. So retention retires the old snapshots, but the database does not shrink (see P7 below).

## Product friction (Threadnote)

Ranked by token or time cost.

### P10. `context_brief` returns unrelated code for a precise task text

- Evidence: the brief (`runs/vscode-349930/threadnote/rep-1/attempt-1/stream.jsonl`, first tool result) gave
  `State: partial`, and 4 symbol cards with scores 0.16–0.19: `LocalExtensionsProvider.updateExtensionState`
  (userDataSync), `ExtensionFeaturesManagementService.onDidStorageChange`, and
  `CopilotCanvasesWidget.updateExtensionState`. None is in the agent host sandbox code. The literal
  `extension-data` occurs in exactly one source line (`sandboxConfigForSdk.ts:267`), and a plain grep found it.
- Suspected cause: ranking by symbol-name words ("extension", "state") without a literal or path match for the
  distinctive terms in the task (`extension-data`, `sandbox`, `canvas`).
- Proposed change: give a literal or string-constant match for a distinctive task term a high score, and add the
  enclosing function and its callers as cards. A partial brief with scores below about 0.2 should say that it found
  no strong match, so the agent does not trust it.

### P7 (partly fixed). Retired snapshots do not give back disk space

- Evidence: see question 4. The home did not shrink from 23.6 GB (d594a494c), and the database keeps 19.8 GB for one
  active snapshot of about 8 GB.
- Proposed change: delete the rows of retired snapshots that no active snapshot shares, and compact when the
  reclaimable part is large in absolute terms (here 11 GB of probable dead data is not even on the freelist).

### P11. The fixed cost doubled when `context_brief` became always loaded

- Evidence: +870 → +1,534 prompt tokens per turn. Over a 25-turn run that is about 38k tokens, more than the whole
  extra cost of the arm.
- Proposed change: shorten the `context_brief` description and input schema, because they are now in every turn.

## Harness and protocol problems

### H8. The issue does not state the cause, and neither arm found it

- The issue states one behavior, so the H6 rule holds. But the fix needs a fact that is not in the repository text:
  the sandbox cannot create a folder in a protected parent. Both arms read the right code and stopped. This makes the
  task a test of sandbox knowledge more than of navigation.
- Proposal: keep the task for one more try with the next build, because it is the first task where both arms do
  real exploration (25 turns). If it fails again in both arms, replace it.

### H9. The agents run a test file of their own choice

- Both arms ran `sandboxConfigForSdk.test.ts`, not the launcher test. That is expected: the prompt does not name the
  hidden test. No change proposed.

### H10. Small items

- `analyze` again cannot find the "first reference file" of the bare arm (relative paths after `cd`).
- zsh `no matches found: --include=*.ts` cost 2 to 3 calls in each arm.

## Next step (needs agreement)

1. Product: P10 (brief ranking for precise task text) is now the main cost. P11 is cheap. P7 is still open.
2. Rerun this task once with a build that has P10, before a new task.

## After the decisions: a replacement candidate (no agent runs)

- Screened with the H6 rule, in sampled order after vscode#349930: 350224, 348733, 349157, 349577, 349278, 351052,
  348869, 349252, 350433, 348662, then 349781 to 348714. Rejected for several valid designs or outcomes (for example
  350011: the issue accepts "continues or stops"), new names in the tests (349278 `selectDefaultPushRemote`, 348662
  `cachedTokens`), browser-only tests, or a feature request in place of a defect.
- vscode#348961 has the same issue as vscode#349930. It is the earlier PR that added the `extension-data` write grant,
  and vscode#349930 is the follow-up that creates the folder. This explains H8: most of what the issue asks was fixed
  before the parent commit of vscode#349930. vscode#348961 is not usable either: its test grants the shared root, and
  the issue asks that an extension not reach other extensions' data.
- Pre-qualified: **vscode#348805**, "send_message to a session evicted as idle fails with 'Unknown chat owner'
  instead of restoring it". The issue's expected behavior is to restore the evicted session before the turn starts,
  and the node tests check that. Fail-to-pass `agentService.test.ts` and `sessionServerTools.test.ts`, verifier 63 s.
  Caveat: the issue also allows "say the target is evicted" if restoring is not possible.
  It has no Threadnote home yet. It gets one seeded from vscode#349930 with the next build.

### H11. The test command did not work at older commits (fixed)

- Evidence: the first qualification of vscode#348805 failed in 0.4 s at the merge commit: "No test files found:
  test/unit/node/index.ts". At that commit the runner is `test/unit/node/index.js`.
- Fix: the verifier and the prompt use the repository's own script, `pnpm run test-node --run <file>`. It was checked
  at both commits (vscode#348805: 145 passing; vscode#349930: 61 passing) and offline under sandbox-exec. The
  vscode#349930 qualification ran with the direct command, which is the same as the script at that commit.

## Offline brief probe, before P10 (build g7757867a, no agent tokens)

`tools/probe-brief.ts` runs `threadnote context brief` in the run slot against the prepared home of a task, and
writes `results/brief-probe/<task>-<build>.json`. The same probe runs again with the P10 build.

| Task          | Task text                                   | Top cards (score)                                                                                                                              | Relevant? |
| ------------- | ------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- | --------- |
| vscode#349930 | issue title                                 | `McpServer._removePotentialSandboxBlocks` (0.13), `CopilotCanvasesWidget.updateExtensionState`, `LocalExtensionsProvider.updateExtensionState` | no        |
| vscode#349930 | the agent's text in iteration 3             | the same 4 cards as in the run (0.16–0.19)                                                                                                     | no        |
| vscode#348805 | issue title                                 | `applySendMessageTool` (`sessionServerTools.ts`, 0.235), then UI owner helpers                                                                 | partly    |
| vscode#348805 | text that names `startPrompt` and restoring | `AgentService._startSessionPrompt` (`agentService.ts`, 0.23), `applySendMessageTool`                                                           | yes       |

- The vscode#349930 probe gives the same cards as the run, so the probe is a valid offline check for P10.
- The reference fix of vscode#348805 changes `agentService.ts`, `agentServiceFoundation.ts` and
  `sessionServerTools.ts`. The brief names 2 of the 3 files when the text names the behavior.
- P7, more evidence: the vscode#348805 home, seeded from vscode#349930 on g7757867a, is 28 GB (database 30.2 GB
  apparent). The index took 21.8 min (structure ready at 16.7 min). The size still grows with each seeded build.
