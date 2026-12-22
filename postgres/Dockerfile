FROM postgres:17-bookworm

ARG TARGETARCH
ARG WALG_VERSION=v3.0.10
ARG WALG_SHA256_AMD64=ef16ca5fc079feab65c79cfdb75d80ce0d84622a3ab25b1fd2c8a3b9f1e0d9e5
ARG WALG_SHA256_ARM64=b137200f2adef0787ac5b460d0c2be56be0284811bbb42f5f8819daa82058223

RUN set -eux; \
    apt-get update; \
    apt-get install -y --no-install-recommends ca-certificates curl tini; \
    # curl stays: the entrypoint reports health with it.
    case "${TARGETARCH:-amd64}" in \
      amd64) arch=amd64; sha="$WALG_SHA256_AMD64" ;; \
      arm64) arch=aarch64; sha="$WALG_SHA256_ARM64" ;; \
      *) echo "unsupported arch: $TARGETARCH" >&2; exit 1 ;; \
    esac; \
    curl -fsSL -o /usr/local/bin/wal-g \
      "https://github.com/wal-g/wal-g/releases/download/${WALG_VERSION}/wal-g-pg-22.04-${arch}"; \
    echo "${sha}  /usr/local/bin/wal-g" | sha256sum -c -; \
    chmod 0755 /usr/local/bin/wal-g; \
    rm -rf /var/lib/apt/lists/*

COPY entrypoint.sh /usr/local/bin/entrypoint.sh
COPY birdhaus.conf pg_hba.conf /etc/birdhaus/

ENV PGDATA=/var/lib/postgresql/data
EXPOSE 5432

# The container starts as root: the entrypoint prepares PGDATA and then runs
# every Postgres and WAL-G process as the postgres user.
ENTRYPOINT ["/usr/bin/tini", "--", "/usr/local/bin/entrypoint.sh"]
