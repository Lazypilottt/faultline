#!/bin/sh
# Builds the Hatchet server images from the source of a release, for machines
# that cannot pull from ghcr.io. Needs git, Go and Docker. Afterwards run with
#   export FAULTLINE_HATCHET_IMAGES=faultline-local
set -eu
version=v0.126.5
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
git clone -q --depth 1 --branch "$version" https://github.com/hatchet-dev/hatchet "$work/src"
for name in hatchet-engine hatchet-api hatchet-admin hatchet-migrate; do
  mkdir -p "$work/$name"
  (cd "$work/src" && CGO_ENABLED=0 go build -ldflags="-w -s -X main.Version=$version" -o "$work/$name/$name" "./cmd/$name")
  printf 'FROM alpine:3.20\nCOPY %s /hatchet/%s\nWORKDIR /hatchet\nCMD ["/hatchet/%s"]\n' "$name" "$name" "$name" >"$work/$name/Dockerfile"
  docker build -q -t "faultline-local/$name:$version" "$work/$name"
done
