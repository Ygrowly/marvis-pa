#!/bin/sh
set -eu

: "${DSH_HOME:=/data/dsh}"
: "${MARVIS_DATA_DIR:=/data}"
: "${MARVIS_WORKSPACE:=/workspace}"

if [ "${AUTH_MODE:-local}" = "password" ]; then
  : "${AUTH_SECRET:?AUTH_SECRET is required for AUTH_MODE=password}"
  : "${AUTH_PASSWORD_HASH:?AUTH_PASSWORD_HASH is required for AUTH_MODE=password}"
fi

mkdir -p "$MARVIS_DATA_DIR" "$DSH_HOME" "$MARVIS_WORKSPACE"

# A fresh DSH_HOME has no provider profile, so seed it from the image once.
# Copy only the config: node_modules is a large tree, and copying it through the
# bind mount is slow and would go stale after an image upgrade.
PROFILE_DIR="$DSH_HOME/profiles/sdk-minimal"
if [ ! -f "$PROFILE_DIR/package.json" ]; then
  echo "marvis: initializing dsh profile at $PROFILE_DIR"
  mkdir -p "$PROFILE_DIR"
  for file in package.json pnpm-workspace.yaml cordis.yml cordis.patch.yml; do
    cp "/opt/dsh-profile/$file" "$PROFILE_DIR/$file"
  done
fi
if [ ! -e "$PROFILE_DIR/node_modules" ]; then
  ln -s /opt/dsh-profile/node_modules "$PROFILE_DIR/node_modules"
fi

exec node --import tsx apps/gateway/src/index.ts
