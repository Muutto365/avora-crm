ARG POSTGRES_VERSION=15
ARG SPILO_VERSION=3.2-p1

# Spilo as published, without the extra FDW extensions this file used to add.
# supabase wrappers 0.2.0's prebuilt .deb links libssl.so.1.1/libcrypto.so.1.1,
# which Spilo 3.2 (Ubuntu 22.04, OpenSSL 3.0) does not ship, so the image built
# end-of-life OpenSSL 1.1.1 from an unpinned branch and copied it into /usr/lib.
# The server only creates postgres_fdw/wrappers/mysql_fdw when IS_FDW_ENABLED is
# true (twenty-server src/database/scripts/setup-db.ts), and the remote tables
# that used them were dropped (migration 1767812158000-remoteRemoteTables), so
# the image ships neither wrappers nor mysql_fdw. postgres_fdw is part of
# Postgres contrib and stays available.
FROM ghcr.io/zalando/spilo-${POSTGRES_VERSION}:${SPILO_VERSION}

# Ubuntu's current OpenSSL 3.0 security updates, newer than the Spilo release.
# Only libssl3/openssl: a full upgrade also upgrades libc and locales, which
# drops Spilo's generated locales (initdb then fails on en_US.UTF-8) and would
# change collation under existing data. Ubuntu's sources only: sources.list.d
# holds Spilo's apt.postgresql.org entry, and Postgres stays as Spilo ships it.
RUN apt-get -o Dir::Etc::SourceParts=/dev/null update \
    && apt-get -o Dir::Etc::SourceParts=/dev/null install -y --only-upgrade --no-install-recommends \
        libssl3 openssl \
    && rm -rf /var/lib/apt/lists/*

# Spilo runs as its postgres user (uid 101). The data directory exists in the
# image owned by postgres, so a fresh Docker volume mounted there is writable;
# on Kubernetes give the pod fsGroup 103 (Spilo's postgres group) for new PVCs.
RUN install -d -o postgres -g postgres -m 0700 /home/postgres/pgdata
USER 101
