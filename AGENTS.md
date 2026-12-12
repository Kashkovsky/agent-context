# Threadnote development instructions

Threadnote must dogfood itself. Every agent doing non-trivial work in this repository must use the current Threadnote
installation as part of the task instead of treating Threadnote only as code being edited. Repository files and the
nearest checked-in guidance remain authoritative.

## Monorepo contributor path

- Read `docs/monorepo.md` before placing new production code or tests. Product
  composition belongs in `apps/threadnote`, website work in `apps/website`, and
  reusable capabilities in the owning private package.
- Colocate package tests under that package's `test/` directory. Keep only
  cross-domain application tests under `apps/threadnote/test`.
- Never hand-edit generated `BUILD.bazel` files or `tools/bazel/targets.json`.
  Change source, manifests, or `tools/bazel/target-specs.mjs`, then run
  `bun run bazel:generate`.
- Generated root, app, and package `BUILD.bazel` files and `tools/bazel/targets.json`
  are ignored local outputs. Supported Bazel wrappers, selection commands, and
  repository checks prepare them and website metadata automatically, including
  in a fresh checkout. Use `bun run bazel:generate` to repair missing or stale
  outputs, and before invoking raw pinned Bazel directly. Handwritten resource,
  infrastructure, and tooling BUILD files remain tracked.
- Run `bun run check:repo` for repository contracts and use
  `bun run bazel -- test <label>` for the narrowest affected target. Use
  `bun run bazel:affected` to inspect the base/head selection before a pull
  request.

## Dogfood Threadnote on every task

- At the start, call `recall_context` with `project: threadnote` and the absolute `callerCwd`, then read the relevant
  `threadnote://` records it returns.
- Use Threadnote's own `inspect_code_graph` for focused current-source relationships and `analyze_code_graph` for
  repository-wide structure when those tools are relevant. Use exact text or path search for literals and verification.
- Graph-first applies to unfamiliar local source and relationship claims. State an explicit bounded skip for an
  already-known exact path or symbol, a remote review without a checkout, or purely visual/binary evidence Threadnote
  cannot interpret; use the graph if scope expands. Treat package-local absence as a hint, and named workset results as
  per-repository evidence from existing ready snapshots rather than proof or implicit cold indexing.
- Store reusable decisions and contracts as durable memory. Store current status, checks, blockers, and next steps as a
  handoff before pausing or ending meaningful work.
- Publish reviewed durable feature memory to the default team during closeout without a separate approval request.
  Never publish handoffs or preferences.
- Use stable project/topic identities and update an existing memory with `replaceUri`; do not create timestamped
  duplicates. Never store secrets, credentials, customer data, or raw production logs.
- Contributors need the workflow tools and skills that the default `coding` toolset omits. Install the agent
  integration with `--dev-skills`, which also selects the `core` toolset (for example
  `threadnote mcp-install claude --dev-skills --apply`). An existing install keeps its recorded toolset.
- Prefer the Threadnote MCP tools. If they are unavailable, use the `threadnote` CLI as the fallback and treat the
  unavailability as a dogfooding issue: file a privacy-safe GitHub issue rather than a Threadnote issue ledger.

## Use Effect-aware test tooling

When writing Effect code, inspect `@repos/effect/` when that reference checkout is available for examples of idiomatic
usage, tests, module structure, and API design. If it is absent, use the installed `effect` and `@effect/vitest` package
sources and `@effect/vitest/ai-docs`, together with existing tests in the owning package, as the Effect reference.

Threadnote application and runtime behavior is predominantly Effect code. Tests whose primary program under test is an
`Effect` must use the Effect Vitest integration from `@effect/vitest` rather than wrapping the program with
`Effect.runPromise`, `runEffect`, or another Promise bridge inside a plain async Vitest test.

- Import `it as effectIt` from `@effect/vitest` and use `effectIt.effect` for Effect examples; it already scopes
  the test. When an example explicitly needs a nested sub-scope, use `Effect.scoped` inside the returned Effect,
  and use `effectIt.effect.prop` for Effect properties.
- Provide the narrow test layer explicitly. Use `ApplicationLayer` only for integration behavior that genuinely needs
  the application service graph; prefer focused service layers for unit tests.
- Keep setup, synchronization, assertions, and cleanup inside the returned Effect. Use `Effect.acquireUseRelease`,
  `Effect.ensuring`, `Scope`, `Deferred`, and Effect interruption instead of Promise `try/finally` or manually running
  nested Effects.
- Effect tests use the test clock. Apply `TestClock.withLive` only when exercising real processes, SQLite leases,
  wall-clock deadlines, or other behavior that deliberately needs live time; otherwise advance `TestClock`
  deterministically.
- Plain `it`/`test` and explicit Promise execution remain appropriate when the contract being tested is itself a
  Promise/Node callback boundary, operating-system child process, external CLI protocol, or non-Effect code. Do not
  convert those tests merely for uniform syntax.
- When touching an existing plain async test that principally calls `runEffect(Effect...)`, convert that test to the
  Effect Vitest integration as part of the change unless a boundary exception above applies.

## Choose proportional test coverage

- Use the smallest test at the owning layer that proves the changed externally meaningful behavior or an actual bug.
  Extend existing tests and helpers before adding fixtures or suites. Cover the same behavior at unit, integration, and
  end-to-end layers only when each exercises a distinct boundary risk.
- Prefer cheap deterministic seams to real processes, models, databases, or full fixtures when they prove the contract.
  Do not add production observability or test hooks solely for speculative coverage. Keep critical cancellation,
  authorization, ownership, data integrity, state, and cleanup behavior tested at the boundaries that matter.
- Do not test prose, headings, or exact wording in Markdown or documentation, including skills. Structured executable skill or package contracts may
  validate schemas, links, and behavior without freezing wording. Do not use arbitrary coverage or test-count targets.
- Property tests are optional when a meaningful invariant and independent oracle add unique value. Choose examples,
  properties, or both according to the risk; do not require a paired example and property. Refactor or delete redundant
  tests when appropriate, and explain the rationale in the change.

## Keep validation tooling lightweight

Treat disposable benchmarks, dogfood experiments, and one-off validation harnesses according to their limited lifetime and impact. Reuse existing helpers and owner mechanisms, add one basic setup smoke, and run the first real validation case as soon as its inputs are ready. Fix concrete execution, accounting, safety, or reproducibility problems revealed by that case. Preserve basic isolation, time and output bounds, owned-process cleanup, and a truthful record of results, failures, and costs.

Stop building harness machinery when it can run the agreed validation and retain reviewable evidence. Do not apply a production-style multilaned review process, extensive synthetic unit matrices, repeated proposal/freeze/versioning cycles, or speculative hardening to disposable tooling. A failed case should lead to a bounded fix or a clear recorded failure; it should not automatically trigger another harness redesign. Unrelated documentation or tooling edits do not invalidate a frozen feature build or restart its validation. Shipped or reusable high-impact runtime and CI tooling still needs proportionate production checks, with coverage aimed at real operational risks and supported behavior.

## Let pull-request CI run the full suite

Do not run the complete test suite locally. Run the narrow tests and checks appropriate to the change, then open the
pull request and use CI as the authoritative run for the full selected suite. Investigate and fix any CI failure before
merge.

## Install logic changes globally

After changing runtime or product logic, do not stop after tests. This includes behavior under `apps/` or `packages/`, runtime-facing
scripts, installer/updater behavior, MCP behavior, storage, indexing, plugin lifecycle, and release payload logic.

1. Run the checks appropriate to the change.
2. Commit the intended change and make the worktree clean; the development installer deliberately refuses dirty or
   non-HEAD source.
3. Run `bun run dev:install-global` from this checkout. It builds, installs, activates, and doctor-verifies the exact
   HEAD as the global development Threadnote binary.
4. Exercise the affected flow through the globally installed `threadnote` command and record the smoke result in the
   task handoff.

The development installer records an opaque checkout identity and refuses to replace a global development runtime
owned by another worktree. When another agent holds it, resolve the owning worktree to that agent's active thread and
ask the agent explicitly whether you may take over the global installation. Do not bypass the guard until the owning
agent confirms release; if the thread cannot be found or reached, ask the user to coordinate. After that confirmation,
an intentional handoff can use `bun run dev:install-global -- --take-over-global-runtime`.

This development machine has a single Threadnote user. After installing exact HEAD, terminate any superseded
Threadnote processes with `bun run dev:install-global -- --terminate-superseded`; no separate process-owner approval is
needed. This does not relax the active-worktree ownership guard above.

Documentation-only and test-only changes do not require a global binary reinstall unless they alter a packaged runtime
contract or expose a suspected runtime problem.

## Contributor workflow skills

Checked-in project skills live in `.cursor/skills/`. Use them for exact-HEAD global install, patch-release preparation,
focused testing, and dogfood closeout instead of re-deriving this file or `docs/releasing.md`. Product skills shipped to
users stay in `config/agent-skills/`.

Use `.cursor/skills/release-signoff/SKILL.md` for prerelease manual E2E signoff. It owns low-cost worker orchestration
and reporting; `docs/prerelease-manual-e2e-dogfood-matrix.md` owns test scenarios and expected results.

## Never ignore dogfooding issues

Any unexpected behavior encountered while using Threadnote itself is product evidence, not disposable tooling noise.
Do not silently bypass it or omit it from closeout.

- Reproduce it with the smallest safe case, investigate the responsible code or state, and fix it when it is in scope.
  If it cannot be fixed in the current task, record the blocker and the safest bounded workaround in the task handoff
  and in a privacy-safe GitHub issue.
- GitHub issues are the source of truth for product and dogfood defects. Do not maintain a Threadnote
  `topic: dogfood-issues` ledger. The previous durable ledger is archived.
- Keep issue evidence privacy-safe and bounded: affected commit/version, symptom, minimal reproduction, expected versus
  actual behavior, diagnosis, workaround if any, and verification. Do not paste secrets, credentials, customer data, or
  raw production logs.
- If Threadnote returns an error, also prepare a privacy-safe `threadnote report-issue` preview after investigation.
  Create a public GitHub issue only with explicit user approval.
