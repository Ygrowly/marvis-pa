ARG NODE_IMAGE=node:24.22.3-bookworm-slim

FROM ${NODE_IMAGE} AS build
ENV PNPM_HOME=/pnpm
ENV PATH=$PNPM_HOME:$PATH
ENV COREPACK_ENABLE_DOWNLOAD_PROMPT=0
RUN corepack enable && corepack prepare pnpm@11.5.2 --activate
WORKDIR /app

# Install from manifests first so source edits do not invalidate the store layer.
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY apps/gateway/package.json apps/gateway/
COPY apps/cli/package.json apps/cli/
COPY apps/web/package.json apps/web/
COPY packages/shared/package.json packages/shared/
COPY plugins/budget-guard/package.json plugins/budget-guard/
COPY plugins/marvis-tools/package.json plugins/marvis-tools/
COPY plugins/memory-inject/package.json plugins/memory-inject/
RUN pnpm install --frozen-lockfile

COPY . .
RUN pnpm build

# The dsh profile is a separate pnpm project. Its @marvis links resolve to the
# image copy of the plugins; the entrypoint seeds only the profile config into
# /data and symlinks this node_modules, so deps stay on the image layer.
COPY docker/dsh-profile /opt/dsh-profile
RUN pnpm --dir /opt/dsh-profile install --no-frozen-lockfile

FROM ${NODE_IMAGE} AS runtime
ENV NODE_ENV=production
WORKDIR /app

COPY --from=build /app /app
COPY --from=build /opt/dsh-profile /opt/dsh-profile
COPY docker/entrypoint.sh /usr/local/bin/marvis-entrypoint
RUN chmod +x /usr/local/bin/marvis-entrypoint \
  && mkdir -p /data /workspace \
  && chown -R node:node /data /workspace

USER node
EXPOSE 8787
STOPSIGNAL SIGTERM

HEALTHCHECK --interval=30s --timeout=5s --start-period=90s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:8787/api/v1/health').then((r) => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

ENTRYPOINT ["/usr/local/bin/marvis-entrypoint"]
