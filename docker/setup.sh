#!/bin/sh
# Installs what the nemesis needs inside a container: iptables, libfaketime, ps.
# If a build secret called "ca" is present, packages are fetched over HTTPS using
# that CA bundle. This is for networks behind a TLS-inspecting proxy.
set -eu
if [ -f /run/secrets/ca ]; then
  install -m 644 /run/secrets/ca /tmp/build-ca.crt
  sed -i 's,http://,https://,' /etc/apt/sources.list.d/ubuntu.sources
  echo 'Acquire::https::CaInfo "/tmp/build-ca.crt";' > /etc/apt/apt.conf.d/99build-ca
fi
apt-get update -q
apt-get install -yq --no-install-recommends "$@"
if [ -f /run/secrets/ca ]; then
  sed -i 's,https://,http://,' /etc/apt/sources.list.d/ubuntu.sources
  rm -f /tmp/build-ca.crt /etc/apt/apt.conf.d/99build-ca
fi
rm -rf /var/lib/apt/lists/*
