# Semantic operations and reversible upgrades

Semantic analysis is optional. Graph queries, citations and memories use their existing storage and remain available
without an enabled semantic profile, a provider SDK or a semantic coordinator. A coordinator starts only for an explicit
analysis request. Removing or disabling the semantic configuration never deletes user content or writer recovery evidence.

The current providers are experimental host candidates. `semantic capabilities` is a distribution catalog, not an
installation check. All candidates remain `productionQualified:false`; licensing, redistribution and the complete
platform/capability matrix remain release gates. Kotlin and the first-party editor LSP integration are deferred.

## Inspect a workspace

Pass a bounded JSON request on stdin to `threadnote semantic doctor --json` or `threadnote semantic status --json`:

```json
{"version": 1, "callerCwd": "/absolute/worktree"}
```

`doctor` checks the private profile and exact configured provider/runtime/SDK artifacts. It may execute the pinned Node
runtime's bounded `--version` check, but never starts an analysis provider, installs a package, downloads an SDK, accepts
terms or executes a repository build. Optional `language` selects one supported language for inspection. `status` skips
artifact checks and reports shared admission counts, numeric resource observations and, when available, failures from
the exact compiled runtime's existing coordinator. It never starts or repairs a coordinator. A source-mode runtime or
an unavailable diagnostic connection reports `not-assessed`, which is not proof that every older runtime has stopped.

Responses distinguish missing, disabled, invalid, incompatible and untrusted profiles, provide a next action and expose
supported state versions. Provider faults include a bounded cause and pinned-artifact setup action. An `untrusted` response
can include a value-free `check`, such as `private-storage` when another account can open the data home. `threadnote
install` and each update restrict an owned data home to mode `0700`. A failed readiness job can include a value-free
`preparationFailureCode`, such as `capacity` when the bounded project tree check refuses the worktree. For TypeScript,
that check does not hash Git-ignored paths such as `node_modules` and build output. It hashes the npm, pnpm and Yarn install
records in an ignored `node_modules` directory, so a dependency install still starts a new analysis. The provider still
reads ignored dependency types. In a Git worktree the check takes unchanged tracked files from Git's index and reads at most
25,000 changed or untracked files and 512 MB. It also returns `capacity` for more than 20,000 untracked files, more than
256 MB of untracked files, or one untracked file over 32 MB. A mass touch or copy can make Git's index stat data stale for more files and
return `capacity`; run `git status` or `git update-index --refresh` in the worktree, then start readiness again. Release pruning keeps
an earlier standalone release while a saved profile names a provider bundled in it; run `threadnote semantic setup --yes` again to use the current
release's provider. Status exposes no
source text, host artifact paths, provider stderr, environment values, bootstrap tokens or writer capabilities. Detailed
source-bearing query responses remain confined to their authorized caller. Repository request fields cannot grant build,
macro or dependency-download permission; operational commands reject such fields.

## Configure or disable deliberately

Run `threadnote semantic setup` in a project to turn on TypeScript analysis. In a Git repository, one setup applies to
all its worktrees (see [One setup for all worktrees of a repository](#one-setup-for-all-worktrees-of-a-repository)).
Guided setup finds the Git worktree root,
checks the TypeScript compiler bundled with this release against its reviewed pins, shows what it will change and asks
before it saves the profile. `--yes` confirms without a prompt; without a terminal, setup saves nothing unless `--yes` is
given. Run `threadnote semantic setup --yes` in each project again after an update to use the compiler of the new release. Nothing is downloaded and no provider starts.

Agents and scripts use `threadnote semantic setup --json` with a request on stdin. If the request has no `profile`, setup
selects the bundled TypeScript compiler, keeps the other saved providers and, with `apply: true`, replaces an older saved compiler without `expectedDigest`. It reports `providerSource: "bundled"`. A setup
preview reports `profileChange` (`create`, `update` or `none`). A JSON command whose stdin is a terminal answers at once
with `invalid-request` instead of waiting for input.

`threadnote semantic setup --json` also accepts the inspection request plus a `profile` conforming to the existing
private host profile schema: `version`, `enabled`, canonical `worktree` file URI and the host `catalog`. The catalog
supplies exact local artifact paths and SHA-256 digests using the existing TypeScript, Python, Go or Rust candidate
contracts (the schema also has a Java slot, which is deferred to 6.1). The qualification basis is [the provider
lock](../config/semantic-providers/qualification-lock.json); an upstream `latest` version is never selected.

Only the TypeScript compiler is bundled with a release, and only TypeScript and JavaScript have a shipped setup path.
Python, Go and Rust are experimental. A host profile accepts them only with these exact files, pinned by SHA-256
digest: gopls v0.24.0 with Go 1.27.3, rust-analyzer 0.3.3097 with Rust 1.99.1, and basedpyright 1.40.2 on Node 24.19.0.
Threadnote does not download, bundle or build these files, and this guide does not tell you how to get them. A Python
profile also needs at least one static environment metadata file for Python 3.12.13. No shipped command creates this
file. Without a configured provider, use the structural code graph and memory.

Java semantic analysis is deferred to Threadnote 6.1. A Java profile needs a pinned jdtls candidate and a prepared Java
project model. Threadnote does not bundle jdtls, and `semantic import run` is the only path that can prepare the model,
but it refuses until a qualified import contract exists (see [Local Java import policy](#local-java-import-policy)).
Kotlin is not supported. For a Java or Kotlin request without a configured Java provider, `semantic capabilities`,
`setup`, `doctor`, `status`, `semantic_readiness` and `semantic_query` all return the same reason and point to the
structural code graph and memory, which work for both languages.

Private profile read/publication uses the existing native descriptor, ownership, identity and ACL boundary, available on
the current Darwin arm64 candidate. This is not production qualification. Missing or unsupported ACL proof fails closed. Publication requires a canonical private
data home and private descendants; `0700`/`0600` mode bits alone never prove ACL privacy. Unexpected grants are refused
without changing permissions. This restriction does not qualify another platform or require semantic analysis for graph
and memory use.

Setup defaults to a preview. Add `apply:true` to save the verified profile. Replacing a different known profile also
requires `expectedDigest`, obtained as `profileDigest` from inspection. A repeated request with the same exact supported
profile is idempotent. Native exclusive creation never replaces an existing profile, and known replacement uses guarded
private staging and rename. The guard checks file ACLs before writing private bytes and rechecks the setup lease, parent
identity and expected prior profile during publication. An unconfirmed publication returns `indeterminate`: inspect the
retained state before an explicit retry, since an error is not proof of no write. Interrupted or unknown private staging
is retained rather than guessed to be disposable recovery evidence. Setup never repairs permissions or overwrites
unsupported/unknown state. If artifact verification fails, the prior working profile remains intact.

To disable, pass the current digest to `threadnote semantic disable --json`:

```json
{"version": 1, "callerCwd": "/absolute/worktree", "apply": true, "expectedDigest": "digest-from-status"}
```

Without `apply:true`, disable previews the action. Disable marks the known profile disabled and fences subsequent
admission/publication through the existing profile checks. It does not signal arbitrary processes, remove caches,
retire writer authority or delete journals. An already running coordinator follows its existing bounded cleanup and
idle lifecycle. Graph and memory need no semantic process. Reactivation uses explicit setup with the current digest.

### One setup for all worktrees of a repository

Setup in a Git worktree saves one repository profile. Every linked worktree of the same repository uses it, including
worktrees created later, so a new linked worktree needs no setup of its own. A separate clone of the same remote has its
own Git directory and does not share the profile. A directory outside Git gets its own worktree profile, as before.

- **Key.** The repository profile is keyed by account, user and the canonical common Git directory (the directory that
  `git rev-parse --git-common-dir` names). Threadnote reads the Git layout directly and starts no process.
- **What is shared.** Only the consent (`enabled`) and the provider `catalog` (pinned provider and SDK paths and
  digests). Java import policy is never shared: it binds one worktree, project and source digest.
- **What stays per worktree.** The coordinator and its key, the session, readiness jobs, owned buffers, writer
  authority and their scope `{worktree, profile digest, principal}`, the `worktree` of every observation, source
  digests and Java import state. The principal names the profile that applies, so worktrees that share the repository
  profile share its principal, but every runtime binding still includes the worktree. A retained writer operation
  authenticates against both principals of its worktree (own and repository), so `status` and `recover` still work
  after setup moves the worktree between them.
- **Lookup order.** First the worktree's own profile, then the repository profile. A worktree profile wins, also when
  it is disabled. A worktree profile that is invalid or unreadable fails; the lookup never falls through to the
  repository profile in that case. `status`, `doctor`, `setup` and `disable` report the profile that applies as
  `profileScope` (`worktree` or `repository`).
- **Disable.** Disable acts on the profile that applies. From a worktree that uses the repository profile, it disables
  analysis for every worktree that uses it. From a worktree with its own profile, it affects only that worktree.
- **Migration.** A profile saved by an earlier release is a worktree profile and keeps working. Setup in that worktree
  promotes it: under the same setup lease and with the observed worktree digest, setup saves the repository profile and
  then removes the worktree copy by its exact file identity. If the removal is not confirmed, setup returns
  `indeterminate` and the worktree profile still applies. A worktree profile that holds a Java import policy is not
  promoted. Setting a Java import policy in a worktree that uses the repository profile creates that worktree's own
  profile with a copy of the inherited catalog, and only over the exact repository profile digest that the caller saw.
- **Fail safe.** A worktree uses the repository profile only when its layout resolves exactly. A symlinked `.git`, a
  `.git` directory with its own `commondir`, a linked worktree whose administrative `gitdir` file does not point back
  to this worktree (a moved or copied worktree), a submodule, or a common directory without `HEAD`, `objects` and
  `refs` resolves to no repository, and the worktree reports `missing` until it has its own setup. A repository whose
  common directory moves gets a new key and needs setup again. The readiness and change workers in the coordinator
  check again, for every request, that a repository profile names the common directory that their worktree resolves
  to; writer admission binds the exact profile digest.

Limit: coordinator-side checks cannot compute the account-bound name of a worktree profile. A worktree profile that is
created while a request runs is seen by the next client request, which then reports `stale` or `unauthorized`.

## Budgets and pressure

The shared private admission ledger coordinates clients and runtime generations within one canonical data home.
Current defaults are eight provider reservations per home, four per workspace, two concurrent imports, 32 admission
tickets, four running queries per session and 32 admitted/queued session requests. Query and change defaults are 10 seconds with a
45-second maximum; a Java change request defaults to 45 seconds, because jdtls imports and indexes the project first. Session and empty coordinator idle expiry are 600,000 milliseconds, checked on a one-second sweep.
The admission wait budget is finite (at most 120 seconds); file-lock acquisition and owned cleanup have their own
bounded budgets. A request deadline cancels pending protocol work; cleanup can continue after the response deadline.

New providers also wait when sampled RSS of registered provider leaders reaches 2 GiB per home. Observations are cached
for at most one second while the registered identities remain the same. Admission sampling fits the remaining wait
budget, capped at 500 milliseconds per sample; inspection sampling is capped at 1.5 seconds. Pressure does not kill
existing healthy work or start unlimited retries. Eligible FIFO admission skips a workspace blocked by its own cap, so
an unrelated ready workspace can progress when shared capacity is available. Expiry/cancellation removes its ticket.

This is a soft admission policy, not an OS memory ceiling. It covers registered provider leaders, not compiler children,
detached descendants, transient allocation peaks or unregistered startup intervals. Missing counters or uncertain
identity remain `unknown` with `rssBytes:null`; count limits continue to apply. The defaults require bounded candidate
measurements and platform qualification before a production claim. A 15–30 second idle sample measures short-term CPU,
RSS and process stability; it does not prove ten-minute idle retirement.

## Recovery and rollback

Transport cleanup uses the existing owned POSIX process group: graceful shutdown, bounded wait, termination and then
kill escalation. Positive drain and closed-stdio receipts are required to release capacity. An uncertain instance,
permission denial or failed drain keeps its reservation occupied/quarantined. After two session faults, reattachment
stops; status retains the bounded cause and next action. Inspect owned process trees and correct prerequisites before
restarting an idle coordinator. Never release capacity merely because a PID looks old or a leader exited. Windows
process-tree containment and deliberately detached descendants remain unqualified.

Profile, bootstrap, admission, proposal and apply-journal schemas are independently versioned. Unsupported versions or
unknown mutable ledger fields refuse before rewrite, including status, acquisition and release. Keep the original bytes
and use a supporting client or restore a separately verified compatible configuration. Do not clear an incompatible
ledger, migrate unknown records or remove recovery files to make an older binary start. Derived caches can be rebuilt
only when identified separately from profiles, user content and recovery records; these operations do not provide a
recursive semantic-directory cleanup command.

Analysis attachment identities can change with compiled runtime bytes. Source-writer authority remains the same
OS-account namespace and `threadnote-writer-v1` protocol across homes, overlapping roots and runtime generations. A
protocol bump must not create a second source-writer authority. Existing `semantic change status` and `semantic change
recover` reconcile the original operation with its private writer handle; recovery never replays writes or overwrites
later user edits. Unknown/indeterminate operation evidence and successful acknowledgements survive failed retries and
rollback. Disable and setup never retire that authority or reinterpret its journals.

## Local Java import policy

`semantic import preview`, `apply`, `revoke` and `run` are explicit same-user local
CLI operations. They take bounded version:1 JSON on stdin with an absolute
`callerCwd`. Apply, revoke and run additionally require `--authorize-import`.
That flag asserts caller intent; it does not authenticate a human answer. Public
MCP requests, proposal JSON, repository content and writer grants cannot establish
import authority.

Preview and apply take `project` (canonical file URI) and a standalone
`candidate` with the pinned JDTLS, server Java25 and separate project Java21 paths
and full-tree digests. No prepared Java environment is needed to preview the
first policy. Preview reads and verifies inputs without launching a provider or
writing a profile. It returns the exact policy, original source digest, runtime
versions, `previewDigest` and prior `expectedDigest` (null for an absent profile).
Apply repeats those checks and requires the previewDigest; include expectedDigest
when replacing an existing profile, and omit it for a missing profile. Existing
enabled state and catalog are preserved. Revocation takes the current
expectedDigest and removes only the import policy. Generic setup can preserve an
identical policy, and disable retains it; neither can mint or widen one. A disabled
policy-only bootstrap can be re-enabled with explicit `semantic setup`, the exact
retained profile with `enabled:true`, and its current `expectedDigest`; the empty
catalog and policy must remain identical. This does not authorize positive import. Older
strict profile readers can refuse the new optional field; no silent migration or
compatibility claim is made.

The current finite input mode is `maven21-dependency-free-v1`. This diagnostic
requires the project to be the worktree root, so its closed input inventory covers
the entire worktree copied by the preparation engine. The original POM
must already equal the product's canonical diagnostic POM byte for byte; it is
never rewritten. Only bounded UTF-8 Java sources under `src/main/java` are
accepted alongside it. Unknown files, Maven settings/extensions/plugins,
dependencies, Gradle inputs, wrappers, preexisting IDE metadata, alternate
encodings and symlinks refuse. The policy permits only the pinned importer and
its owned children on a private unchanged copy. It denies arbitrary repository
commands, source execution, plugins, annotation processors, dependency acquisition
and network access. This describes a finite application policy, not an OS
sandbox.

The separate `trusted-java-build-import-unconfined-v1` mode requires explicit
`mode`, `build` (`maven` or `gradle`) and `cacheImage` fields in preview/apply JSON.
It is never a fallback from restricted mode. Trusted apply additionally requires
`--acknowledge-unconfined-build-import` alongside `--authorize-import`; a JSON
boolean cannot supply local dispatch or that acknowledgement.

Trusted build code, plugins and annotation processors act as the OS user. They
can run programs, read or change files outside the private copy (including
originals, SDKs and readable credentials), and contact arbitrary network
destinations or disclose readable data. Copies and offline flags are not a
sandbox. Requested residual filesystem, network or source-execution denials
refuse. Revocation stops owned work when observed and cannot undo prior effects.
Import permission remains separate from analysis, public commands and writer authority.

Trusted preview binds the full unchanged copied worktree, including selected
nested parents/siblings, account/worktree scope, SDKs, exact private cache-image
bytes, bootstrap configuration and risk version. Original `.mvn` input remains
unsupported. A verified empty private `.mvn` outside the copy stops automatic
ancestor discovery before JVM startup. Generated private Maven user/global
settings and private-user-home toolchains select the cache and project JDK;
observed configuration drift refuses publication. These bootstrap choices do
not prevent explicitly granted code from deliberately reading other host files.

The source-independent cache image is a private canonical directory.
`cacheImage` contains its `directory` file URI and SHA-256 `manifestDigest`.
Closed `manifest.json` has `version:1`, `build`, `artifacts` records (`path`,
`sha256`, `notice`) and `notices` records (`path`, `sha256`). Artifacts are under
`m2/` or `gradle/`; notice files are under `notices/`. Every file is declared and
hashed. Ambient `~/.m2` and `~/.gradle` are not copied. Matching notice bytes do
not establish license qualification. Apply recomputes the preview and retains
the prior protected profile digest as its approval anchor; the newly containing
profile has a separate currentness digest, without a circular approval hash.

**Positive trusted import remains support gated.** `run` currently returns
`import-support-unavailable` before provisioning, admission or provider launch:
no exact raw-source/cache/runtime Maven build-owner closure is qualified yet.
Cleanup retains each required original provider/build owner and attempts every
captured owner even if another fails. Missing capture, uncertain completion or
open stdio retains admission and withholds the descriptor; retry does not repeat
native cleanup. This is bounded owned-process recovery, not universal containment
of explicitly authorized code running as the OS user.
Consent does not prove process drain or model facts. Gradle still requires
actual original-capability build ownership and verified Buildship reuse;
`--no-daemon` and registry PIDs are not proof. Genuine model/seal, legal,
nested-project and selected platform duties remain open. Trusted policy never
fills the restricted denial-enforcement registry.
This first cut does not configure a Gradle grant: Gradle preview/apply refuses
before runtime/cache inspection or profile writing until its vetted SDK and
original build-owner bindings can be supplied. Gradle remains mandatory work.

**Positive restricted import is currently blocked.** No exact pinned JDT/m2e enforcement
contract has completed independent examination, so `run` returns
`enforcement-unavailable` before admission, private-cache creation or provider
launch, even with a current enabled policy. Offline settings, empty caches,
boolean assertions and a dependency-free resulting classpath do not prove those
denials. No injectable success verifier or JSON field can replace the missing
proof. Future reviewed activation must retain source/runtime/policy currentness,
scoped revoke cancellation, real owned provider and finite build-owner drain, and
the genuine prepared-v2 model. Unknown lifecycle completion retains admission
quarantine and withholds the descriptor.

This first implementation does not qualify Maven, Gradle or any platform cell.
Intended original-project Maven and Gradle compatibility, daemon/cache ownership,
all selected Java/platform obligations and their original acceptance remain open
and mandatory. Existing Kotlin/editor deferrals are unchanged.

### Prepare the Linux ARM64 Java SDKs

Use Temurin `25.0.5+8` for the server and `21.0.13+9` for the project.
Download the AArch64 JDK archives for GNU Linux or Alpine Linux, as applicable.
[Temurin 25](https://github.com/adoptium/temurin25-binaries/releases/tag/jdk-25.0.5%2B8) ·
[Temurin 21](https://github.com/adoptium/temurin21-binaries/releases/tag/jdk-21.0.13%2B9)

Put both archives in a new private directory. Run these commands there with Bash and Python 3.6 or later.
For Alpine Linux, set `sdk_platform=alpine` in the commands.
The recipe materializes the 205 legal aliases in each SDK as regular files with the original license bytes.

```bash
set -eu
sdk_platform=gnu
case "$sdk_platform" in
  gnu)
    os=linux
    runtime_sha=bb5b2ded252f21c6090cf780b0a408ad0d83bbb557e702955643557f13231880
    project_sha=e3522e707fc7dbe2a72c30746b1e7068301a0213ecd213d4491f35a14eb55578
    ;;
  alpine)
    os=alpine-linux
    runtime_sha=d02eadc0a0f93faba4be38c8657eb8eef842103a4c7c2400f5827dbd90fc21c9
    project_sha=a41f2d7b886ed318db51543cd045d94dd35179f66df302e6c3fd48a41a6dd9f5
    ;;
  *) exit 1 ;;
esac
runtime_archive=OpenJDK25U-jdk_aarch64_${os}_hotspot_25.0.5_8.tar.gz
project_archive=OpenJDK21U-jdk_aarch64_${os}_hotspot_21.0.13_9.tar.gz
sha256sum -c - <<SUMS
$runtime_sha  $runtime_archive
$project_sha  $project_archive
SUMS
mkdir -m 700 java-runtime java-project
tar --no-same-owner --strip-components=1 -xzf "$runtime_archive" -C java-runtime
tar --no-same-owner --strip-components=1 -xzf "$project_archive" -C java-project

python3 - java-runtime java-project <<'PY'
from pathlib import Path
from shutil import copy2
import os
import sys

for directory in sys.argv[1:]:
    root = Path(directory).resolve(strict=True)
    base = root / 'legal' / 'java.base'
    names = {'LICENSE', 'ADDITIONAL_LICENSE_INFO', 'ASSEMBLY_EXCEPTION', 'cldr.md'}
    aliases = [path for path in root.rglob('*') if path.is_symlink()]
    if len(aliases) != 205:
        raise SystemExit(f'Expected 205 legal aliases in {directory}')
    for path in aliases:
        target = base / path.name
        parts = path.relative_to(root).parts
        if (len(parts) != 3 or parts[0] != 'legal' or parts[1] == 'java.base'
                or path.name not in names or os.readlink(path) != f'../java.base/{path.name}'
                or not target.is_file() or target.resolve(strict=True) != target):
            raise SystemExit(f'Unexpected SDK link: {path}')
    for path in aliases:
        path.unlink()
        copy2(base / path.name, path)
PY
```

Set `runtimeJavaHome` and `projectJavaHome` to the absolute paths of `java-runtime` and `java-project`.
Use the SDK digests for your platform.

| Platform     | `runtimeSdkDigest`                                                 | `projectSdkDigest`                                                 |
| ------------ | ------------------------------------------------------------------ | ------------------------------------------------------------------ |
| GNU Linux    | `1b52dedddc25fc47ff4acbed73e6b6821b9cdc4aba36cb744b2cd50afa6abef4` | `79788e55522116897a3b0dce259f24b65a4bed1880265f2befa5fbabefb19a99` |
| Alpine Linux | `4f365684f62f2573c594d70f3aacb775d5f55b401be59ad3264c54f516e162c4` | `cb83c4a98e2a374d164d3f43fe480d1e7f6660210c1b4eabb2eb14c787c7efeb` |
