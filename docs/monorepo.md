# Private workspace development

Threadnote is one product with one release version and one Bun lockfile. Internal packages are private source packages with explicit exports. Run `bun install --frozen-lockfile` at the repository root; Bun resolves `workspace:*` dependencies without publishing packages.

The root `trustedDependencies: []` blocks dependency lifecycle scripts, including the unused native Node Tree-sitter addon pulled in by grammar peers. Builds consume packaged WASM grammars and prebuilt platform packages. The root `prepare` script still installs Husky and patches the Effect lint tools. Add an explicit trusted package only when its install hook is required by the build.

## Start here

Place a change with the code that owns it, colocate its tests, regenerate the
Bazel declarations, and run the repository contracts plus the narrowest affected
test:

```bash
bun run bazel:generate
bun run check:repo
bun run bazel -- test //packages/<owner>:test
```

The supported Bazel wrapper and repository checks prepare ignored declarations,
the exact inventory, and website metadata automatically, including in a fresh
checkout. `bun run bazel:generate` explicitly repairs missing or stale outputs;
run it before invoking raw pinned Bazel directly. Generation validates every
target's declared data.

Source-mode `manage` also requires the Manager browser bundle in `dist/manager`.
Run `bun run build` from the repository root before starting Manager after a
fresh dependency install. Startup reports a missing bundle before opening a
listener; it does not build browser assets automatically. Installed standalone
Manager uses the assets shipped with its binary.

Use `apps/threadnote` for product entrypoints and cross-domain composition,
`apps/website` for the public site, an existing `packages/*` workspace for a
reusable domain or infrastructure capability, `tools` for repository automation,
`infra` for deployed operations sources, and `training` for offline model work.
Avoid creating a new package until it has a clear owner and dependency direction.

| Workspace                         | Ownership                                                                                  |
| --------------------------------- | ------------------------------------------------------------------------------------------ |
| `apps/threadnote`                 | CLI, MCP server, runtime composition, provider adapters, telemetry, and release entrypoint |
| `apps/website`                    | Website, public assets, content generators, prepared metadata, and website tests           |
| `packages/platform`               | Filesystem, processes, operating system access, locks, hashing, and sanitization           |
| `packages/store`                  | Resource identities, persistence, mutation generations, and invalidation contract          |
| `packages/workspace`              | Configuration, manifests, installation paths, and runtime version                          |
| `packages/memory`                 | Memory documents, lifecycle contracts, hygiene, relocation, and read projection            |
| `packages/recall`                 | Ranking, eligibility, lexical and vector indexes, and memory connections                   |
| `packages/inference`              | Model catalog, selection, local inference engines, and vector search                       |
| `packages/graph`                  | Graph parsing, indexing, querying, schema, workers, and maintenance                        |
| `packages/semantic`               | Semantic observations, query views, capability and guarded change contracts                |
| `packages/context`                | Context Brief compiler, evidence projection, citation validation, and procedure contracts  |
| `packages/manager`                | Manager UI, presentation, HTTP protocol, static files, and response contracts              |
| `packages/remote-memory`          | Remote memory storage, transactions, migrations, and service contracts                     |
| `packages/protocol`               | Shared response, authorization, and diagnostic contracts                                   |
| `packages/integrations`           | Agent catalog and agent identities                                                         |
| `packages/evidence`               | Benchmark and public performance evidence contracts                                        |
| `packages/testing`                | Reusable test helpers                                                                      |
| `packages/integration-core`       | Shared source configuration and store contracts                                            |
| `packages/integration-runtime`    | Provider-neutral registry, store layer, and policy                                         |
| `packages/integration-obsidian`   | Obsidian provider domain code and provider-owned tests                                     |
| `packages/integration-superhuman` | Superhuman provider domain code and provider-owned tests                                   |
| `packages/integration-pocket`     | Pocket provider domain code and provider-owned tests                                       |
| `packages/integration-github`     | GitHub provider domain code and provider-owned tests                                       |
| `packages/integration-linear`     | Linear provider domain code and provider-owned tests                                       |

The repository has no root `src/` or `test/` tree. Production code belongs to an app or package. Tests are colocated under the same owner: `packages/graph/test` tests graph code, `packages/manager/test` tests Manager code, and cross-domain application tests live under `apps/threadnote/test`.

`apps/threadnote` owns product integration composition: the source configuration
facade, provider selection and dispatch, application layers, CLI adapters, and
Manager route, browser, and static asset registration. `packages/integration-core`
owns shared source configuration, store, sync, and Manager request contracts.
`packages/integration-runtime` owns the provider-neutral registry, store layer,
policy registration, and durable sync coordination. Each provider package owns
its domain code, HTTP handlers, Manager forms and actions, logos, and tests.
Providers depend on the shared integration contracts, lower-level packages, and
generic Manager components; they do not depend on the application or on another
provider. `packages/manager` owns the generic shell and accepts typed integration
descriptors at mount time. It has no concrete provider dependency.
`packages/integrations` remains the separate agent catalog and identity domain.

Integration sync runs in one coordinator per canonical data home, started on
request and stopped when idle. `packages/integration-runtime` owns the SQLite
PersistedQueue, scheduling and HTTP admission; provider packages supply bounded
per-source work through neutral contracts. The application owns detached process
launch and registration. Recall requests background refresh and searches eligible
snapshots without waiting for provider network calls. Applied explicit sync waits
for a coordinator result with a finite deadline. Provider checkpoint, access-epoch
and publication-fence checks remain authoritative. See
[Integration sync](integration-sync.md) for scheduling and recovery behavior.
Keep cross-domain composition tests in
`apps/threadnote/test`; package-specific tests belong under the owning
`packages/<name>/test` directory. Vitest and Bazel discover package tests from
those locations, while production typechecking and coverage exclude test code.

### Adding or changing a workspace

1. Keep the package private and expose explicit source entrypoints from its
   `package.json`; wildcard exports are rejected.
2. Declare internal dependencies with `workspace:*` and update the allowed
   direction in `tools/workspace/boundaries.ts` only when the architecture calls
   for that edge.
3. Put package tests under its `test/` directory. Tests that exercise application
   composition belong under `apps/threadnote/test`.
4. Keep non-imported runtime inputs as repository-relative literals in the test
   or a shared test helper whenever possible. Target generation follows static
   imports and discovers referenced scripts, fixtures, assets, documentation,
   and executable entrypoints automatically. Add an explicit target-spec input
   only for a genuinely dynamic path that cannot be inferred.
5. Add the manifest to `MODULE.bazel`, run `bun install`, then run
   `bun run bazel:generate` and `bun run check:repo`.

Generated root, app, and package `BUILD.bazel` files and
`tools/bazel/targets.json` are ignored local build artifacts. Edit their authored
sources and regenerate; ordinary source or test changes produce no generated Git
diff. Handwritten BUILD files under assets, config, infrastructure, tooling, and
training remain tracked because those trees own resource and native rules.

## Dependency boundaries

Run `bun run check:workspaces` after changing imports or manifests. The check rejects public internal packages, undeclared dependencies, unexported imports, package cycles, and relative imports across workspace boundaries. Production source cannot consume development dependencies. Shared testing helpers are development dependencies only.

Import another package through a declared entrypoint, such as `@threadnote/memory/document`. Keep graph storage schemas in the graph package. Memory core does not depend on recall; recall consumes memory contracts. Context composes memory and graph. The application supplies runtime adapters and owns only cross-domain composition.

Effect 4 uses top-level module paths even for APIs marked `@stability unstable`, including the HTTP, SQL, AI, and test integrations Threadnote depends on. These packages are pinned and their upgrades are verified together; the linter's blanket `unstable-api-usage` warning is intentionally disabled rather than suppressing each required integration.

Run `bun run lint` for the complete repository lint gate. All configured rules, including the Effect collection/style rules and unsafe type assertion checks, apply to existing code and new code alike. The gate does not depend on Git diffs or a target-branch checkout.

## Repository resources

Some top-level directories remain stable because their paths are release or operator contracts:

- `assets/` contains the runtime grammar/model payload and canonical brand sources copied into releases.
- `config/` contains shipped agent guidance and migration configuration; `config/lint` is the repository lint plugin.
- `training/recall-reranker/` is a standalone Python training toolchain, separate from the shipped runtime.
- `infra/` owns the telemetry gateway and dashboard deployment sources.
- `apps/website/public/` is owned by the website app.

Each is a Bazel package or an explicit input to an app target. Moving release resources beneath an app would change installer and update metadata without improving dependency ownership, so their stable artifact paths remain intentional.

## Bazel CI

See [the Bazel development guide](../tools/bazel/README.md) for pinned toolchain commands and target generation. Bazel hosts the Bun/Vitest runner, Go telemetry targets, website build, runtime build, formatting, lint, workspace checks, and typechecks. The dependency repository consumes `bun.lock`; no pnpm lockfile, paid Aspect service, or remote cache is required.

`tools/bazel/target-specs.mjs` discovers every colocated test suite and declares its source and data closure. Generation emits ignored local BUILD files and the exact `targets.json` inventory. Reusable `bun_library` targets follow direct imports, condensing static cycles while preserving exact expanded file and npm inputs. Existing test/action labels and test groups remain unchanged; internal libraries do not become selectable CI targets or alter shard weights. Configurations, resources, exclusions, and handwritten package boundaries retain explicit inputs where required. The package export helper uses package-local globs for visibility.

Pull-request CI compares base and head target hashes with pinned open-source `bazel-diff`. A short planning job records the authoritative selection, then balances executable targets across at most eight parallel Bazel shards. Expensive selector regression checks run in a validation job alongside the shards instead of delaying fanout. The Threadnote application suite is generated into bounded feature groups from test filenames and their actual source and repository-input closures; adding a normal test requires no Bazel edit. Large feature families split into deterministic hash buckets, and `//apps/threadnote:test` remains the aggregate for focused contributor use. PostgreSQL tests stay in one service-enabled shard, which may also carry ordinary targets to keep the runner busy. Each shard runs one Bazel test target at a time, leaving target-internal Vitest workers free to use that runner without process-level oversubscription. Platform and quality jobs that require a particular GitHub runner are selected from the same Bazel inventory and start after planning, in parallel with those shards. Unknown inputs, absent baselines, or failed base/hash analysis select the complete valid head inventory. Invalid head preparation fails the planner. Selection and shard artifacts carry generation fingerprints; workers reject a different head, source, or inventory. The stable aggregate check requires the planner, selector validation, every selected shard, and every selected platform lane. The previous path classifier and shadow workflow are removed.

Website builds consume prepared metadata produced before the sandbox. Cached actions do not discover Git history or call release APIs. Article, release, performance, public, and prepared metadata are explicit website inputs. A website-only change selects website checks without selecting graph package tests; shared dependency changes select every dependent target.

Run focused tests locally. Pull-request CI owns the complete selected suite and platform matrix.

Each integration package has its own test target, and each application integration
composition test has a separate target. A provider-only change selects its owning
package suite without selecting unrelated provider package suites. Shared core or
runtime changes select their dependent suites. Application tests that compose the
full runtime still depend on every registered provider and must remain selected;
ordinary domain tests use narrow layers instead. Selector and shard-planner
regressions verify these dependency boundaries against the generated inventory.

Platform performance workflows keep measurement execution outside Bazel. The
`//:platform_benchmark_preflight` target declares and validates deterministic
harness, workflow, provenance, and sampler contracts in an independent workflow
job for scheduled and manual benchmark runs; pull requests run it once through
affected-target Bazel CI. GitHub Actions still chooses runner/OS/service/model
matrices and invokes every measured capture directly with Bun. Capture jobs do
not depend on the Bazel preflight, so its cache state, isolated HOME/TMPDIR,
staging layout, and process-launch overhead cannot enter cold or warm
measurements. Moving a capture behind `bazel test` requires a focused experiment
that proves measurement parity.

Preview selection with `bun run bazel:affected`. The command writes the exact
selection, generation fingerprints, changed paths, fallback reason, base/head graph evidence, and shard plan under
`.context/bazel-selection/`, which is ignored by Git and suitable for attaching to
a debugging handoff. Use `bun run bazel -- test <label>` for focused execution;
`bun run bazel:check` prepares and validates generated declaration semantics,
byte-stable regeneration, and target analysis without running every product test.
It compares generated output with the current authored model, without requiring
a generated Git diff.

## Required native vector reader

The recall package owns `native-vector-reader/`, a pinned Rust 1.89.0 crate with
private bundled SQLite. Ordinary `bun run build`, Bazel actions, and all eight
`compile:targets` contracts remain Bun-only. These commands produce JavaScript
compilation outputs; `bun run build:release` additionally assembles the required
reader and inference assets on the exact target OS, architecture and libc host.
End users require neither Cargo nor external SQLite. Requests never build or
download native code, and missing or incompatible native capability fails clearly.

All eight profiles retain distinct native identities: Darwin ARM64/x64, Windows
ARM64/x64, and Linux GNU/musl ARM64/x64. The six existing archive names remain;
Linux musl archives add `-musl`. The installer and updater select the host libc.
Linux CI builds run on native hardware in pinned glibc 2.17 or musl 1.2.3
containers. Source mode on glibc 2.17 refuses owned provider launch because
`posix_spawn_file_actions_addchdir_np` requires glibc 2.29. The GNU release includes
a verified launcher for legacy glibc. It requires kernel support for execution
from a sealed memory file. CI checks the built payload and the source-mode refusal.
Genuine upstream local-build inference closures include the complete
Release directory, metadata and completion marker. The inference overlay descriptor
binds source/header/lock inputs, build tools and every final payload file; the same
verified overlay can be staged into the private TS66 comparison distribution.

Release assembly requires clean HEAD and matching `release.json.sourceIdentity`.
The reader manifest binds source, lockfile, toolchain, target, N-API and binary
identity. Publishing finalizes native descriptors after macOS signing and before
notarization/archive. Release validation requires a native load and model smoke
test on each profile. R5 uses local performance measurements and native CI
contract tests. [R5 qualification](../apps/threadnote/test/evaluation/candidates/native-vector-reader-production/README.md#r5-qualification-for-600)

Descriptors record artifact identity; they do not self-attest qualification.

For explicit developer bootstrap, run `bun run native:bootstrap`, then set
`THREADNOTE_NATIVE_VECTOR_READER_MANIFEST` to the absolute manifest path under
`.context/native-vector-reader`. This source-only artifact binds actual native
inputs and base Git identity. Dirty diagnostics do not establish qualification.
The pinned Rust toolchain is required only for this explicit assembly operation.
