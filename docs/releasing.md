# Standalone release signing

Threadnote releases are built from a pushed version tag. Pull-request and ordinary CI builds stay unsigned; the
release workflow fails closed when a signing or notarization credential is missing.

Enable **immutable releases** in the GitHub repository settings before publishing. The workflow builds, signs,
notarizes, archives, and checksums every enabled target before `gh release create` uploads the complete set and makes the
release public. It then verifies GitHub reports the release as immutable. The CLI and bootstrap installers ignore
mutable releases, so a repository with immutability disabled cannot distribute an installable Threadnote 4 release.
GitHub's immutable-release attestation binds the tag, commit, and assets; the per-archive SHA-256 file protects the
local download path. Official installers and the built-in updater also require Apple notarization/signature validation.
Linux uses the immutable GitHub release as its publisher trust root; an offline project signing authority is not part
of the Threadnote 4 release model.

Cursor Marketplace publication is a separate reviewed workflow with its own permissive-license boundary and plugin
version. A standalone release bundles the plugin source for package validation and publishing; global doctor health
does not require it, and install, update, repair, and uninstall never place it into Cursor. Follow the
[Cursor plugin publishing guide](./cursor-plugin.md); a Threadnote version tag does not submit or re-index the plugin
automatically.

## Build matrix

CI bytecode-compiles the exact standalone entrypoint for all eight Bun base targets:

- macOS arm64 and x64
- Linux arm64 and x64 with glibc
- Linux arm64 and x64 with musl
- Windows arm64 and x64

Threadnote 4.6 publishes six archives: macOS, glibc Linux, and Windows for arm64 and x64. The two musl executables
remain compile gates only because musl lacks a distinct compatible bundled local-inference payload. Windows archives
are explicitly unsigned until Authenticode signing is approved; publication and installation require an immutable
GitHub release plus the archive's SHA-256 checksum, and the installer warns before activation. Every native release
runner installs the core GGUF model and produces a real embedding with its exact `dist/` payload before signing or
archiving. The same payload must contain the pinned Tree-sitter runtime, Java/Kotlin/Swift grammar WASM, source/ABI/
version/checksum manifest, and all four parser licenses. Source checks, archive smoke tests, and updater validation each
reject missing or altered code-graph assets.

Pull-request distribution CI retains `ubuntu-latest` and `windows-latest` and gates the exact `macos-15` Apple Silicon
and `macos-15-intel` runner labels used by the release workflow. Their real-model installed-release E2E—including the
supervised local-model worker and disk-capacity admission—is therefore a pre-tag gate rather than being exercised for
the first time after a tag is pushed.

## Native TypeScript 7.1 source asset

`tools/semantic/build-typescript-native.ts` constructs the private source-overlay `tsc` from pinned inputs. It never
downloads a toolchain, and a construction receipt is build evidence only: it does not make the asset qualified or
provider-eligible.

- Inputs: a clean checkout of the exact official TypeScript commit in `typescriptNativeBuildRecipe.upstream`, the
  pinned Go archive for the current host (checked by SHA-256 and size before extraction), a fresh private root outside
  the checkout, and the canonical repository root. The pinned module graph is fetched once unless a module cache is
  passed as the optional last argument.
- `bun tools/semantic/build-typescript-native.ts --prepare OFFICIAL_SOURCE GO_ARCHIVE PRIVATE_ROOT REPOSITORY_ROOT`
  writes `PRIVATE_ROOT/native-ts71-*/payload` (binary, notices, `probe-config.json`, `construction-receipt.json`) and
  the sibling `prepared` runtime asset, then verifies both.
- The nine construction commands have finite deadlines: Go archive extraction 60 s (300 s on Windows), each Git
  command 30 s, `go version` and `tsc --version` 10 s, module download 120 s, module verify 60 s, and the focused
  tests, race tests and build 240 s each. On a slower host, `THREADNOTE_TYPESCRIPT_NATIVE_DEADLINE_MULTIPLIER` (one
  digit from 1 to 4) scales exactly these; the frontend patch's fixed `git apply` deadlines and Go's test `-timeout`
  do not scale. The multiplier does not change the constructed bytes or receipt, and the workflow records it in
  `summary.json`. A timeout, an undrained process tree and lost process-tree ownership fail with distinct errors that
  name the command, elapsed time and an output tail.
- A cold Go test or build spawns hundreds of processes, so the Go commands raise the owned Windows Job's lifetime
  process cap from the platform default of 256 to 2048 (the platform maximum is 4096); POSIX has no such cap.
- `--verify-construction PAYLOAD` re-checks a payload on its own and prints the executable to run; take the probe
  executable from this output. `--verify-prepared PREPARED` re-checks a prepared asset, including POSIX modes, and
  succeeds only beside its sibling `payload`. A schema-v1 payload stores an absolute probe command and is refused once
  moved; schema-v2 commands are relative to `payload`.
- Cache `payload` and `prepared` together as one unit so the prepared asset stays verifiable.
- `.github/workflows/native-typescript-construction.yml` runs `--prepare` and both verifiers on eight GitHub-hosted
  targets on manual dispatch and for same-repository pull requests into `main` or a ci.yml release base that touch
  the builder, its overlays, `packages/platform`, `bun.lock`, `.gitattributes` or the workflow and its helper. It
  uploads `payload` and `prepared` as one mode-preserving tar, re-verified after extraction, with a summary. Its
  artifacts are retained for only 14 days and exist only for those construction pull requests and manual dispatches,
  so a contributor often has none to download (see "To get an asset locally" below). These artifacts are unreviewed
  construction evidence, not pins.
- The `linux-x64-musl` and `linux-arm64-musl` jobs use the pinned Alpine Bun image from the native release smoke.
  Both jobs run the same construction recipe and archive verification as the other hosts. Their receipts use separate
  musl host names. Each job records its compiler packages and verifies the musl ELF interpreter and library before
  upload. The release floor remains Alpine 3.17.10. These jobs supply construction evidence only.
- A reviewed host binary pin is a separate change. It may come only from a trusted run of a reviewed commit on this
  repository, never a fork pull request, and the summary's `threadnoteCommit` must match that commit.
- `THREADNOTE_TYPESCRIPT_NATIVE_ASSET_DIR` names a raw `payload` for `bun run build`, which stages
  `dist/runtime/typescript` only for a reviewed host binary pin.
- Linux GNU and macOS CI and publish builds use the native TypeScript asset action's `payload` output.
  The GNU container mounts this payload read-only. The native release smoke verifies the staged compiler.
- The Windows x64 and ARM64 CI release smoke stages the reviewed unsigned compiler and tests the experimental graph path.
  Public Windows builds omit the native asset until signed compiler admission is available. Musl builds omit the native asset.
  The self-contained smoke checks the default graph path on every host with bundled TypeScript 5.9.3.
- Set `THREADNOTE_EXPERIMENTAL_TYPESCRIPT_PARSER=native` on the Threadnote host to select the experimental graph parser.
  It requires the verified asset. A compiled executable uses only its staged `runtime/typescript` and
  ignores the variable below; it refuses with a distinct, value-free reason when the asset is missing, aliased,
  lacks a valid manifest, is not owner-private, or its binary is not this host's reviewed pin (in a notarized macOS
  release, the compiled-in signed digest; see "Signed native TypeScript identity"). There is no fallback.
- `THREADNOTE_TYPESCRIPT_NATIVE_PREPARED_ASSET_DIR` names a prepared asset (the `prepared` sibling of `payload`) for
  experimental source-mode TypeScript extraction and for the native tests. Repository tooling never reads it. Bazel generation,
  `check:workspaces`, `check:self-contained` and the syntax-only repository tests parse with the official npm
  `typescript` package after `bun install`.
- Native tests need that asset: the graph native runtime, session, extractor and navigation tests, the semantic native
  provider and runtime tests, the native parser-worker paths, and the graph, context and MCP suites that index
  TypeScript. They are gated by `packages/graph/test/helpers/native-typescript-session.ts`. Without the asset, or on a
  host with no reviewed pin, they skip and report the reason. On a host with a reviewed pin, a run is _required_ when
  `THREADNOTE_NATIVE_TYPESCRIPT_REQUIRED` or `CI` is set to anything except empty, `0` or `false`; a required run with
  no asset fails each gated test file at load instead of skipping.
- Under Bazel the test environment is fixed, so `CI` does not reach a test. Generation declares `inherited_env` only for
  vitest targets whose closure includes the gate helper, and those targets inherit exactly two host variables:
  `THREADNOTE_TYPESCRIPT_NATIVE_PREPARED_ASSET_DIR` and `THREADNOTE_NATIVE_TYPESCRIPT_REQUIRED` (`bun.bzl` and the runner
  refuse any other name). Lint, format, typecheck and workspace targets inherit nothing. A local
  `bun run bazel -- test` with neither variable set therefore skips the native tests visibly; set
  `THREADNOTE_NATIVE_TYPESCRIPT_REQUIRED=1` to make a missing asset fail as it does in CI.
- To get an asset locally when no construction artifact is available, construct it from the pinned inputs; the
  upstream repository, commit and tree and this host's Go archive URL, size and SHA-256 are in
  `typescriptNativeBuildRecipe` in `tools/semantic/build-typescript-native.ts`. The private root must be a fresh
  `0700` directory outside the checkout on a filesystem that records file ownership:

  ```bash
  git init ts-src && git -C ts-src fetch --depth=1 --no-tags <upstream repository> <upstream commit>
  git -C ts-src -c advice.detachedHead=false checkout --detach FETCH_HEAD
  curl --fail --location --connect-timeout 30 --max-time 600 --output go-archive <this host's Go archive URL>
  mkdir -m 700 ntc
  bun tools/semantic/build-typescript-native.ts --prepare ts-src go-archive ntc "$PWD" > prepare.json
  export THREADNOTE_TYPESCRIPT_NATIVE_PREPARED_ASSET_DIR="$(bun -e 'console.log((await Bun.file("prepare.json").json()).assetDirectory)')"
  ```

  With a `native-typescript-construction-<host>` artifact instead, extract it with `tar -xpf
native-typescript-construction.tar` (`-p` keeps the `0755` `tsc` mode that a umask would otherwise strip), run
  `--verify-prepared <dir>/prepared`, and export that directory.

- Asset location: the asset directory and every parent must be owned by you or root, and none may be other-writable
  unless it is sticky (like `/tmp`). A group-writable parent is accepted only when it is yours and its group is your
  own user-private group, which Threadnote can prove only when `/etc/nsswitch.conf` resolves `passwd` and `group` from
  `files`, `systemd` or `altfiles` alone. Fedora's default lists `sss` first, so a group-writable `~/.local` left by
  umask 002 is refused there as `group-writable-ancestor`; remove group write from that directory (`chmod g-w <dir>`)
  or keep the asset below a private directory.

- CI provisioning: `.github/actions/native-typescript-asset` restores `payload` and `prepared` from `actions/cache`
  under a key that digests every construction input: the recipe, the builder source, its ordered overlay patches, the
  host's pinned Go archive, the host and the asset pins. Linux GNU and macOS workflows use one asset job per host
  (`ci.yml`: `native-typescript-asset` for linux-x64 and
  `native-typescript-asset-linux-arm64`, `-darwin-arm64` and `-darwin-x64` for the other release hosts; the benchmark,
  production-ratchet and production-large workflows have their own). An asset job restores, constructs on a miss with
  the same steps as the construction workflow (`.github/actions/native-typescript-construct`, with the deadline
  multiplier) and saves. Bazel shards with the native test variables, recall quality, Linux GNU and macOS release smoke,
  and applicable benchmark and evidence jobs restore the asset with `restore-only`.
  They use the producer job's `cache_key` output as `cache-key`. A missing cache entry fails the job.
  They never re-derive the key from their own checkout: a pull request's merge commit can derive a different key than
  the head commit the producer built (each producer also exposes that `ref`, which recall quality checks out). Every
  consumer runs on its producer's exact runner image, and each pinned release leg depends only on its own host's asset
  job, so one failed asset never skips the other release legs. The production-ratchet asset job runs the ratchet's
  scope classifier first and builds nothing for a diff without ratchet-relevant paths. When the ratchet's static gate
  fails and the protected base pins different native TypeScript asset inputs than the head, no same-asset control
  exists: the job fails closed with that reason instead of measuring a degraded control. Hit or miss, `--verify-prepared` re-checks the bytes before the action exports
  `THREADNOTE_TYPESCRIPT_NATIVE_PREPARED_ASSET_DIR` and `THREADNOTE_NATIVE_TYPESCRIPT_REQUIRED=1`, because cached bytes
  are untrusted. The asset lives at the fixed `$RUNNER_TEMP/threadnote-native-typescript/<host>`, so the exported path,
  and the Bazel test action keys that inherit it, are identical on every runner of an image. The Windows release smoke
  restores or constructs the reviewed unsigned compiler on its runner. Windows benchmark lanes use the bundled parser.
  They report the omitted native TypeScript evaluation. Unpinned hosts export no asset.
  The musl release lane constructs and verifies its reviewed compiler inside an `env -i` Alpine userspace.
  It requires a native graph worker and a native semantic provider test to pass.
  This source proof does not change public musl packages or GA qualification.
  Native code graph evaluations check for the asset before they index any files.
  If the asset is missing on a reviewed host, the evaluation stops with `native TypeScript asset missing`.
- Platform support: `darwin-arm64`, `darwin-x64`, `linux-x64` and `linux-arm64` have reviewed binary pins.
  The `linux-x64-musl` and `linux-arm64-musl` pins identify the separate musl compilers.
  The `win32-x64` and `win32-arm64` pins cover unsigned compiler builds for CI. Windows runtime qualification is pending.
- To label a local stage, set `THREADNOTE_DEVELOPMENT_BUILD_VERSION` to a SHA-bound version such as
  `6.0.0-local.g<40-hex commit>`.

## Signing order

macOS builds sign each nested Mach-O native library first. CI then verifies the signed private TypeScript compiler,
compiles its signed identity into the Bun executable, and signs the Bun executable with hardened runtime and the
minimal JIT entitlements in `scripts/macos-entitlements.plist`. It smokes TypeScript indexing with the signed payload,
submits a ZIP containing the exact `dist/` payload to Apple notarization, waits for acceptance, and verifies the
executable signature again. Only then does it create the release archive and checksum. `spctl` app assessment is not
used because Threadnote is a standalone command-line executable rather than an application bundle.

### Signed native TypeScript identity

Signing changes the bytes of `runtime/typescript/tsc`, so a notarized release cannot accept it by the reviewed
construction pin. The reviewed pins stay the trust root, and the macOS publish legs bind the signed compiler to them:

1. "Sign nested native code" signs `tsc` with Developer ID, the hardened runtime, no entitlements and the explicit
   identifier `dev.threadnote.typescript-native`.
2. "Verify signed native TypeScript identity" (`tools/ci/signed-native-typescript.ts`, release tooling that the product
   never ships) proves, or fails closed with every violation:
   - The reference payload from the native TypeScript asset action has the reviewed host pin.
   - The signed code is the reviewed code. On arm64, whose reviewed binary is linker-signed, `macho-code-v1` (SHA-256
     of the bytes up to `dataoff` with `__LINKEDIT.vmsize`, `__LINKEDIT.filesize` and `LC_CODE_SIGNATURE.datasize`
     set to zero) equals the recorded canonical digest of the reviewed binary, recomputed from the reference on each
     run. On x64, whose reviewed binary is unsigned, `unsigned-origin-v1` (remove the added `LC_CODE_SIGNATURE`,
     restore `ncmds` and `sizeofcmds`, truncate at `dataoff`, restore the unaligned `__LINKEDIT` sizes) restores bytes
     with the exact reviewed pin.
   - The signature policy holds: one SHA-256 CodeDirectory and no alternate one, superblob slots limited to the
     CodeDirectory, requirements and CMS, no entitlement slot or special-slot hash, the hardened runtime flag, flags
     limited to adhoc, linker-signed and runtime, `execSegFlags` equal to MAIN_BINARY only, the expected identifier,
     a code limit equal to `dataoff`, bound special slots and every page hash equal to the file.
   - Every `__LINKEDIT` data reference ends at or before `dataoff`.
   - `codesign --verify --strict` accepts the Developer ID requirement built from the committed release Team ID:
     `anchor apple generic`, the identifier, the Developer ID intermediate and leaf markers, and
     `certificate leaf[subject.OU]`.

   It then records the exact signed SHA-256 and the cdhash in `$RUNNER_TEMP/signed-native-typescript/record.json`,
   prints them in the job log and uploads the record as the `signed-native-typescript-darwin-<arch>` workflow
   artifact.

3. "Compile the signed native TypeScript identity into the Bun executable" runs
   `bun scripts/build.ts --relink-signed-native-typescript <record>`. It recompiles only `dist/threadnote`. It first
   recomputes the SHA-256 and the cdhash from the `tsc` bytes now in `dist` and requires both to equal the record, and
   it requires the source identity, version and target to equal `dist/release.json`. The build define
   `THREADNOTE_SIGNED_NATIVE_TYPESCRIPT` carries the host and the recomputed SHA-256 and cdhash; every other compiled
   build defines it as `null`. The Bun executable is signed after this step, so the outer signature covers the
   compiled-in identity.
4. "Index TypeScript with the signed payload" (`apps/threadnote/test/e2e/native-typescript-release.e2e.ts`) requires
   the compiler's identifier, `flags=0x10300(hard,kill,runtime)`, a non-ad-hoc signature and the release `TeamIdentifier`, then
   builds a TypeScript code graph through `dist/threadnote` in
   an isolated home and queries a resolved call. With a refused compiler, TypeScript files index as degraded modules
   and the query finds no call, so the step fails.

The release Team ID is a committed constant, `RELEASE_APPLE_TEAM_ID` in `tools/ci/signed-native-typescript.ts`. It is
public: every signed binary carries it, and its value comes from the Developer ID signature of the v5.4.4 darwin-arm64
release executable. Changing it needs a reviewed change.
There are two check points. Before any signing, the import step requires the one imported Developer ID Application
identity (from `APPLE_CERTIFICATE_P12_BASE64`) to name that team (`check-signing-team`). In step 2 the code
requirement compares the constant with the leaf certificate's subject OU, so an identity name that disagrees with its
certificate also fails. A changed signing secret therefore cannot move releases to another team without a reviewed
change to the constant.

At runtime a compiled macOS release accepts exactly the compiled-in signed SHA-256; it ships no Mach-O parser. The
manifest beside `tsc` still names the reviewed construction digest. Source mode and builds without the define, such
as `dev:install-global`, accept exactly the reviewed pin. On Darwin both compiler spawn paths (the graph native API
session and the semantic LSP) start `tsc` with `POSIX_SPAWN_START_SUSPENDED` through the owned-process spawn. Before
any instruction runs, `csops` must report the expected cdhash, `CS_VALID` and `CS_KILL` (plus `CS_HARD` and
`CS_RUNTIME` for a release image), no `CS_GET_TASK_ALLOW` or `CS_DEBUGGED`, and empty XML and DER entitlement blobs.
The expected cdhash comes from the compiled-in value, or, for the linker-signed arm64 reviewed binary in source mode,
from a pin that is a pure function of the reviewed bytes. It is never read from the file at launch. The child is then
resumed with `SIGCONT`. Otherwise it is killed while suspended and reaped within a bound of two seconds, the session
fails with `image-mismatch` or `code-signature-unavailable`, and the next launch is not quarantined. With an equal
cdhash every executed page is hashed by the same CodeDirectory, and `CS_KILL` makes the kernel kill the child on a
page that differs, so a swap of the file after the pre-spawn recheck cannot run different code.

What CI proves without the real identity: the canonical digests across signing variants, every policy refusal, the
kernel binding and suspended-spawn lifecycle, the expected image on both spawn paths, and admission of a
hardened-runtime signed compiler through a compiled-in identity, all with ad-hoc signatures on copies. The Bazel shards
run on Linux, so the macOS release-smoke legs (`macos-15` and `macos-15-intel`) run these tests in "Darwin signed
native TypeScript identity components" with the restored prepared asset. Only the Team ID requirement, a real CMS
signature and notarization need a `workflow_dispatch` publish run.

Limits:

- The darwin-x64 reviewed binary is unsigned, so source mode and unsigned builds on x64 keep the exact byte check with
  no kernel binding. A signed x64 release has the binding. `csops` was measured to report the cdhash and status of a
  signed x64 `tsc` that runs under Rosetta on arm64; confirm it on the first x64 publish.
- If the parent process dies between the suspended spawn and `SIGCONT` or `SIGKILL`, the stopped child stays behind.
  This orphan is an accepted leak: it never ran user code and holds no Threadnote state. No sweeper exists.
- A writer that can replace the outer executable is out of scope, as for every pinned native asset.

Windows x64 and arm64 build, strict-doctor, real-embedding, archive, and clean-machine installer verification are
publication dependencies. Their release metadata declares the payload unsigned, and official installers reject a
Windows archive that omits or contradicts that policy. The dormant Azure Authenticode job remains hard-disabled for a
future signed release. Enabling it still requires an approved provider and a reviewed ownership policy for bundled
upstream `.dll` and `.node` files. Linux and Windows artifacts are protected by the immutable GitHub release and
checksums but are not OS code-signed.

## Updater protocol compatibility

The released 5.3.0-beta.7 updater requires development-workflow manifest schema 1. Beta.8 requires schema 2,
including native workflow requirements. Both request the same manifest without negotiating its version, so one immutable
package cannot satisfy both readers. Keep the unversioned schema-2 capability and manifest contracts compatible with
beta.8. New updaters delegate refresh preparation, execution and status reading to the verified candidate through the
explicit version-1 update protocol; the parent checks the stable intent and release identity without parsing the
candidate's internal manifest or persisted refresh schema.

Users on beta.7 need the official bootstrap installer once to cross this boundary:

```sh
curl -fsSL https://raw.githubusercontent.com/threadnote/threadnote/main/scripts/install.sh | sh -s -- --beta
threadnote update --beta
```

The bootstrap installer verifies the downloaded release and invokes its installer directly. The second command uses
the new updater to refresh enrolled workflows, preserving ownership and personal-edit checks. Stable 5.2.1 has no
development-workflow refresh handshake and can use `threadnote update --beta`; beta.8 can also use that command.
Beta.9's candidate reader rejects retained schema-1 refresh journals with `Unsupported development workflow manifest
contract.` Beta.10 reads those historical journals while keeping new candidate admission strict. Preserve the journal;
bootstrap to beta.10 or later before retrying the update. A fresh-journal upgrade test does not cover this retained-history
case.

If enrollment remains but the physical workflow store and all managed entry files are missing, use an explicit Install
preview after upgrading:

```sh
threadnote dev-skills install --agent codex --dry-run
threadnote dev-skills install --agent codex
threadnote dev-skills status --agent codex
threadnote update --beta
```

Install creates a new current generation and ownership receipt only when matching sole enrollment and complete absence
are verified. Present or unknown files, pending transactions and changed enrollment block it. Status and automatic
maintenance do not perform this reinstall. Do not delete journals or enrollment records to bypass a conflict; an empty
directory alone does not explain how ownership was lost.

For a custom data home, pass the same `--home` to every recovery command. Qualify those paths with actual released binaries in
isolated installation and data homes. Synthetic version labels in current-code tests do not establish compatibility
with a released updater.

## Publishing

For the 5.0 release branch, keep `package.json` at `5.0.0` while reviewed slices accumulate. Every pull request targeting
`release/5.0.0` must update the cumulative `.github/release-notes/v5.0.0.md`. Merge the exact release candidate through
protected `main` before tagging; do not publish directly from the accumulation branch.

Any canonical safe-integer base version can have a numbered beta: use `X.Y.Z-beta.N` (with `N >= 1`) in `package.json`,
`.github/release-notes/vX.Y.Z-beta.N.md`, and the `vX.Y.Z-beta.N` tag. The publisher creates a GitHub prerelease only
when that tag's commit is present on protected `main`, and rechecks both protected-main provenance and the immutable
remote tag immediately before creating the release. It rejects unnumbered or zero-padded betas, other prerelease channels,
and unsafe-integer version components. Stable tags follow the same protected-main source rule.

1. Add `.github/release-notes/vX.Y.Z.md` for the exact version being released. Begin with `## What's new`, then open
   with one sentence (at most 240 characters after the `Threadnote X.Y.Z` prefix) that states the release's main
   feature; the website uses that sentence to generate the release social card automatically. Describe user-visible
   value rather than implementation history, include concrete commands when useful, and do not add a validation/checks
   section.
   Merging the notes does not publish the website post. Public Pages builds include only stable tags backed by a
   published immutable GitHub Release, and the release publisher refreshes the website after verifying publication.
2. Merge the release source and ensure ordinary CI is green.
3. Dispatch `Platform benchmarks` on exact clean candidate **C** with
   `include_context_brief_citations_scale=true`, `include_code_memory_link_scale=true`, and
   `include_memory_connections_scale=true`. Before tagging, require its Context Brief citation artifact to report
   v2 `evidenceClass=release-scale`, `gate.passed=true`, the exact candidate commit, `dirty=false`, 100,000 indexed
   memory candidates, exactly 100 samples, exactly 5 warmups, and the `local-100k`, `workset-50`, and `workset-128`
   profiles. A development-smoke artifact is deliberately release-failing regardless of its measurements. This gate is
   mandatory for a release that changes Context Brief, recall, citation, or graph-validation behavior;
   production-large evidence is not a substitute.
   Require the deterministic fixture hash to match repeated construction of the same reviewed inputs. The artifact
   separately retains the actual 50- and 128-member workset generation digests because their checkout/worktree-bound
   routing identities are intentionally materialization-specific and must not make the semantic fixture hash unstable.
   The untimed memory series runs before any production timing invocation so first-use caches cannot disappear into its
   initial baseline. It resets instrumentation and performs full GC before each acknowledged begin barrier, then runs
   and retains the production workload before its end barrier. After the last workload, another full GC precedes the
   required stop-barrier sample. The observer exits before the latency series begins, so timing has no observer or
   boundary-RSS instrumentation. The exact bundled target recomputes its own wrapper-supplied
   SHA-256 and launches that same bundle as the observer; the observer and its descendants are excluded from the
   recursive process tree. The v2 observer schedules against absolute monotonic deadlines and skips missed deadlines
   instead of adding a fixed delay after a slow sample. Each memory observation must have at least three successful
   samples, no failed samples, a root-only baseline, and valid root/tree baseline, peak, and growth arithmetic. Across
   the ordered memory series, observations whose maximum successful-sample gap exceeds 100 ms may comprise at most
   20%, with at most eight such observations consecutively and an absolute 800 ms hard maximum; retain the raw maximum,
   breach count, rate, and maximum consecutive run in the artifact. These bounds are above the measured spread of 16
   artifacts on this runner class, which had a maximum breach rate of 15%, a maximum of 5 consecutive breaches, and a
   maximum gap of 566 ms. The
   single-repository profile must sample a workload descendant at least once; each sustained multi-repository Workset
   profile must do so in at least 80% of its observations. This avoids pretending that the roughly 45 ms macOS `ps`
   cadence can reliably catch every short-lived local Git child while preserving a strong fan-out coverage gate.
   Apply the fixed 64 MiB ceiling independently to the maximum sampled transient process-tree growth and retained root
   growth across memory-pass baselines plus the post-final-GC sample. That final sample must contain only the benchmark
   root. Boundary-sampled current-process RSS comes from the memory workload and remains
   diagnostic only. The retained `memoryWorkload` must independently pass the same selection, citation, fan-out, lease,
   and no-cold-work correctness checks. This is probabilistic sampled process-tree high-water evidence: it recursively
   accounts for processes present at each sample, but it is not exhaustive accounting of every short-lived child or an
   unsampled peak.
   The absolute latency gate runs on the reviewed `macos-15`/ARM64/Apple-M1 class. Its artifact must bind the explicit
   candidate argument to the observed clean checkout; require observed Git status, GitHub Actions,
   `RUNNER_ENVIRONMENT=github-hosted`, `RUNNER_OS=macOS`, runner class `github-hosted-macos-15-ARM64`, arm64, an
   Apple-M1-class CPU and the exact Bun version pinned in the candidate's committed `packageManager` field
   (`bun/1.4.2` for 4.7.0). The built `sourceVersion` must equal `threadnote-` plus the package version
   read independently from `git show C:package.json`. The benchmark verifies that binding before fixture setup;
   retained-artifact review must pass the same independently derived `{commit: C, runtime, sourceVersion}` binding to
   `parseContextBriefCitationScaleArtifactV2`. Never derive the expected version from the artifact itself. Omitting
   that binding retains the historical `threadnote-4.6.0`/`bun/1.3.14` validation contract and rejects later versions.
   Do not substitute a pass from the heterogeneous Ubuntu x64
   pool or normalize two failed absolute observations through a parent-relative comparison.
   The validation p95 budgets are 500 ms for `local-100k`, 1,250 ms for `workset-50`, and 1,800 ms for `workset-128`.
   These budgets are above the measured spread of 15 artifacts on this runner class, 6 of them same-commit A/A runs.
   Their maximum validation p95 values were 454, 1,130, and 1,608 ms, and two runs of one commit on this runner class
   differed by up to 1.8x with identical work counters. Thus, a budget breach shows a regression of approximately 2x
   or more.
   Also require `bun run eval:code-memory-link-bench` to pass on that SHA for changes to code-anchored retrieval. Treat
   its 256-noise-memory latency result as the deterministic CI smoke only; do not relabel it as the 100,000-memory
   inverse-selector scale gate.
   The inverse-selector job must run after C on the same pinned `macos-15`/arm64/Bun class used by tag verification. It
   produces a passed `release-scale` artifact with exact runner class `github-hosted-macos-15-ARM64`,
   `candidateCommit=observedCommit=C`, `dirty=false`, the frozen 100,000-memory budget, and a built-target digest. Download the job artifact at its staged content-addressed path
   `apps/threadnote/test/evaluation/retained/code-memory-link-scale/<artifact-sha256>.json`; review it, but do not add it in C or A.
   Confirm the frozen dense-selector scenario indexes exactly 99,996 backlinks, returns the exact first eight
   canonical URIs, and records exactly two bounded selector truncations per lookup within both pooled and per-scenario
   latency budgets. Those truncations are required abstention evidence for the shadowed file-selector prefix, not a
   claim that the unexamined prefix contains no other eligible link. Require zero truncations for the true no-answer
   scenario.
   For Memory Connections, run `bun run eval:memory-connections-retrieval` on C and require the approved
   `memory-connections-retrieval-bench-v1` fixture hash
   `f14272e99ae45c04169df0f761fba6bacb77d73eb9b2b67489a7a443900b1fad` with `gate.passed=true`. The frozen suite must
   cover all five reviewed abilities and all ten one-hop, multi-seed, cycle, unresolved/conflicted, historical,
   supersession, authorization, and no-connection scenarios. Require precision, recall, premise-currentness accuracy,
   and no-answer accuracy of exactly 1; zero authorization leaks, false-authority claims, and duplicate results; and no
   response above 1,500 estimated tokens.
   Require the Memory Connections scale artifact to report suite `memory-connections-one-hop-scale-v1`, version 1,
   `evidenceClass=release-scale`, and `gate.passed=true` on exact clean C. Its identity must bind
   `candidateCommit=observedCommit=C`, runner class `github-hosted-macos-15-ARM64`, and a 64-hex built-artifact digest;
   a development-smoke artifact cannot pass. Require the approved fixture hash
   `136c49200cb5661faa60db25a682faa8793dcbb3cfe9da7387d396f32d0a5ee7`, exactly 100,000 materialized and indexed
   memories, exactly 99,994 authorized dense-hub memories, and the ordered `incoming-hub`, `sparse-incoming`, and
   `no-answer` scenarios with at least 5 warmups and 25 measured samples each. The query limit is 8: the dense hub must
   return the exact first eight frozen neighbors with truncation, sparse incoming must return its exact two neighbors
   without truncation, and no-answer must return none without truncation. Across cold, warmup, and measured evidence,
   require exact precision, recall, no-answer, truncation, bounded-result, projected-connection-coverage,
   projected-output-completeness, and projected-receipt-accounting accuracy; zero duplicate or unexpected results and
   receipt identities; and exact connection identity, direction, roles, ordinal, resolution/currentness, and premise
   identity/currentness. No response may exceed 1,500 estimated tokens, 257 raw link rows, or 322 canonical rereads.
   Measured lookup p95 must be at most 250 ms and every measured lookup at most 1,000 ms. The materialized corpus must
   be at most 256 MiB, recall storage at most 2 GiB, added peak RSS at most 3 GiB, materialization at most 5 minutes,
   and index construction at most 10 minutes. Download and review the retained 90-day workflow artifact before tagging.
   Run the three-arm Code Memory Link agent experiment independently after publication. It is research and regression
   evidence, not a release gate: an incomplete, insufficient, or failed experiment must never block a patch, tag,
   platform build, or immutable release. Retain an experiment artifact whose gate status is `passed`, whose clean
   candidate/build identity matches the evaluated release SHA, and whose preregistered
   manifest and post-run evidence hashes are both present in the source-reviewed allowlists. It must cover at least two
   reviewed client roster entries, 12 hidden-constraint tasks, 16 negative controls, task-only memory versus no-memory,
   and anchored v3 versus task-only v2. Two model configurations routed through one client implementation satisfy the
   roster gate but do not support a scientific claim of replication across independent client implementations. An
   empty allowlist or an `insufficient`/`failed` result invalidates the experiment claim and should inform a later
   patch; it does not change the publication status of the evaluated release.
   Because the post-run evidence hash can only be approved after execution, keep the tested candidate/build identity
   immutable: the later approval or release commit may contain only reviewed evaluation-governance metadata (for
   example, allowlist entries and retained evidence references), with no runtime or product-logic delta from the tested
   build. If runtime or product logic changes, rerun the experiment against the new candidate.
   Coordinate three signed, single-parent commits on the experiment branch: tested candidate **C**, manifest approval
   **A**, then final governance **G**. C is the exact published commit under evaluation; do not freeze main or move the
   immutable release tag while the experiment runs. A must be
   the immediate child of C and may add only the manifest hash to
   `apps/threadnote/src/evaluation/code-memory-link-approvals.json`. G must be the immediate child of A and may only update that JSON,
   add the exact hash-named bundle under `apps/threadnote/test/evaluation/retained/code-memory-link/`, add the exact content-addressed
   scale artifact under `apps/threadnote/test/evaluation/retained/code-memory-link-scale/`, and add the version-bound final descriptor
   under `.github/release-evidence/code-memory-link/vX.Y.Z.json`. Put documentation and all executable
   experiment-control changes in C, not A or G. External receipts must name A. The executable verifier checks this exact
   C→A→G ancestry, parses the allowlist deltas, proves the outcome hashes did not preexist G, requires the bundle and
   descriptor and scale artifact to be newly added at G, and rejects dirty, merged, delayed, change-then-revert, executable
   approval-loader changes, extra hashes, or any other post-candidate history.
   Follow the complete executable experiment procedure in
   [`apps/threadnote/test/evaluation/README.md`](../apps/threadnote/test/evaluation/README.md#codememorylinkbench-v1); do not infer the preregistration
   or ledger protocol from the scorer alone. From an exact clean C checkout with the exact C development runtime
   installed, prepare the sealed experiment and independently review the emitted manifest and its printed hash before
   creating A:

   ```sh
   bun run eval:code-memory-link-agent-prepare -- \
     --assignment-seed <64-lowercase-hex> \
     --auth-source <absolute-codex-auth-source> \
     --bun-executable <absolute-reviewed-bun> \
     --candidate-commit <candidate-sha> \
     --candidate-executable <absolute-canonical-candidate-executable> \
     --candidate-executable-sha256 <candidate-executable-sha256> \
     --codex-executable <absolute-reviewed-codex-0.149.0-alpha.4.1> \
     --git-executable <absolute-reviewed-git> \
     --harness-governance-commit <candidate-sha> \
     --model-provider openai \
     --output <absolute-new-prepared-root> \
     --reasoning-effort medium \
     --safe-executable-path <absolute-directory-list> \
     --schedule-seed <64-lowercase-hex> \
     --temporary-root <absolute-private-temporary-directory> \
     --turn-timeout-ms 1800000
   ```

   After A is the immediate child of C, run the frozen release schedule and score its exact ledgers from the clean A
   checkout. Any failed, interrupted, or retried governed attempt invalidates the evidence and requires a fresh
   preregistration rather than an automatic matrix retry:

   ```sh
   bun run eval:code-memory-link-agent-matrix -- \
     --mode release \
     --root <absolute-prepared-root> \
     --approval-commit <approval-sha> \
     --candidate-commit <candidate-sha> \
     --candidate-executable <absolute-canonical-candidate-executable> \
     --candidate-executable-sha256 <candidate-executable-sha256> \
     --trials <absolute-trials.jsonl> \
     --attempts <absolute-trials.jsonl.attempts.jsonl> \
     --evidence <absolute-trials.jsonl.evidence.jsonl>

   bun run eval:code-memory-link-agent-ab -- \
     --assignment <prepared-root>/assignment.json \
     --attempts <trials.jsonl.attempts.jsonl> \
     --candidate-commit <candidate-sha> \
     --evidence <trials.jsonl.evidence.jsonl> \
     --manifest <prepared-root>/manifest.json \
     --trials <trials.jsonl>
   ```

   This pre-G scorer inspection is expected to exit nonzero because A cannot yet approve the newly computed outcome
   hash. Accept only `gate.status=insufficient`, `gate.qualityFailures=[]`, and the sole insufficiency
   `external evidence hash is not in the code-reviewed release allowlist`; record `evidence.externalEvidenceHash` for
   independent review and G. Any other insufficiency, any quality failure, or a missing hash invalidates that experiment
   run without blocking release publication.

   The standalone experiment verifier requires linear C→A→G ancestry and does not publish or move a release tag.
   Signed-commit enforcement, required review, and protection against updating or deleting `v*` tags remain repository
   ruleset prerequisites for product releases; the local verifier does not claim to authenticate Git signatures or make
   a movable tag immutable by itself.
   Capture each external trial with `bun run eval:code-memory-link-agent-trial`; its harness launches the reviewed client
   with the canonical managed executable in the environment. It requires an explicit roster id, verifies the invoked
   command, argument vector, implementation artifacts, and configuration against that client's reviewed descriptor,
   and appends the outcome to the frozen-schedule receipt chain. The retained privacy-safe outcome projection is bound
   to unique invocation/output digests plus matching pre/post source-commit and executable-SHA observations. These local
   runs also require an explicit canonical `<trials>.attempts.jsonl` sidecar. The runner holds one heartbeat-backed
   cross-process lock across read, external execution, postchecks, and append; it writes a hash-chained start before
   execution and a categorical failure after any observed failure. A retry requires the exact prior attempt id and
   recorded reason. Failed, interrupted, or retried attempts block the release and require a new preregistered manifest,
   and the reviewed external-evidence hash binds the complete attempt journal as well as successful receipts.
   The local self-seals and retained bundle establish local cryptographic consistency and reviewability, not
   authentication against a hostile local author who can rewrite evidence, Git history, and approvals together.
   Independent review of the exact allowlisted artifacts and protected clean governance history is the trust root.
   Finally, retain exact-installed-candidate dogfood evidence from the reviewed manifest-approval checkout for
   task-only memory recall, file and symbol backlinks, multi-anchor retrieval, no-backlink and stale-graph abstention,
   and bounded output. The same artifact must attest the deferred-anchor lifecycle: a strict cited write rejects
   atomically without starting indexing; the default private write returns task-recallable durable memory within
   10 seconds while preserving the stale graph; its private intent is not exposed as a backlink before graph preparation;
   an explicit graph refresh automatically adds exactly one citation without a separate finalizer command; and the
   resulting exact backlink appears in the first post-refresh code-linked Context Brief without changing the memory body,
   identity, lifecycle, or creation/update timestamps. The private intent count must move from one to zero. Its canonical
   evidence hash must be present in the separate source-reviewed practical-dogfood allowlist. Generate it only with the
   isolated-home, exact-installed runner from that same canonical clean checkout:

   ```sh
   bun run eval:code-memory-link-dogfood -- \
     --approval-commit <approval-sha> \
     --candidate-commit <candidate-sha> \
     --repository <executing-checkout> \
     --output <json>
   ```

   The runner rejects a `--repository` that differs from the checkout supplying its own bytes. It writes a valid,
   tamper-evident artifact before reporting a quality-gate failure so negative observations remain reviewable rather
   than disappearing with a nonzero exit. Retain the independently reviewed inputs with:

   ```sh
   bun run eval:code-memory-link-retain -- \
     --attempts <trials.jsonl.attempts.jsonl> \
     --candidate-commit <candidate-sha> \
     --dogfood <json> \
     --evidence <trials.jsonl.evidence.jsonl> \
     --prepared-root <prepared-root> \
     --trials <jsonl>
   ```

   This command rejects auth material and absolute paths and writes the
   complete assignment, manifest, sealed suite/layout plus every referenced fixture/judge/task/rubric, scrubbed client
   descriptors/config projections, ledgers, dogfood, scored result, and blob map to a hash-named checked-in directory.
   Add that bundle hash with the reviewed outcome and dogfood hashes in G. In the same commit, add the canonical final
   descriptor at `.github/release-evidence/code-memory-link/vX.Y.Z.json` (substitute exact lowercase hashes and the
   build target recorded by the tested C runtime):

   ```json
   {
     "candidate": {
       "commit": "<40-character-candidate-C-sha>",
       "dependencyInstallation": "bun install --frozen-lockfile",
       "payloadBytes": 123456,
       "payloadFileCount": 123,
       "payloadManifestSha256": "<64-character-tested-C-payload-manifest-sha256>",
       "releaseMetadataSha256": "<64-character-tested-C-release-metadata-sha256>",
       "runtime": "<tested-C-runtime>",
       "sourceLockfileSha256": "<64-character-C-lockfile-sha256>",
       "sourcePackageManifestSha256": "<64-character-C-package-manifest-sha256>",
       "target": "bun-darwin-arm64",
       "testedCandidateExecutableSha256": "<64-character-tested-C-executable-sha256>",
       "version": "X.Y.Z-local.g<40-character-candidate-C-sha>"
     },
     "releaseTag": "vX.Y.Z",
     "retainedBundle": {
       "path": "apps/threadnote/test/evaluation/retained/code-memory-link/<bundle-sha256>/bundle.json",
       "sha256": "<bundle-sha256>"
     },
     "scaleArtifact": {
       "path": "apps/threadnote/test/evaluation/retained/code-memory-link-scale/<scale-artifact-sha256>.json",
       "sha256": "<scale-artifact-sha256>"
     },
     "type": "code-memory-link-release-governance",
     "version": 1
   }
   ```

   Copy the path-free candidate fields from the verified JSON result of the exact C development install; do not infer
   or omit copied assets/native-runtime payload hashes. The filename, `releaseTag`, tracked `package.json` version,
   development version, bundle directory hash/SHA, and scale filename/SHA must agree. The descriptor must use the exact canonical
   field order/format shown and end with a newline. From exact G, run:

   ```sh
   bun run eval:code-memory-link-release -- \
     --release-descriptor .github/release-evidence/code-memory-link/vX.Y.Z.json \
     --release-tag vX.Y.Z
   ```

   Require `gate.status=passed` before making an experiment claim; this reads exact non-executable Git blobs from G,
   rejects arbitrary ephemeral evidence
   paths, rederives the tracked scale artifact against the frozen budget, requires a passed release-scale gate with
   exact clean C identity, and independently rebuilds the scale target to match its recorded digest. It also revalidates the complete managed C payload against its source commit, executable, copied payload
   manifest, release metadata, dependency manifests, runtime, target, version, counts, and hashes. Run the verifier in
   an isolated environment on the reviewed `macos-15`/arm64 class with pinned Bun and an explicit
   `bun-darwin-arm64` target. It resolves C only from the tracked descriptor, builds and installs exact C in a detached
   clean worktree, then runs the full verifier from exact G. Treat a cross-machine executable-hash mismatch as an
   experiment blocker to investigate; do not weaken the binding. This verifier is deliberately absent from the
   release-publishing workflow.

4. Run the Stage 3 code-graph dogfood gate across three linked worktrees and two MCP hosts. Retain evidence that a
   blocked writer still permits stale query/node/neighbors/explain discovery, while path and impact remain strict;
   verify shared opaque `cgdq_` tokens, latest-demand convergence, process-kill recovery, and a privacy scan. This gate
   records observations and bounded retry guidance, not unverified latency claims. The release is not ready until the
   continuity contract, crash recovery, and strict-current boundaries are all exercised.
   Use [`bun run gate:code-graph:stage3`](code-graph-readiness.md#stage-3-release-gate) from the exact clean candidate
   checkout with its verified managed development runtime. `--mode plan` is a non-executing preview; only
   `--mode execute` creates the disposable fixtures, launches the candidate MCP hosts, and writes passing evidence.
   Keep the new output file outside source control. The harness accepts no caller-supplied observations.
5. Review required PR checks and any available production-large or heavy-tail evidence when assessing
   graph correctness and performance. Local heavy-tail attestation is optional and is not a publication gate for
   stable or beta releases. Missing local samples, insufficient workstation capacity, or an optional ratchet failure
   must not block tagging or publication; investigate reported regressions as product defects without representing
   failed or missing evidence as a performance pass. The tag starts one separate exact-tag production-large capacity classification
   and, on an admitted runner, one `code-graph-production-large-n1` observation automatically. When the hosted runner
   lacks the governed 120 GiB floor but has at least 20 GiB, it must instead complete the separately governed
   3,000-file / 110,000-symbol production-shaped observation. Its retained artifact identifies the measured profile;
   a passing fallback does not claim full 73,000-file attainment. Use a separately governed capable environment when
   full-shape evidence is needed. Do not dispatch a duplicate hosted run for a tag; the event SHA must match the
   exact tagged checkout for governed release evidence.
   Hosted GitHub Actions heavy-tail artifacts are explicitly `correctness-only`; they must never be treated as
   performance evidence. The [optional local heavy-tail procedure](#optional-local-heavy-tail-performance-evidence)
   remains available for performance investigations, independently of release readiness.

6. Confirm immutable releases are enabled, the Apple signing secrets below are configured, an active `v*` tag ruleset
   forbids tag updates and deletion, and the protected-main ruleset requires signed linear reviewed merges. These controls
   apply equally to stable and beta publication. The release workflow compares the pushed tag, exact checkout,
   protected-main ancestry, and remote tag peel immediately before release creation; tag protection closes the remaining
   check-to-publication movement window.
7. Verify that HEAD is the exact reviewed release commit, create the version tag matching both `package.json` and the
   release-notes filename (for example `v4.0.1`) on that commit, and push it immediately. Do not merge or push another
   main-branch commit between the final check and the tag. The publish workflow binds its checkout,
   every platform build, and the reusable publisher to that tag-event Git object and rechecks the remote tag peel plus
   protected-main provenance before creating the immutable release.
8. Wait for `Publish standalone release`. Do not create a GitHub Release manually. Every channel publishes after all
   six enabled archives are verified while its bounded production-large observation continues independently.

The main-branch website build hides prepared release notes until a published immutable GitHub Release exists for the
matching stable tag. After publication, the release workflow dispatches a website build that verifies the release and
publishes its What's New page. Merge only a ready-to-tag release commit and push the matching tag promptly. If tagging
cannot finish promptly, stop the release window rather than leaving the prepared version unreleased on main.

Optional experiment evidence must distinguish a clean candidate run from exact-tag evidence. Candidate evidence can
close implementation gates before merge, but only a tag-triggered artifact may claim exact release provenance. None of
these experiments are publication dependencies. Keep public surrogate results, private path-free aggregate evidence,
and checked-in same-machine comparisons separate; do not combine them into a synthetic percentile.

Every canonical Threadnote release tag for major version 4 or later (stable, beta, or RC) starts a separate production-large evidence workflow on `ubuntu-24.04`; publication
never waits for it. Before fixture construction, the workflow pins benchmark temporary storage to the runner-temp
filesystem and records whether that filesystem satisfies the unchanged 120 GiB governed admission floor. A runner
that does not satisfy the floor does not start the benchmark: the exact-tag capacity classification is retained, and
the independent evidence workflow fails so a missing observation cannot look successful. This failure does not affect
release publication. This fallback does not name or assume a self-hosted runner. Configure a capable runner explicitly
before changing `runs-on`; do not add a speculative label.
On an admitted runner, the evidence job has a hard 30-minute ceiling: its measured phase gets 20
minutes, leaving bounded time to upload the latest privacy-safe checkpoint and summary. Incomplete admitted release observations are reported but never delay publication;
scheduled or explicitly requested strict runs still fail when the profile does not complete inside the same bound.
Capacity classifications, aggregate phase/materialization evidence, failure checkpoints, exact source commit, and
upload digest are retained for 90 days. Treat a successful completed result as `n=1` same-runner evidence, not as a portable p95. The heavy-tail job remains
separate parser/cache coverage and must not be used as a substitute for production-scale materialization evidence.

Completed release evidence remains provenance-strict: the artifact must name a canonical Threadnote release tag for major version 4 or later and its exact matching commit,
the local checkout must resolve that tag through `ref^{commit}` to the same SHA, and the measured checkout must be
clean. The benchmark workflow explicitly checks out the event ref and verifies that resolution before measurement. A
production-shaped run without that provenance remains useful development evidence, but it cannot be presented as
exact-release evidence.

The tag workflow fails before building or signing when its versioned release-notes file is absent, empty, or does not
start with the required heading. It prepends this checked-in copy to GitHub's automatically generated changelog, so
every release preserves a curated summary even when the release branch has no merged pull requests.

## Optional local heavy-tail performance evidence

Local heavy-tail attestation is optional and is not a publication gate for stable or beta releases. Do not dispatch
it solely to satisfy release readiness. CI, the functional dogfood gates above, signing, and immutable publication
remain required; this optional parser/cache benchmark neither replaces nor adds to them.

When collecting governed performance evidence, use exactly three fresh runs from the same clean frozen candidate
**C** with the checked numeric thresholds unchanged. Bind the capture to an explicit non-fallback runner class and
stable local runner identity; `local-unclassified` and `local` are ineligible for governed performance claims. Choose
the observation window independently. The generator admits evidence at the exact not-before, maximum-age,
maximum-span, and future-skew boundaries and retains all five policy values. Generate it only after the three runs
complete and retain the inputs for replay:

```sh
export THREADNOTE_BENCHMARK_RUNNER_CLASS=apple-m1-max-64g-internal
export THREADNOTE_BENCHMARK_RUNNER_ID=local-apple-m1-max
EVIDENCE_NOT_BEFORE=$(date -u +%Y-%m-%dT%H:%M:%SZ)
for run in 1 2 3; do
  bun run bench:code-graph:heavy-tail -- --governed \
    --candidate-commit <candidate-sha> \
    --evidence-class governed-performance \
    --ratchet apps/threadnote/test/evaluation/baselines/code-graph-v1/heavy-tail-scheduler-ratchet.json \
    --output artifacts/heavy-tail-<candidate-sha>-$run.json
done
EVIDENCE_OBSERVED_AT=$(date -u +%Y-%m-%dT%H:%M:%SZ)
bun run bench:code-graph:heavy-tail:ratchet -- \
  --candidate-commit <candidate-sha> \
  --runner-class "$THREADNOTE_BENCHMARK_RUNNER_CLASS" \
  --runner-identity "$THREADNOTE_BENCHMARK_RUNNER_ID" \
  --ratchet apps/threadnote/test/evaluation/baselines/code-graph-v1/heavy-tail-scheduler-ratchet.json \
  --release-not-before "$EVIDENCE_NOT_BEFORE" \
  --release-observed-at "$EVIDENCE_OBSERVED_AT" \
  --maximum-evidence-age-ms 86400000 \
  --maximum-run-span-ms 21600000 \
  --future-skew-ms 300000 \
  --output artifacts/heavy-tail-ratchet-<candidate-sha>.json \
  artifacts/heavy-tail-<candidate-sha>-1.json \
  artifacts/heavy-tail-<candidate-sha>-2.json \
  artifacts/heavy-tail-<candidate-sha>-3.json
```

The generator strictly validates the outer assertions, storage, managed exact-HEAD runtime provenance, and every
duplicated embedded binding before admitting optional performance evidence. It enforces every source run against
the checked ratchet and rejects a generated numeric bound that is weaker than the checked bound. A hosted run, a
correctness-only artifact, a fourth sample, a mismatched candidate or runner identity, an out-of-window timestamp, or
a changed threshold policy is ineligible for governed performance claims, not a publication blocker. This ratchet
covers parser/cache heavy-tail behavior only; full production-scale materialization evidence still requires the
unchanged 73,000-file / 59,936-eligible production-large shape contract above.

## Testing Apple signing without publishing

Use the manual `workflow_dispatch` entry for `Publish standalone release` to exercise the release build on both macOS
and Windows architectures. A manual run executes source verification; builds the exact standalone payloads; runs
strict doctor and real-embedding checks; signs, verifies, and notarizes the macOS payloads; and uploads the macOS and
unsigned Windows archives as private workflow artifacts. Linux and the GitHub Release job are tag-only and stay
skipped, so the test cannot publish a release.

The manual trigger must first exist on the repository's default branch. After it is merged, open **Actions**,
select **Publish standalone release**, choose **Run workflow**, and select the branch to test. Do not create a version
tag for a signing or Windows packaging test. The dormant Windows Authenticode job remains skipped for both manual and
tag-triggered runs.

## Moving users from Threadnote 3

Do not publish an npm transition package. Threadnote 3 discovers updates through npm and cannot cross the standalone
runtime boundary with `threadnote update`. Existing macOS and Linux users install v4 fresh with `scripts/install.sh`
and verify the new launcher with `threadnote doctor`. The installer identifies and removes
verified global npm-distributed Threadnote packages, including early Node-based 4.0 betas, and Threadnote-owned
OpenViking tool installations before writing the standalone launcher; it preserves `~/.openviking` for migration and
rollback. The streamed form is
`curl -fsSL https://raw.githubusercontent.com/Kashkovsky/threadnote/main/scripts/install.sh | sh`. Once v4
is installed, `threadnote update` handles later stable and beta 4.x releases directly from immutable GitHub Releases.
The PowerShell bootstrap also accepts `-Beta` for the inclusive preview channel.

## Required GitHub secrets

macOS:

- `APPLE_CERTIFICATE_P12_BASE64`
- `APPLE_CERTIFICATE_PASSWORD`
- `APPLE_KEYCHAIN_PASSWORD`
- `APPLE_NOTARY_ISSUER_ID`
- `APPLE_NOTARY_KEY_ID`
- `APPLE_NOTARY_KEY_P8_BASE64`

The workflow selects the single valid Developer ID Application identity imported from the PKCS#12 file and signs by
its certificate fingerprint. An identity-name secret is not required.

Deferred Windows configuration, not required for the current release line:

- `AZURE_CLIENT_ID`
- `AZURE_TENANT_ID`
- `AZURE_SUBSCRIPTION_ID`
- `AZURE_ARTIFACT_SIGNING_ENDPOINT`
- `AZURE_ARTIFACT_SIGNING_ACCOUNT`
- `AZURE_ARTIFACT_SIGNING_PROFILE`

The Azure identity uses GitHub OIDC. Long-lived Azure client secrets are not required. These values do not enable
Windows publication while the release jobs remain hard-disabled. Restore `id-token: write` only when the Windows
signing job is re-enabled.
