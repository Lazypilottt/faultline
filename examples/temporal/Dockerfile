FROM node:22-bookworm-slim
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund
COPY *.js ./
# Done here, so that a worker that restarts is back at once.
RUN node bundle.js
CMD ["node", "worker.js"]
