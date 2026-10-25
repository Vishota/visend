# visend-server
# visend is a fast cross-platform tool way to send anything to telegram.
# Author: vishota - https://github.com/vishota/visend
#
# Multi-stage build: compile TS, ship a minimal runtime image.
# Base image pinned by digest for reproducible builds; bump deliberately.
FROM node:24-alpine3.24@sha256:06d7adf3e0ef61a13f1d28682726366f97a15aa1888c934d3ecec86c33918b53 AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY tsconfig.json ./
COPY src ./src
RUN npm run build

FROM node:24-alpine3.24@sha256:06d7adf3e0ef61a13f1d28682726366f97a15aa1888c934d3ecec86c33918b53
LABEL org.opencontainers.image.title="visend-server" \
      org.opencontainers.image.description="visend - a fast cross-platform tool to send anything to Telegram (shared server component)" \
      org.opencontainers.image.authors="vishota" \
      org.opencontainers.image.url="https://github.com/vishota/visend#readme" \
      org.opencontainers.image.source="https://github.com/vishota/visend" \
      org.opencontainers.image.licenses="MIT"
WORKDIR /app
ENV NODE_ENV=production
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund && npm cache clean --force
COPY --from=build /app/dist ./dist
# Writable home for the revocation list (REVOCATION_FILE default below).
RUN mkdir -p /app/data && chown node:node /app/data

# Run as the unprivileged node user.
USER node
EXPOSE 8080
# Shell form (not exec) so $PORT is expanded at runtime; start-period covers
# the startup getMe + deleteWebhook + setMyCommands round-trips.
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 \
  CMD wget -qO- "http://127.0.0.1:${PORT:-8080}/status" >/dev/null 2>&1 || exit 1

CMD ["node", "dist/index.js"]
