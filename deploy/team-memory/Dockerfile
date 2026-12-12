# syntax=docker/dockerfile:1.7
#
# The Threadnote team memory server image. It installs one published Threadnote release, verified with its SHA-256
# checksum, and runs `threadnote serve --http` as a non-root user. The build fails when the release version or the
# release checksum is not set, when a checksum does not match, or when the GitHub App bot identity is not set. Build one architecture per build, from the
# repository root:
#
#   docker build -f deploy/team-memory/Dockerfile \
#     --build-arg THREADNOTE_VERSION=<version> \
#     --build-arg THREADNOTE_RELEASE_SHA256=<sha256 of threadnote-linux-<arch>.tar.gz> \
#     --build-arg THREADNOTE_GIT_APP_SLUG=<GitHub App slug> \
#     --build-arg THREADNOTE_GIT_APP_ID=<bot user ID of the App> .
#
# This image is not part of the laptop release payload.
#
# The local replica (deploy/team-memory/local) builds the release archive from source and passes its directory as the
# `local-release` build context (`--build-context local-release=<dir>`). The build then takes the archive from there
# instead of the GitHub release; the checksum, release metadata and model checks are the same. Without that context,
# the stage below is empty and the build downloads the release.

FROM scratch AS local-release

FROM debian:bookworm-slim AS release
ARG TARGETARCH
# The published Threadnote release, without the `v`.
ARG THREADNOTE_VERSION
# The SHA-256 of the release archive of the target architecture, from its `.sha256` release asset.
ARG THREADNOTE_RELEASE_SHA256
# The SHA-256 of the bundled core embedding model (bge-small-en-v1.5-q8), from
# apps/threadnote/src/models/core-embedding-asset.ts. Change it only with a release that changes the model.
ARG THREADNOTE_MODEL_SHA256=f046db1dc724cf4f6f0a0c5917e922823b73eb1d27b8f9a9c2797f7866974804
RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates curl \
  && rm -rf /var/lib/apt/lists/*
RUN --mount=type=bind,from=local-release,target=/local-release set -eu; \
  printf '%s' "${THREADNOTE_VERSION:-}" | grep -Eq '^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?$' \
    || { echo 'Set --build-arg THREADNOTE_VERSION to a published release version.' >&2; exit 1; }; \
  printf '%s' "${THREADNOTE_RELEASE_SHA256:-}" | grep -Eq '^[0-9a-f]{64}$' \
    || { echo 'Set --build-arg THREADNOTE_RELEASE_SHA256 to the release archive checksum.' >&2; exit 1; }; \
  printf '%s' "${THREADNOTE_MODEL_SHA256}" | grep -Eq '^[0-9a-f]{64}$' \
    || { echo 'THREADNOTE_MODEL_SHA256 is not a SHA-256 checksum.' >&2; exit 1; }; \
  case "${TARGETARCH:-amd64}" in \
    amd64) arch=x64 ;; \
    arm64) arch=arm64 ;; \
    *) echo "Unsupported architecture ${TARGETARCH}." >&2; exit 1 ;; \
  esac; \
  artifact="threadnote-linux-${arch}.tar.gz"; \
  if [ -f "/local-release/${artifact}" ]; then \
    cp "/local-release/${artifact}" "/tmp/${artifact}"; \
  else \
    curl -fsSL --proto '=https' --tlsv1.2 -o "/tmp/${artifact}" \
      "https://github.com/threadnote/threadnote/releases/download/v${THREADNOTE_VERSION}/${artifact}"; \
  fi; \
  echo "${THREADNOTE_RELEASE_SHA256}  /tmp/${artifact}" | sha256sum -c -; \
  mkdir -p /opt/threadnote; \
  tar -xzf "/tmp/${artifact}" -C /opt/threadnote --no-same-owner; \
  rm "/tmp/${artifact}"; \
  grep -F "\"version\": \"${THREADNOTE_VERSION}\"" /opt/threadnote/release.json >/dev/null \
    || { echo "The release metadata does not match ${THREADNOTE_VERSION}." >&2; exit 1; }; \
  chmod -R go-w /opt/threadnote
# The release must carry the pinned model: it is installed from the executable, never downloaded.
RUN set -eu; \
  home="$(mktemp -d)"; \
  plan="$(THREADNOTE_HOME="${home}" /opt/threadnote/threadnote models install --dry-run bge-small-en-v1.5-q8)"; \
  printf '%s\n' "${plan}" | grep -F 'from the Threadnote executable' >/dev/null \
    || { echo 'The release does not bundle the core embedding model.' >&2; exit 1; }; \
  printf '%s\n' "${plan}" | grep -F "SHA-256 ${THREADNOTE_MODEL_SHA256}" >/dev/null \
    || { echo 'The bundled model checksum is not the pinned checksum.' >&2; exit 1; }; \
  THREADNOTE_HOME="${home}" /opt/threadnote/threadnote models install bge-small-en-v1.5-q8; \
  model="$(find "${home}" -type f -name '*.gguf' | head -n 1)"; \
  [ -n "${model}" ] || { echo 'The model install wrote no model file.' >&2; exit 1; }; \
  echo "${THREADNOTE_MODEL_SHA256}  ${model}" | sha256sum -c -; \
  rm -rf "${home}"

FROM debian:bookworm-slim AS runtime
ARG THREADNOTE_VERSION
# The GitHub App of the server commits: its slug, and the user ID of its bot account.
ARG THREADNOTE_GIT_APP_SLUG
ARG THREADNOTE_GIT_APP_ID
LABEL org.opencontainers.image.title="threadnote-team-memory" \
  org.opencontainers.image.version="${THREADNOTE_VERSION}"
RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates git openssh-client \
  && rm -rf /var/lib/apt/lists/* \
  && groupadd --system --gid 10001 threadnote \
  && useradd --system --uid 10001 --gid threadnote --home-dir /var/lib/threadnote --shell /usr/sbin/nologin threadnote \
  && mkdir -p /var/lib/threadnote /etc/threadnote/team-memory \
  && chown threadnote:threadnote /var/lib/threadnote
COPY --from=release /opt/threadnote /opt/threadnote
COPY --chmod=0755 deploy/team-memory/git-credential-token-file /usr/local/bin/git-credential-token-file
COPY --chmod=0644 deploy/team-memory/gitconfig /etc/gitconfig
RUN set -eu; \
  printf '%s' "${THREADNOTE_GIT_APP_SLUG:-}" | grep -Eq '^[a-z0-9][a-z0-9-]*$' \
    || { echo 'Set --build-arg THREADNOTE_GIT_APP_SLUG to the GitHub App slug.' >&2; exit 1; }; \
  printf '%s' "${THREADNOTE_GIT_APP_ID:-}" | grep -Eq '^[0-9]+$' \
    || { echo 'Set --build-arg THREADNOTE_GIT_APP_ID to the bot user ID of the GitHub App.' >&2; exit 1; }; \
  sed -i -e "s/<APP_SLUG>/${THREADNOTE_GIT_APP_SLUG}/g" -e "s/<APP_ID>/${THREADNOTE_GIT_APP_ID}/g" /etc/gitconfig; \
  if grep -Fq '<APP_' /etc/gitconfig; then echo 'The Git config keeps a placeholder.' >&2; exit 1; fi
RUN ln -s /opt/threadnote/threadnote /usr/local/bin/threadnote
# The data home is the writer volume. The config, the bearer token, and the Git token are mounted files.
ENV THREADNOTE_HOME=/var/lib/threadnote \
  THREADNOTE_ACCOUNT=local \
  THREADNOTE_USER=team-memory \
  THREADNOTE_GIT_TOKEN_FILE=/var/run/secrets/threadnote/git-token/token \
  GIT_TERMINAL_PROMPT=0
USER 10001:10001
WORKDIR /var/lib/threadnote
EXPOSE 8080
ENTRYPOINT ["/usr/local/bin/threadnote"]
CMD ["serve", "--http", "--role", "all", "--config", "/etc/threadnote/team-memory/config.json", "--host", "0.0.0.0", "--port", "8080"]
