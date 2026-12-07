#!/usr/bin/env bash
set -euo pipefail
umask 077

if [ "${1:-}" = release-payload ]; then
  root="$(mktemp -d "$RUNNER_TEMP/threadnote-typescript-musl-payload.XXXXXX")"
  tar --no-same-owner -xpf "$RUNNER_TEMP/native-typescript-musl-evidence/native-typescript-construction.tar" \
    -C "$root" payload
  printf 'payload=%s\n' "$root/payload" >> "$GITHUB_OUTPUT"
  exit
fi

if [ "${1:-}" = release-smoke-inside ]; then
  test "$(id -u):$(id -g)" = 1000:1000
  grep -Eq '^NoNewPrivs:[[:space:]]+1$' /proc/self/status
  test ! -L /work/bun.zip
  printf '%s  %s\n' "$BUN_ARCHIVE_SHA256" /work/bun.zip | sha256sum -c -
  unzip -q /work/bun.zip -d /work
  set -- /work/bun-linux-*/bun
  test "$#" -eq 1
  test -x "$1"
  export PATH="${1%/*}:$PATH"
  cd /workspace
  printf '%s\n' "$RELEASE_FILE_HASHES" | sha256sum -c -
  export THREADNOTE_NATIVE_VECTOR_READER_REQUIRED=1
  export THREADNOTE_NATIVE_VECTOR_READER_MANIFEST="$PWD/dist/runtime/vector-reader/manifest.json"
  export THREADNOTE_NATIVE_VECTOR_READER_SOURCE_ROOT="$PWD"
  exec bun scripts/smoke-self-contained.ts
fi

if [ "${1:-}" = inside ]; then
  cd /workspace
  export GITHUB_OUTPUT=/work/outputs GITHUB_STEP_SUMMARY=/work/summary.md
  helper=tools/ci/native-typescript-construction.ts
  builder=tools/semantic/build-typescript-native.ts
  construct=.github/actions/native-typescript-construct/construct.sh
  bun install --frozen-lockfile --ignore-scripts

  # The helper writes simple key-value records. Treat the values as data.
  load_outputs() {
    local key value
    while IFS='=' read -r key value; do
      export "${key^^}=$value"
    done < "$GITHUB_OUTPUT"
  }
  bun "$helper" inputs
  load_outputs
  bash "$construct" fetch-source
  bash "$construct" download-go
  bash "$construct" prepare
  bun "$helper" locate
  load_outputs
  bun "$builder" --verify-construction "$PAYLOAD" > "$EVIDENCE/verify-construction.json"
  bun "$builder" --verify-prepared "$PREPARED" > "$EVIDENCE/verify-prepared.json"

  case "$EXPECTED_HOST" in
    linux-arm64-musl) elf_arch=aarch64; elf_machine=AArch64 ;;
    linux-x64-musl) elf_arch=x86_64; elf_machine='Advanced Micro Devices X86-64' ;;
    *) exit 2 ;;
  esac
  readelf -h -l -d "$PAYLOAD/tsc" > "$EVIDENCE/elf.txt"
  grep -F 'Machine:' "$EVIDENCE/elf.txt" | grep -F "$elf_machine"
  grep -F "Requesting program interpreter: /lib/ld-musl-$elf_arch.so.1]" "$EVIDENCE/elf.txt"
  grep -F ' (NEEDED)' "$EVIDENCE/elf.txt" | grep -F "Shared library: [libc.musl-$elf_arch.so.1]"
  if grep -F ' (NEEDED)' "$EVIDENCE/elf.txt" | grep -Fv "Shared library: [libc.musl-$elf_arch.so.1]"; then
    exit 1
  fi
  {
    printf '%s\n' "$MUSL_IMAGE"
    cat /etc/alpine-release
    uname -m
    /sbin/apk info -v | grep -E '^(gcc|musl|musl-dev|binutils)-[0-9]'
  } > "$EVIDENCE/musl-build-environment.txt"
  mkdir -m 700 "$EXTRACTED"
  archive="$EVIDENCE/native-typescript-construction.tar"
  tar -C "$CONSTRUCTION" -cf "$archive" payload prepared
  tar -C "$EXTRACTED" -xpf "$archive"
  bun "$builder" --verify-prepared "$EXTRACTED/prepared" > "$EVIDENCE/verify-extracted.json"
  bun "$helper" summarize
  exit
fi

case "$EXPECTED_HOST:$(uname -m)" in
  linux-arm64-musl:aarch64|linux-x64-musl:x86_64) ;;
  *) printf 'The musl runner must have the target architecture.\n' >&2; exit 1 ;;
esac
test "$(git rev-parse HEAD)" = "$THREADNOTE_COMMIT"
docker pull "$MUSL_IMAGE"
rootfs="$(mktemp -d "$RUNNER_TEMP/threadnote-typescript-musl.XXXXXX")"
seed=''
cleanup() {
  local status=$?
  trap - EXIT
  if [ -n "$seed" ]; then docker rm "$seed" >/dev/null || status=1; fi
  sudo rm -rf --one-file-system -- "$rootfs" || status=1
  exit "$status"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
case "$(stat --file-system --format=%t "$rootfs")" in
  ef53|58465342|9123683e|1021994) ;;
  *) printf 'The musl construction root requires a supported filesystem.\n' >&2; exit 1 ;;
esac
# Use the runner filesystem for the process root. A regular Docker root uses OverlayFS.
seed="$(docker create --user root "$(docker image inspect --format '{{.Id}}' "$MUSL_IMAGE")")"
docker export "$seed" | sudo tar -xpf - -C "$rootfs"
sudo chown root:root "$rootfs"
sudo chmod 0755 "$rootfs"
sudo install -d -m 0700 -o 1000 -g 1000 "$rootfs/work" "$rootfs/workspace"
git archive "$THREADNOTE_COMMIT" | sudo tar -xf - -C "$rootfs/workspace"
mode=${1:-construct}
namespace=()
bun_sha=''
package_checksums=''
if [ "$mode" = release-smoke ]; then
  # Reuse the package, signed APKs and pinned Bun from the release build.
  toolchain=.context/native-inference-toolchain
  bun_sha="$(bun -e 'import {MUSL_PINS} from "./scripts/assemble-native-inference.ts"; if (process.arch !== "arm64" && process.arch !== "x64") process.exit(1); console.log(MUSL_PINS[process.arch].bunSha);')"
  [[ "$bun_sha" =~ ^[0-9a-f]{64}$ ]]
  package_checksums="$(sha256sum dist/threadnote dist/release.json dist/runtime/typescript/tsc)"
  sudo cp -a dist node_modules "$rootfs/workspace/"
  sudo cp -a "$toolchain/bun.zip" "$rootfs/work/bun.zip"
  sudo cp -a "$toolchain/smoke-apks" "$rootfs/work/apks"
  sudo chown -R --no-dereference 1000:1000 "$rootfs/work" "$rootfs/workspace"
  namespace=(--net)
else
  sudo rm -f -- "$rootfs/etc/resolv.conf"
  sudo cp -L /etc/resolv.conf "$rootfs/etc/resolv.conf"
  sudo chown -R --no-dereference 1000:1000 "$rootfs/workspace"
fi

# Keep the mounts and the process tree inside the namespace.
run_status=0
sudo unshare --mount --pid --fork --kill-child --mount-proc="$rootfs/proc" "${namespace[@]}" \
  bash -se -- "$rootfs" "$EXPECTED_HOST" "$THREADNOTE_COMMIT" "${MATRIX_RUNNER:-}" \
  "$MUSL_IMAGE" "${THREADNOTE_TYPESCRIPT_NATIVE_DEADLINE_MULTIPLIER:-}" "$mode" "$bun_sha" "$package_checksums" <<'ROOT' || run_status=$?
if [ "$7" = release-smoke ]; then
  # Copied build data may contain device nodes. Only the devices below are usable.
  for directory in work workspace; do
    mount --bind "$1/$directory" "$1/$directory"
    mount -o remount,bind,nodev "$1/$directory"
  done
  for device in null zero random urandom; do
    touch "$1/dev/$device"
    mount --bind "/dev/$device" "$1/dev/$device"
  done
  chroot "$1" /bin/sh -ec 'apk --no-network add /work/apks/*.apk'
  chroot "$1" /usr/sbin/adduser -D -u 1000 -h /home/bun bun
  chroot "$1" /bin/chmod 0700 /home/bun
  # Keep Bash as PID 1 so it reaps adopted provider and model children.
  setpriv --no-new-privs --inh-caps=-all --ambient-caps=-all \
    chroot --userspec=1000:1000 --groups=1000 "$1" \
    /usr/bin/env -i HOME=/home/bun PATH=/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin \
    BUN_ARCHIVE_SHA256="$8" RELEASE_FILE_HASHES="$9" \
    /bin/bash /workspace/tools/ci/run-native-typescript-musl.sh release-smoke-inside
  exit
fi
mount --bind /dev "$1/dev"
chroot "$1" /sbin/apk add --no-cache bash git build-base tar curl ca-certificates acl
chroot --userspec=1000:1000 "$1" /usr/bin/env -i HOME=/home/bun PATH=/usr/local/bin:/usr/bin:/bin \
  RUNNER_OS=Linux RUNNER_TEMP=/work EXPECTED_HOST="$2" THREADNOTE_COMMIT="$3" MATRIX_RUNNER="$4" \
  MUSL_IMAGE="$5" THREADNOTE_TYPESCRIPT_NATIVE_DEADLINE_MULTIPLIER="$6" \
  /bin/bash /workspace/tools/ci/run-native-typescript-musl.sh inside
ROOT

if [ "$mode" = release-smoke ]; then
  if [ "$run_status" -ne 0 ]; then
    mkdir -p .context/self-contained-smoke
    smoke_evidence="$(mktemp .context/self-contained-smoke/export.XXXXXX)"
    # The test processes are gone. Keep copied devices inaccessible in the diagnostic namespace.
    if sudo unshare --mount --net bash -euc '
      mount --bind "$1/workspace" "$1/workspace"
      mount -o remount,bind,nodev "$1/workspace"
      exec setpriv --no-new-privs --inh-caps=-all --ambient-caps=-all \
        chroot --userspec=1000:1000 --groups=1000 "$1" /usr/bin/python3 -I -S -
    ' -- "$rootfs" <<'PYTHON' | cat > "$smoke_evidence"
import os
import stat
import sys

limit = 16_384  # SMOKE_EVIDENCE_MAX_BYTES
directory_flags = os.O_DIRECTORY | os.O_NOFOLLOW
try:
    parent = os.open("/workspace", directory_flags)
    for name in (".context", "self-contained-smoke"):
        child = os.open(name, directory_flags, dir_fd=parent)
        os.close(parent)
        parent = child
    fd = os.open("failure.json", os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=parent)
    os.close(parent)
    with os.fdopen(fd, "rb") as stream:
        info = os.fstat(stream.fileno())
        if stat.S_ISREG(info.st_mode) and 0 < info.st_size <= limit:
            data = stream.read(limit + 1)
            if len(data) == info.st_size:
                sys.stdout.buffer.write(data)
except OSError:
    pass
PYTHON
    then
      if [ -s "$smoke_evidence" ]; then
        mv -- "$smoke_evidence" .context/self-contained-smoke/failure.json
      else
        rm -- "$smoke_evidence"
      fi
    else
      rm -- "$smoke_evidence"
    fi
  fi
  exit "$run_status"
fi
if [ "$run_status" -ne 0 ]; then exit "$run_status"; fi

upload_dir="$RUNNER_TEMP/native-typescript-musl-evidence"
mkdir "$upload_dir"
for name in native-typescript-construction.tar summary.json elf.txt musl-build-environment.txt; do
  # Resolve files inside the chroot before the runner reads an artifact.
  sudo chroot --userspec=1000:1000 "$rootfs" /bin/cat "/work/ntc-evidence/$name" | cat > "$upload_dir/$name"
done
sudo chroot --userspec=1000:1000 "$rootfs" /bin/cat /work/summary.md | cat >> "$GITHUB_STEP_SUMMARY"
