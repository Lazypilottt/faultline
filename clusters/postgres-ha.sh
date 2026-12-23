#!/bin/bash
# Entrypoint of both nodes in the failover topology. A node joins as a standby if
# the other one is a primary. Otherwise it starts as a primary itself.
set -euo pipefail
export PGPASSWORD=$POSTGRES_PASSWORD
peer() { psql -h "$PEER" -U postgres -Atqc "$1" 2>/dev/null; }

if [ "${WAIT_FOR_PEER:-}" = yes ] || [ -s "$PGDATA/PG_VERSION" ]; then
  for _ in $(seq 60); do
    [ "$(peer 'select pg_is_in_recovery()')" = f ] && break
    # On its first start, the second node always waits for the first one.
    [ -s "$PGDATA/PG_VERSION" ] && [ "$SECONDS" -gt 5 ] && break
    sleep 0.5
  done
fi

if [ "$(peer 'select pg_is_in_recovery()')" = f ]; then
  # Start over from a copy. A failed primary can hold commits that the new one never saw.
  find "$PGDATA" -mindepth 1 -delete
  pg_basebackup -h "$PEER" -U postgres -D "$PGDATA" -R -X stream --checkpoint=fast
  chown -R postgres:postgres "$PGDATA"
  chmod 700 "$PGDATA"
  # Acknowledged commits must survive a failover, so the primary waits for this
  # node from now on. It could not commit anything if that were set too early.
  (
    until peer "select 1 from pg_stat_replication where state = 'streaming'" | grep -q 1; do sleep 0.2; done
    peer "alter system set synchronous_standby_names = '*'"
    peer 'select pg_reload_conf()'
  ) >/dev/null &
fi
exec docker-entrypoint.sh "$@"
