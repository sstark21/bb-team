# Build context is the repository root (deploy/compose.yml): the server shares
# plugin/lib/protocol.ts with the bb plugin.
FROM oven/bun:1.4.4-alpine
WORKDIR /app
COPY server/package.json server/bun.lock ./
RUN bun install --production --frozen-lockfile
COPY server/src ./server/src
COPY plugin/lib/protocol.ts ./plugin/lib/protocol.ts
# its version is the one members update to (server info: pluginVersion)
COPY plugin/package.json ./plugin/package.json
# the plugin's sources plus its production dependencies (zod), served to members at
# GET /api/plugin.tar.gz (.dockerignore drops node_modules and dist). bb plugin install
# does not install dependencies of a path install, so they ship in the archive.
COPY plugin /tmp/pkg/plugin
RUN cd /tmp/pkg/plugin && bun install --production --frozen-lockfile --backend=copyfile \
 && test -f node_modules/zod/package.json \
 && tar -czf /app/team-plugin.tar.gz -C /tmp/pkg plugin && rm -rf /tmp/pkg
ENV PORT=8787 TEAM_DATA_DIR=/data TEAM_BACKUP_DIR=/backups
USER bun
EXPOSE 8787
HEALTHCHECK --interval=30s --timeout=5s CMD wget -qO- http://127.0.0.1:8787/healthz >/dev/null || exit 1
CMD ["bun", "server/src/main.ts"]
