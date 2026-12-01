# Build context is the repository root (deploy/compose.yml): the server shares
# plugin/lib/protocol.ts with the bb plugin.
FROM oven/bun:1.4.4-alpine
WORKDIR /app
COPY server/package.json server/bun.lock ./
RUN bun install --production --frozen-lockfile
COPY server/src ./server/src
COPY plugin/lib/protocol.ts ./plugin/lib/protocol.ts
ENV PORT=8787 TEAM_DATA_DIR=/data TEAM_BACKUP_DIR=/backups
USER bun
EXPOSE 8787
HEALTHCHECK --interval=30s --timeout=5s CMD wget -qO- http://127.0.0.1:8787/healthz >/dev/null || exit 1
CMD ["bun", "server/src/main.ts"]
