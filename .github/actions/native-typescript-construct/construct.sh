#!/usr/bin/env bash
set -euo pipefail

case "$1" in
  fetch-source)
    test ! -e "$SOURCE"
    git init --quiet "$SOURCE"
    # Preserve the reviewed source bytes on every host.
    git -C "$SOURCE" config core.autocrlf false
    git -C "$SOURCE" config core.eol lf
    git -C "$SOURCE" config core.longpaths true
    git -C "$SOURCE" remote add origin "$REPOSITORY"
    attempt=1
    while ! git -C "$SOURCE" -c http.lowSpeedLimit=1000 -c http.lowSpeedTime=60 \
      fetch --quiet --depth=1 --no-tags --no-recurse-submodules origin "$COMMIT"; do
      if [ "$attempt" -ge 3 ]; then
        exit 1
      fi
      echo "::warning::Official TypeScript fetch failed; retrying attempt $((attempt + 1))/3."
      sleep "$attempt"
      attempt=$((attempt + 1))
    done
    git -C "$SOURCE" -c advice.detachedHead=false checkout --quiet --detach FETCH_HEAD
    test "$(git -C "$SOURCE" rev-parse HEAD)" = "$COMMIT"
    test "$(git -C "$SOURCE" rev-parse 'HEAD^{tree}')" = "$TREE"
    test ! -e "$SOURCE/.gitmodules"
    test -z "$(git -C "$SOURCE" status --porcelain)"
    ;;
  download-go)
    mkdir "$(dirname "$ARCHIVE")"
    curl --fail --silent --show-error --location --proto '=https' --proto-redir '=https' --retry 3 \
      --connect-timeout 30 --max-time 600 --output "$ARCHIVE" "$ARCHIVE_URL"
    # The builder checks the exact byte count and SHA-256 before extraction.
    test -s "$ARCHIVE"
    test "$(wc -c < "$ARCHIVE" | tr -d '[:space:]')" = "$ARCHIVE_SIZE"
    ;;
  prepare)
    # Git Bash cannot set Windows ACLs through POSIX modes.
    if [ "$RUNNER_OS" = Windows ]; then
      mkdir "$PRIVATE_ROOT" "$EVIDENCE"
    else
      mkdir -m 700 "$PRIVATE_ROOT" "$EVIDENCE"
    fi
    bun tools/semantic/build-typescript-native.ts --prepare "$SOURCE" "$ARCHIVE" "$PRIVATE_ROOT" \
      "$REPOSITORY_ROOT" > "$EVIDENCE/prepare.json"
    cat "$EVIDENCE/prepare.json"
    ;;
  *)
    exit 2
    ;;
esac
