# The demo from compose.yaml: the made-up shop and Unwind's web page.
FROM node:24-slim@sha256:57701ab7c5e907b8a28c043c4ae5dad66156fc2016bc05602f07d688cf2c0202 AS build
WORKDIR /app
# Installed before the source is copied, so that a changed source file doesn't install everything again.
COPY package.json package-lock.json ./
COPY packages/core/package.json packages/core/
COPY packages/ai/package.json packages/ai/
COPY packages/web/package.json packages/web/
COPY packages/server/package.json packages/server/
COPY packages/cli/package.json packages/cli/
COPY demo/package.json demo/
RUN npm ci --no-audit --no-fund
COPY . .
RUN npm run build && npm prune --omit=dev --no-audit --no-fund

FROM node:24-slim@sha256:57701ab7c5e907b8a28c043c4ae5dad66156fc2016bc05602f07d688cf2c0202
ENV NODE_ENV=production
WORKDIR /app
COPY --from=build /app ./
USER node
