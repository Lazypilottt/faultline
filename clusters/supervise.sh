#!/bin/sh
# PID 1 of every server and database that a fault may take down. When the nemesis
# stops the process, the container stays, and with it the address and the name.
# Clients then get "connection refused", as they do from a host whose database is
# restarting. If the container itself stopped, Docker would remove its name, and
# clients would see a DNS error that hardly any real restart causes.
down=/tmp/faultline-down
trap 'kill -TERM "$child" 2>/dev/null; rm -f "$down"; ended=yes' TERM INT
while :; do
  "$@" &
  child=$!
  echo "$child" >/tmp/faultline-pid
  while kill -0 "$child" 2>/dev/null; do
    wait "$child"
    code=$?
  done
  # A process that ends by itself ends the container, as it would without this script.
  if [ -n "$ended" ] || [ ! -e "$down" ]; then exit "$code"; fi
  while [ -e "$down" ]; do sleep 0.05; done
  if [ -n "$ended" ]; then exit "$code"; fi
done
