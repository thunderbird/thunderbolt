# Stage 1: Build frontend static files
# Pinned to CI's Bun (see ci.yml `bun-version`) so the deploy build runs the
# same validated runtime. Bun implements the node:fs globSync API that
# @lingui/cli/api needs (Node >=22.19 equivalent), verified by building this
# image; bump this tag and CI together.
#
# --platform=$BUILDPLATFORM: this stage only produces a platform-independent
# static bundle (HTML/CSS/JS), so it runs natively on the build host instead
# of under QEMU emulation for the target platform — faster, and sidesteps any
# arch-specific quirks in bun's/rollup's native build tooling. Only the final
# nginx stage below is built per target platform.
FROM --platform=$BUILDPLATFORM oven/bun:1.4.4 AS build

WORKDIR /app

# Install deps first for layer caching
COPY package.json bun.lock ./
COPY shared ./shared
RUN bun install --frozen-lockfile

# Copy frontend source. admin/ is the lazy-loaded admin screens (src/lib/admin-module.ts).
COPY src ./src
COPY admin ./admin
COPY public ./public
COPY index.html webview-recovery.html ./
# The About Thunderbolt skill bundles the FAQ (src/about-thunderbolt/manual.ts).
COPY docs/faq.md ./docs/
# lingui.config.ts is load-bearing: @lingui/vite-plugin resolves it at build
# time to locate and compile the .po catalogs (THU-806).
COPY vite.config.ts lingui.config.ts tsconfig.json tsconfig.node.json ./
# Helpers imported by vite.config.ts must be present even when only used in dev.
COPY scripts/copy-powersync-assets.ts scripts/webkit-compat.ts scripts/tinfoil-search-relay.ts scripts/exa-relay.ts scripts/office-sandbox-script.ts scripts/strip-dangling-source-maps.ts scripts/e2e-source-modules.ts ./scripts/
COPY components.json ./
COPY .storybook ./.storybook

# Build args — baked into the static bundle at build time
ARG VITE_THUNDERBOLT_CLOUD_URL="/v1"
ARG VITE_AUTH_MODE="sso"
# Organizational key escrow: the hybrid public key printed by
# scripts/org-escrow-keygen.ts. Empty = no escrow (the default). It must be baked
# in HERE, not set at runtime: the client wraps the account key to it during
# setup, so the value has to exist in the static bundle before
# ORG_ESCROW_ENABLED is switched on server-side — see
# docs/self-hosting/configuration.md#organizational-key-escrow.
ARG VITE_ORG_ESCROW_PUBLIC_KEY=""
ENV VITE_THUNDERBOLT_CLOUD_URL=$VITE_THUNDERBOLT_CLOUD_URL
ENV VITE_AUTH_MODE=$VITE_AUTH_MODE
ENV VITE_ORG_ESCROW_PUBLIC_KEY=$VITE_ORG_ESCROW_PUBLIC_KEY

RUN bunx vite build && \
    find dist -name '*.map' -delete

# Stage 2: Serve with nginx
FROM nginxinc/nginx-unprivileged:alpine

# The base image can lag Alpine's security fixes; take them at build time (nightly-images.yml rebuilds daily).
USER root
RUN apk upgrade --no-cache

# Backend upstream — resolved at container start via the official nginx
# image's `envsubst` entrypoint over /etc/nginx/templates/*.template.
# Override at runtime (e.g. k8s) by setting THUNDERBOLT_BACKEND_HOST /
# THUNDERBOLT_BACKEND_PORT.
#
# Namespaced with `THUNDERBOLT_` to dodge Kubernetes' auto-injected
# `<SERVICE>_PORT` env vars: a Service named `backend` injects
# `BACKEND_PORT=tcp://10.x.y.z:8000` into every pod, which would override
# any `BACKEND_PORT=8000` default we set here and break envsubst.
ENV THUNDERBOLT_BACKEND_HOST=backend
ENV THUNDERBOLT_BACKEND_PORT=8000
# The nginx entrypoint reads /etc/resolv.conf before rendering templates, covering
# Docker's embedded DNS, Kubernetes cluster DNS, and other container runtimes.
ENV NGINX_ENTRYPOINT_LOCAL_RESOLVERS=1

COPY deploy/config/nginx.conf.template /etc/nginx/templates/default.conf.template
COPY deploy/config/security-headers.conf /etc/nginx/snippets/security-headers.conf
COPY --from=build /app/dist /usr/share/nginx/html

# Keep the final-stage user explicit for Semgrep's container check.
USER nginx

EXPOSE 8080

CMD ["nginx", "-g", "daemon off;"]
