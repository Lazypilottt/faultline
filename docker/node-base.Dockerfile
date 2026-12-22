# Base image for every Node.js adapter: Node plus the tools the nemesis runs
# inside the container (iptables, kill/ps, libfaketime).
FROM node:22-bookworm-slim AS node

FROM ubuntu:24.04
COPY setup.sh /usr/local/sbin/faultline-setup
RUN --mount=type=secret,id=ca sh /usr/local/sbin/faultline-setup iptables faketime procps ca-certificates
COPY --from=node /usr/local/bin/node /usr/local/bin/node
WORKDIR /app
