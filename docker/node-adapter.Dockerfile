# One Node.js adapter: its unmodified dependencies and its bundled entry points.
ARG BASE
FROM ${BASE}
COPY node_modules ./node_modules
COPY package.json ./
COPY dist ./dist
# For SDKs that want a build step of their own, such as Temporal's workflow bundle.
RUN if [ -f dist/prepare.js ]; then node dist/prepare.js; fi
