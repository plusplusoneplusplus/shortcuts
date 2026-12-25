# The CoC server image without Node, from a server archive
# (scripts/build-server-archive.mjs). It is to replace the image of ../Dockerfile;
# until then the server-archive job of release.yml only builds and tries it.
#
#   docker build -f docker/server.Dockerfile --build-context archive=<folder of the archive> docker
#
# Debian 12, as the archive's programs are built there.
FROM debian:bookworm-slim AS unpacked
COPY --from=archive coc-server-*.tar.gz /archive.tar.gz
RUN mkdir /coc && tar -xzf /archive.tar.gz -C /coc --strip-components=1

FROM debian:bookworm-slim
ARG TARGETARCH
# tini reaps orphaned provider/tool processes; openssh-client for git over SSH.
RUN apt-get update \
 && apt-get install -y --no-install-recommends git ca-certificates openssh-client tini curl \
 && rm -rf /var/lib/apt/lists/*
# GitHub CLI, the same as in ../Dockerfile.
ARG GH_VERSION=2.97.0
ARG GH_SHA256_AMD64=a2c9b8497e1f85b1ad0dfcb78b5a622e098801b8e461e459e88e1ee12f018112
ARG GH_SHA256_ARM64=73ea440ecad9c9e284429997ee6f93577bc6f7bc6fba357ef62c53ad8fb641a5
RUN set -eu; \
    case "${TARGETARCH}" in \
      amd64) sha="${GH_SHA256_AMD64}" ;; \
      arm64) sha="${GH_SHA256_ARM64}" ;; \
      *) echo "unsupported TARGETARCH: ${TARGETARCH}" >&2; exit 1 ;; \
    esac; \
    tarball="gh_${GH_VERSION}_linux_${TARGETARCH}.tar.gz"; \
    curl -fsSLo "/tmp/${tarball}" "https://github.com/cli/cli/releases/download/v${GH_VERSION}/${tarball}"; \
    echo "${sha}  /tmp/${tarball}" | sha256sum -c -; \
    tar -xzf "/tmp/${tarball}" -C /usr/local --strip-components=1 "gh_${GH_VERSION}_linux_${TARGETARCH}/bin/gh"; \
    rm -f "/tmp/${tarball}"; \
    gh --version
COPY --from=unpacked /coc /opt/coc
COPY entrypoint.sh /usr/local/bin/coc-entrypoint
# The ids and the folders of ../Dockerfile's user, so that its volumes stay readable.
RUN ln -s /opt/coc/coc /usr/local/bin/coc \
 && chmod +x /usr/local/bin/coc-entrypoint \
 && groupadd --gid 1000 coc && useradd --uid 1000 --gid coc --home-dir /data --no-create-home --shell /bin/bash coc \
 && mkdir -p /data /work && chown coc:coc /data /work
USER coc
ENV HOME=/data
VOLUME ["/data"]
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 \
  CMD curl -fsS -o /dev/null "http://127.0.0.1:${COC_PORT:-4000}/api/health"
ENTRYPOINT ["tini","--","coc-entrypoint"]
CMD ["--host","127.0.0.1","--port","4000","--data-dir","/data/.coc"]
