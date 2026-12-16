# This Source Code Form is subject to the terms of the Mozilla Public
# License, v. 2.0. If a copy of the MPL was not distributed with this
# file, You can obtain one at http://mozilla.org/MPL/2.0/.

# The admin server for Render, reachable only over Tailscale. Build context: the repo root.
#
# The steps up to the entrypoint are deploy/docker/backend.Dockerfile's, so the
# worker builds from the same commit as the public API and never runs code
# against a schema it doesn't know (backend-image.test.ts keeps them in step).
FROM oven/bun:1.4.4

RUN apt-get update && apt-get upgrade -y && rm -rf /var/lib/apt/lists/*

WORKDIR /app/backend

COPY --chown=1000:1000 backend/package.json backend/bun.lock ./
COPY scripts/prune-unreachable-deps.ts /tmp/
RUN bun install --frozen-lockfile --production \
  && bun /tmp/prune-unreachable-deps.ts \
  && rm -rf /tmp/prune-unreachable-deps.ts /root/.bun/install/cache \
  && chown 1000:1000 /app/backend

COPY --chown=1000:1000 backend/src ./src
COPY --chown=1000:1000 backend/tsconfig.json ./
COPY --chown=1000:1000 backend/drizzle ./drizzle
COPY --chown=1000:1000 shared /app/shared

COPY --chmod=755 --chown=1000:1000 deploy/docker/backend-entrypoint.sh ./entrypoint.sh

# Tailscale's static build. Bump the version and both checksums together; the
# checksums are published beside each tarball (`<tarball>.sha256`).
# BuildKit sets TARGETARCH; a builder that doesn't gets amd64, Render's platform.
ARG TARGETARCH
RUN set -eu; \
  version=1.106.3; \
  arch="${TARGETARCH:-amd64}"; \
  case "$arch" in \
    amd64) sum=ac5448a454988d2463aca4676ba90a930d4c810169c1fd691c20c046692435e2 ;; \
    arm64) sum=d02e91069fcb8cb6031cfc00d406db240905adc2f89d5937bd6a5d402ef4f2cb ;; \
    *) echo "No Tailscale checksum pinned for $arch" >&2; exit 1 ;; \
  esac; \
  name="tailscale_${version}_${arch}"; \
  URL="https://pkgs.tailscale.com/stable/$name.tgz" bun -e \
    "const r = await fetch(process.env.URL); if (!r.ok) throw new Error(r.statusText); await Bun.write('/tmp/tailscale.tgz', r)"; \
  echo "$sum  /tmp/tailscale.tgz" | sha256sum -c -; \
  tar -xzf /tmp/tailscale.tgz -C /tmp; \
  install -m 755 "/tmp/$name/tailscale" "/tmp/$name/tailscaled" /usr/local/bin/; \
  rm -rf /tmp/tailscale.tgz "/tmp/$name"

COPY --chmod=755 deploy/render/admin-tailscale/run.sh /usr/local/bin/admin-tailscale

ENV NODE_ENV=production

USER 1000

ENTRYPOINT ["/usr/local/bin/admin-tailscale"]
