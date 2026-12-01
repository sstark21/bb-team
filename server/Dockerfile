FROM oven/bun:1.4.4-alpine
WORKDIR /app
COPY package.json ./
COPY src ./src
ENV PORT=8787 TEAM_DATA_DIR=/data TEAM_BACKUP_DIR=/backups
USER bun
EXPOSE 8787
HEALTHCHECK --interval=30s --timeout=5s CMD wget -qO- http://127.0.0.1:8787/healthz >/dev/null || exit 1
CMD ["bun", "src/main.ts"]
