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
sudo rm -f -- "$rootfs/etc/resolv.conf"
sudo cp -L /etc/resolv.conf "$rootfs/etc/resolv.conf"
git archive "$THREADNOTE_COMMIT" | sudo tar -xf - -C "$rootfs/workspace"
sudo chown -R --no-dereference 1000:1000 "$rootfs/workspace"

# Keep the mounts and the process tree inside the namespace.
sudo unshare --mount --pid --fork --kill-child --mount-proc="$rootfs/proc" \
  bash -se -- "$rootfs" "$EXPECTED_HOST" "$THREADNOTE_COMMIT" "$MATRIX_RUNNER" \
  "$MUSL_IMAGE" "$THREADNOTE_TYPESCRIPT_NATIVE_DEADLINE_MULTIPLIER" <<'ROOT'
mount --bind /dev "$1/dev"
chroot "$1" /sbin/apk add --no-cache bash git build-base tar curl ca-certificates acl
chroot --userspec=1000:1000 "$1" /usr/bin/env -i HOME=/home/bun PATH=/usr/local/bin:/usr/bin:/bin \
  RUNNER_OS=Linux RUNNER_TEMP=/work EXPECTED_HOST="$2" THREADNOTE_COMMIT="$3" MATRIX_RUNNER="$4" \
  MUSL_IMAGE="$5" THREADNOTE_TYPESCRIPT_NATIVE_DEADLINE_MULTIPLIER="$6" \
  /bin/bash /workspace/tools/ci/run-native-typescript-musl.sh inside
ROOT

upload_dir="$RUNNER_TEMP/native-typescript-musl-evidence"
mkdir "$upload_dir"
for name in native-typescript-construction.tar summary.json elf.txt musl-build-environment.txt; do
  # Resolve files inside the chroot before the runner reads an artifact.
  sudo chroot --userspec=1000:1000 "$rootfs" /bin/cat "/work/ntc-evidence/$name" | cat > "$upload_dir/$name"
done
sudo chroot --userspec=1000:1000 "$rootfs" /bin/cat /work/summary.md | cat >> "$GITHUB_STEP_SUMMARY"
