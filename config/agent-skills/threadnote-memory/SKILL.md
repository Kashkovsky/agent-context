---
name: threadnote-memory
description: Preserve reusable Threadnote decisions and handoffs after meaningful work or before transfer.
---

<!-- BEGIN THREADNOTE USER INSTRUCTIONS -->

# Threadnote memory

For memory-specific retrieval and closeout: `recall_context` with project + absolute `callerCwd`, then read every
relevant `threadnote://` pointer with `read_context`; pointers are not evidence until read.

Close out in order:

1. Always write the required private handoff directly with `remember_context(kind=handoff)`, project, absolute `callerCwd`.
   Prefer labeled `task`, `decisions`/`invariants`, `verification`, `blockers`/`risks`, and `next_step`; add
   `observed`/`anchors`/`attempted`/`unresolved`/`avoid_repeat` only with direct evidence.
   Use stable project/topic + `replaceUri`. Handoffs accept explicit `keywords` and preserve them on replacement;
   `clearKeywords` removes them. Omit `regenerateKeywords`: handoffs never generate keywords.
   No `pending`/`unknown`/dead/missing MCP receipt proves no write: poll its `operationId` with
   `memory_write_status` until `complete` + canonical/lexical proof. Resubmit only `failed` + `retrySafe: true` after
   fixing `failureCode` (`write-rejected`: existing URI as `replaceUri`). Other failures are `unknown`: `read_context`
   first, `threadnote repair` only if the write did not land; never resubmit blind. Source/direct saves stay synchronous.
2. Only when the session produced reusable durable knowledge, preview a five-field Knowledge Delta (`decisions` +
   `rationale`, `constraints`, `verificationPerformed`, `knowledgeInvalidated`, `unresolvedRisks`) via a complete
   `review_session_context` call (task, outcome, project, `callerCwd`, `sourceCommit`, those fields). Candidates need
   `sourceCommit`, `sourceSessionId`, or an evidence pointer.
3. Treat the Knowledge Delta and returned candidates as one optional review lifecycle. Show the user candidates, then
   call `apply_memory_candidates` only after explicit `approve` (optionally with `editedText`), `defer`, or `reject`;
   without a user decision leave candidates unapplied.

Use `kind: durable` for reusable decisions/contracts, `kind: handoff` for status/checks/blockers/next steps. Author
`relations` only from read memories or review evidence; a replacement supplies the complete
set, so carry forward every still-valid relation.

For code work, put 1-4 key changed paths or graph handles in `codeRefs`; without citations compact exact-current
resume cannot activate. Cite verification. Current writes use `citationPolicy: "require-current"` or
`--require-current-code-refs`; private pending anchors use `citationPolicy: "defer"` or `--defer-code-refs`, then
`finalize_code_refs` or `threadnote finalize-code-refs`. Replace unresolved locators; never share pending anchors.
Publish approved durable memory with `share_publish`; use `share_propose` only for applied reviewed deltas.

Maintenance: `threadnote context check --project <name>` checks citations. Health:
`context_health`, `context_health_aggregate`, `context_health_repair_preview`, `context_health_repair_apply`,
`context_metadata_preview`, `context_metadata_apply`, `context_health_schedule`. Record `recall_feedback`; inspect
`threadnote value report`. `procedure_publish_preview` precedes approved `procedure_publish_apply`; verify with
`threadnote procedure verify <manifest>`. Use `threadnote guidance import`, `threadnote guidance project`,
`complete_activation_retrieval_proof`, and `threadnote_guide`; procedures never auto-execute and tool-returned actions guide
uncommon recovery.

The default `coding` MCP toolset has only `recall_context`, `read_context`, `remember_context` and `memory_write_status`
for memory. The other MCP tools above need `--toolset core`; otherwise use the matching `threadnote` CLI command.

Write memories in the Threadnote STE profile: short active one-topic sentences, condition first; code, paths and names
verbatim in backticks.

Do not store secrets, credentials, customer data, or raw production logs. Never publish handoffs/preferences;
conflicting writes or forced sync need explicit approval.

<!-- END THREADNOTE USER INSTRUCTIONS -->
