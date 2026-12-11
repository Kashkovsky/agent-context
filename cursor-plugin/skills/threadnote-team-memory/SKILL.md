---
name: threadnote-team-memory
description: Use the remote Threadnote team memory tools of the `threadnote` MCP server entry. Use in a Cursor Cloud agent or another agent that has no local Threadnote installation.
---

# Threadnote team memory

Use these rules when the `threadnote` MCP entry is the remote team memory server. The tools are `recall_context`,
`read_context`, `list_context`, `remember_context`, and `memory_write_status`. The server has no access to your
workspace.

## Rules for each call

- Pass `project` on each call. Use the repository name as the project.
- Never pass `callerCwd` and never depend on it. The server does not read your working directory.
- When you write the first durable memory of a new project, pass `share` to select the team share. For a known
  project, the server selects the share.
- Never store secrets, credentials, customer data, or raw logs.

## Start of a task

1. Find the handoff scope: the branch name, or the run ID when there is no branch.
2. Call `recall_context` with `project`, a query for the task, and `handoffScope` set to the handoff scope. The result
   points to the active handoff of this project and scope, if one exists.
3. Read each useful `threadnote://` pointer with `read_context`. A pointer is not evidence until you read it. Keep the
   `contentHash` of each durable memory that you read.

## During a task

- Each write returns a receipt with a sequence. Keep the latest receipt sequence. Pass it as `minSequence` on each
  later `recall_context`, `read_context`, and `list_context` call in the same task, so that the read includes your
  writes.
- To update a durable memory, pass `expectedContentHash` with the `contentHash` from your last read of it.
- To create a new durable memory, pass `expectedContentHash: absent`.
- If the write fails with `memory-conflict`, another agent changed the memory. Read the memory again, merge your change
  into the current content, and write again with the new `contentHash`. Do not write again without the hash.
- If a write receipt is `pending` or `unknown`, call `memory_write_status` with the same `operationId`. Do not send the
  write again.

## End of a task

Write a handoff with `remember_context`: `kind: handoff`, `project`, and `topic` set to the handoff scope (the branch
name or the run ID). Always pass `project` for a handoff: the server cannot find the project from your workspace, so a
handoff without it has no project, and a later `recall_context` of the project does not find it. Include the task, the
decisions, the checks that you did, the blockers, and the next step. Do not pass `expectedContentHash` for a handoff:
the topic already makes it unique to your branch or run.

## Code graph

Use the Threadnote code graph only if a local graph-only Threadnote stdio server is configured. The remote server has
no code graph.
