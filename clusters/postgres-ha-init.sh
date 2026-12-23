#!/bin/sh
# Let the other node stream. The default rules only cover ordinary connections.
echo 'host replication all all scram-sha-256' >>"$PGDATA/pg_hba.conf"
