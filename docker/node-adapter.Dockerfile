# One Node.js adapter: its unmodified dependencies and its bundled entry points.
ARG BASE
FROM ${BASE}
COPY node_modules ./node_modules
COPY package.json ./
COPY dist ./dist
