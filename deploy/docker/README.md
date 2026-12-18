# Dockerfiles

Shared Docker images used by all deployment targets (docker-compose, k8s, Fargate).

## Images

| Dockerfile             | Base                                                    | Purpose                                                |
| ---------------------- | ------------------------------------------------------- | ------------------------------------------------------ |
| `backend.Dockerfile`   | `oven/bun:1.4.4`                                        | Bun API server, runtime dependencies only              |
| `frontend.Dockerfile`  | `oven/bun:1.4.4` → `nginxinc/nginx-unprivileged:alpine` | Vite SPA build, served by nginx with COEP/COOP headers |
| `postgres.Dockerfile`  | `postgres:18-alpine`                                    | PostgreSQL with PowerSync replication role init        |
| `keycloak.Dockerfile`  | `quay.io/keycloak/keycloak:26.8`                        | Keycloak with enterprise realm auto-import             |
| `powersync.Dockerfile` | `journeyapps/powersync-service:1.28.0`                  | PowerSync with Sync Streams config                     |
| `marketing.Dockerfile` | `oven/bun:1.4.4` → `nginxinc/nginx-unprivileged:alpine` | Astro site (marketing, blog, docs), served by nginx    |

## Building

All Dockerfiles use the **repo root** as build context:

```bash
# From repo root:
docker build -f deploy/docker/backend.Dockerfile -t thunderbolt-backend .
docker build -f deploy/docker/frontend.Dockerfile -t thunderbolt-frontend .
docker build -f deploy/docker/postgres.Dockerfile -t thunderbolt-postgres .
docker build -f deploy/docker/keycloak.Dockerfile -t thunderbolt-keycloak .
docker build -f deploy/docker/powersync.Dockerfile -t thunderbolt-powersync .
docker build -f deploy/docker/marketing.Dockerfile -t thunderbolt-marketing .
```

## Frontend Build Args

The frontend Dockerfile accepts build args baked into the static bundle:

| Arg                          | Default | Purpose                                                    |
| ---------------------------- | ------- | ---------------------------------------------------------- |
| `VITE_THUNDERBOLT_CLOUD_URL` | `/v1`   | Backend API URL (relative, proxied by nginx or ALB)        |
| `VITE_AUTH_MODE`             | `sso`   | Auth mode (`sso` for enterprise SSO, omit for email codes) |

## Backend Entrypoint

`backend-entrypoint.sh` waits for Postgres, then starts the Elysia server with `bun run src/index.ts`. The server applies pending migrations itself before it accepts traffic (`runMigrations` in `backend/src/db/client.ts`), so the image ships without `drizzle-kit` or other dev dependencies.

The backend runs **interpreted** (not compiled) because Pino's worker thread transport is incompatible with `bun build --compile`.

With the argument `admin` (`command: admin` in Compose, `args: [admin]` in Kubernetes, `command: ['admin']` on ECS) the entrypoint waits for Postgres and starts the admin server with `bun run src/admin-server.ts` instead. It skips the database preparation and never reaches `POSTGRES_ADMIN_URL`: only the public API prepares the database and migrates it. The admin server waits up to 5 minutes for the latest migration, then exits. `public`, the default, starts the API; any other argument fails with exit code 64.

## Admin Server

| Variable        | Set on       | Default     | Purpose                                                                                                                                 |
| --------------- | ------------ | ----------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| `ADMIN_PORT`    | Admin server | `8001`      | Port the admin server listens on. In Compose it is the host port; the container always listens on 8001.                                 |
| `ADMIN_BIND`    | Compose only | `127.0.0.1` | Host interface the admin port is published on. Keep it private: a VPN address, never a public one.                                      |
| `ADMIN_API_URL` | Backend      | unset       | The admin server's URL in admins' browsers, ending in `/v1`, served in `/v1/config`. Compose defaults it to `http://localhost:8001/v1`. |
| `TRUSTED_PROXY` | Admin server | `""`        | Its own proxy trust, never the API's. Compose pins it empty, since admins reach the published port directly.                            |

The admin server otherwise reads the backend's environment, unchanged: the same `DATABASE_URL`, `BETTER_AUTH_SECRET`, `SECRETS_ENCRYPTION_KEY`, `SECRETS_DECRYPTION_KEYS` (set on both while rotating), `BETTER_AUTH_URL` and `CORS_ORIGINS` (which must hold the app's origin). [Admin server](../../docs/self-hosting/configuration.md#admin-server) has the rules for `ADMIN_API_URL`.

## Files

```
docker/
  backend.Dockerfile
  backend-entrypoint.sh
  frontend.Dockerfile
  postgres.Dockerfile
  keycloak.Dockerfile
  powersync.Dockerfile
  marketing.Dockerfile
  postgres-init/
    01-powersync.sh       # Creates replication role, publication, and powersync_storage DB for PowerSync
```
