# Production

How the hosted service at `app.thunderbolt.io` is set up, how to roll it back, and how fixes reach it. It all runs on Render; the services are defined only in the Render dashboard, not in this repository, so update this page when a setting changes there. Who runs releases is in [Release owner](release-owner.md), and how releases are built is in [RELEASE.md](../../../RELEASE.md).

Recorded Dec 7, 2026. Settings live in the dashboard: environment variable names are listed here, never their values.

## Services

Everything runs in Render's Ohio (US East) region.

| Service                 | What it serves                                            | Built from                                                                                 | Deploys                      |
| ----------------------- | --------------------------------------------------------- | ------------------------------------------------------------------------------------------ | ---------------------------- |
| `thunderbolt-cloud`     | The API at `api.thunderbolt.io`                           | The repo, `main`, root `backend`, on Render's Node runtime                                 | On every merge to `main`     |
| `thunderbolt`           | The web app at `app.thunderbolt.io`                       | The repo, `main`, repo root, published from `dist`                                         | On every merge to `main`     |
| `thunderbolt-marketing` | The website at `thunderbolt.io` (apex redirects to `www`) | The repo, `main`, root `web`, published from `web/dist`                                    | On merges that change `web/` |
| `powersync`             | Sync                                                      | The image `ghcr.io/thunderbird/thunderbolt/thunderbolt-powersync`, pinned to a version tag | By hand only                 |
| `powersync-compact`     | Daily compaction of PowerSync storage                     | The same `thunderbolt-powersync` image and tag as `powersync`, as a Render cron job        | Daily at 08:00 UTC           |
| `thunderbolt-postgres`  | The database (Postgres 18)                                | Render managed Postgres                                                                    | n/a                          |

The admin server for the org admin screens is a separate Render service.

### `thunderbolt-cloud` (API)

- Build: `bun install; bun run build`, which compiles `./server`. Start: `bun run start`. There is no pre-deploy command.
- **Migrations run when the server starts.** `runMigrations` (`backend/src/index.ts`) applies pending Drizzle migrations to Postgres before the server takes traffic, unless `SKIP_MIGRATIONS=true`, which production doesn't set. A new release with a migration changes the schema the moment it starts.
- Logs stream to Better Stack.
- Environment, from the linked environment group `Production`: `ANTHROPIC_API_KEY`, `APP_URL`, `BETTER_AUTH_SECRET`, `BETTER_AUTH_URL`, `CORS_ORIGINS`, `DATABASE_DRIVER`, `DATABASE_URL`, `E2EE_ENABLED`, `EXA_API_KEY`, `FIREWORKS_API_KEY`, `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `MICROSOFT_CLIENT_ID`, `MICROSOFT_CLIENT_SECRET`, `MISTRAL_API_KEY`, `MONITORING_TOKEN`, `NODE_ENV`, `OTEL_EXPORTER_OTLP_ENDPOINT`, `OTEL_EXPORTER_OTLP_TOKEN`, `PASSKEY_ANDROID_ORIGINS`, `PASSKEY_ENABLED`, `POSTHOG_API_KEY`, `POSTHOG_HOST`, `POWERSYNC_JWT_KID`, `POWERSYNC_JWT_SECRET`, `POWERSYNC_TOKEN_EXPIRY_SECONDS`, `POWERSYNC_URL`, `RESEND_API_KEY`, `SECRETS_ENCRYPTION_KEY`, `THUNDERBOLT_INFERENCE_API_KEY`, `THUNDERBOLT_INFERENCE_URL`, `TRUSTED_ORIGINS`, `TRUSTED_PROXY`, `WAITLIST_AUTO_APPROVE_DOMAINS`, `WEB_CONCURRENCY`.
- Environment, set on the service itself: `ADMIN_API_URL`, `BOOTSTRAP_ADMIN_EMAILS`, `BUN_VERSION`, `CLI_DEVICE_REGISTRATION_ENABLED`, `CONFIDENTIAL_API_KEYS_ENABLED`, `DEBUG_TRANSCRIPT_INTAKE_ENABLED`, `DEBUG_TRANSCRIPT_UPSTREAM_KEY`, `DEBUG_TRANSCRIPT_UPSTREAM_URL`, the four `INFERENCE_QUOTA_*` limits, `MIN_APP_VERSION`, `RESEND_MONITORING_API_KEY`, `TINFOIL_API_KEY`, `TINFOIL_ENCLAVE_URL`.

What each setting does is in [Configuration](../../self-hosting/configuration.md); `backend/src/config/settings.ts` is the source of truth.

### `thunderbolt` (web app)

- Build: `bun install; NODE_OPTIONS="--max-old-space-size=4096" bun run build`.
- Environment: `BUN_VERSION`, and `VITE_THUNDERBOLT_CLOUD_SERVICE_URL`, the API the app talks to (`src/lib/constants.ts`).
- Rewrites, in this order: `/_tinfoil/search` and the eight `/_exa/*` paths to Tinfoil's web search and Exa's MCP and OAuth endpoints (the same-origin relays in [standalone mode](../architecture/standalone-mode.md), mirroring `deploy/config/nginx.conf.template`), then `/*` to `/index.html` last, so a reload on any route serves the app.
- Headers: `Cross-Origin-Embedder-Policy: require-corp` and `Cross-Origin-Opener-Policy: same-origin` on `/*`; `Cache-Control: max-age=0, must-revalidate, public` on `/index.html`; `Content-Type: application/json` on `/.well-known/apple-app-site-association`.

### `thunderbolt-marketing` (website)

- Build: `bun install && bun run build`.
- Environment: `PUBLIC_CONTACT_ENDPOINT`, the contact form's Cloudflare Worker ([contact worker](../../../web/contact-worker/README.md)); `GITHUB_TOKEN`, a read-only token for the build's release lookup (without it the lookup is anonymous and can be rate limited).
- **The download button follows a release only after the site rebuilds.** The site reads the latest GitHub release while it builds (see "Desktop download metadata" in `web/README.md`), and Render only rebuilds it for changes under `web/`. `release.yml` calls the site's Render deploy hook after every full release (the `RENDER_MARKETING_DEPLOY_HOOK` secret). If that job fails, run **Manual Deploy → Deploy latest commit** on the site.

### `powersync`

- Runs the published PowerSync image at a fixed tag. The sync rules are baked into the image, so the tag is what decides which sync rules production runs.
- **It changes only by hand:** edit the image tag in the service's settings, or use **Manual Deploy → Deploy latest reference**. Roll `beta-powersync` first and check sync on beta (see [Beta](#beta)), then roll this service. This is the manual roll in the two-PR rule for synced tables ([PR flow for adding tables](../architecture/powersync-account-devices.md#pr-flow-for-adding-tables)).
- Environment, from the linked environment group `powersync-env`, shared with `powersync-compact`: `PS_JWT_KEY_BASE64`, `PS_JWT_KID`, `PS_PG_URI`, `PS_STORAGE_URI`, `PS_SYNC_CONFIG_VERSION`.
- **`powersync-compact` compacts PowerSync's storage.** It is a cron job on the same image and tag as this service, Docker Command `compact`, schedule `0 8 * * *` UTC, linked to `powersync-env`. Roll its tag with the service.

### `thunderbolt-postgres`

- Postgres 18, plan `2c-8g` (2 CPU, 8 GB), 15 GB storage with autoscaling on.
- Point-in-time recovery and manual exports are on the database's **Recovery** page; restoring is under [Rolling back](#rolling-back). How far back recovery reaches, and when to take an extra export, is in the team's internal planning docs.
- Render schedules routine maintenance (up to 5 minutes unavailable) and emails reminders; it can be rescheduled within a window.

## Beta

A `Beta` environment sits beside production, also in Ohio. It is a production-like place to check a release before it reaches production. Its PowerSync is rolled by hand, like production's, and a PowerSync change goes to beta first. Beta recorded Dec 18, 2026.

| Service                     | What it serves                                                                 | Built from                                                                           | Deploys                  |
| --------------------------- | ------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------ | ------------------------ |
| `thunderbolt-beta-api`      | The beta API at `api-beta.thunderbolt.io`                                      | Same as `thunderbolt-cloud`                                                          | On every merge to `main` |
| `thunderbolt-beta`          | The beta web app at `beta.thunderbolt.io`                                      | Same as `thunderbolt`                                                                | On every merge to `main` |
| `beta-powersync`            | Beta sync                                                                      | The same `thunderbolt-powersync` image as production, pinned to the same version tag | By hand only             |
| `beta-powersync-compact`    | Daily compaction of beta PowerSync storage                                     | The same `thunderbolt-powersync` image and tag as `beta-powersync`, as a cron job    | Daily at 08:00 UTC       |
| `thunderbolt-beta-postgres` | The beta database, which also holds PowerSync's storage in a separate database | Render managed Postgres, with logical replication enabled                            | n/a                      |

- The beta API reads the linked environment group `Beta`. Its PowerSync variables are `POWERSYNC_URL`, `POWERSYNC_JWT_SECRET`, `POWERSYNC_JWT_KID` and `POWERSYNC_TOKEN_EXPIRY_SECONDS`.
- `beta-powersync` has the same variables as production's `powersync`, from the linked environment group `beta-powersync-env`: `PS_PG_URI`, `PS_STORAGE_URI`, `PS_JWT_KEY_BASE64`, `PS_JWT_KID` and `PS_SYNC_CONFIG_VERSION`.
- `beta-powersync-compact` is a cron job on the same image and tag as `beta-powersync`, Docker Command `compact`, schedule `0 8 * * *` UTC, linked to `beta-powersync-env`. Roll its tag with the service.
- Beta's PowerSync uses a dedicated replication user and a separate storage user and database, so rotating the default database credential never breaks sync.

## Rolling back

**The API or the web app.** Open the service in Render, go to **Events**, find the last good deploy, and use **Rollback** on it (or **Manual Deploy → Deploy a specific commit**). Then check:

- `https://api.thunderbolt.io/v1/health` answers `{"status":"ok"}`;
- you can sign in at `app.thunderbolt.io` and send a chat;
- the Better Stack monitors and deep health checks are green.

A rollback from the dashboard turns auto-deploy off for that service, so merges to `main` stop reaching it. Unless you also restored the database because of a migration (see **The database** below), fix `main` by reverting the bad commit, then turn auto-deploy back on in the service's Settings. Until then, production stays on the rolled-back version.

**A release with a migration.** Code rolls back; the schema stays. Migrations are forward-only and run at startup, so the older code runs against the newer schema. That's safe only because every migration expands before it contracts (see [the migration rule](release-owner.md#migration-rule-expand-then-contract)). Never hand-edit the schema to undo a migration. If a migration damaged data, restore the database (below).

**The database.** Use **Recovery → Restore database** and pick a time before the problem. Render restores into a new database rather than overwriting the current one, so point `DATABASE_URL` (in the `Production` environment group) and `PS_PG_URI` (in the `powersync-env` environment group) at the restored database and redeploy both services. Anything written after the restore point is lost. **If a migration caused the damage, roll the API back to a version without it before redeploying:** the restored database no longer records that migration as applied, so the same code would run it again at startup. Keep auto-deploy off until the team has agreed how to take that migration out of `main`. It has already run on other databases (previews, and self-hosted installs on that release), so removing or undoing it needs a plan, not a quick revert or an edit.

**PowerSync.** Set the image tag back to the previous version and deploy.

## Raising `MIN_APP_VERSION`

`MIN_APP_VERSION` makes the API answer 426 Upgrade Required to any app older than the version it names, which shows the app's upgrade screen. It's a setting on `thunderbolt-cloud`, not a deploy; changing it restarts the service. Raise it:

- **before removing a column or field** that older apps still use (see the migration rule);
- **to force an app with a serious bug off,** to the first version that has the fix.

Raising it locks out every older install at once, including the team's TestFlight and Play builds until they update, so set it to the oldest version that's safe, not the newest.

The terminal CLI is gated too. It offers to update itself, but only to a published CLI release, and CLI assets are uploaded to a release separately (`cli-release.yml`). Set `MIN_APP_VERSION` above the newest release that carries CLI binaries and CLI users are blocked with nothing to install.

## Hotfixes

Production web deploys straight from `main` today, so a fix that merges to `main` deploys the API and the web app at once. For an urgent fix: merge it to `main`, watch the deploy in Render, and do the checks under [Rolling back](#rolling-back). If `main` holds other changes that aren't ready, roll back to the last good deploy first and fix forward from there.

The installed apps (desktop, the CLI, mobile) get a fix through a new release: run `release.yml` (see [Publishing a Release](../../../RELEASE.md#publishing-a-release)).

## Security fixes

Security issues have response time targets by severity, counted from when anyone on the team learns about the problem until a fix or a mitigation reaches users. The targets are in the team's internal planning docs.

A mitigation counts: turning a feature off, a config change, rolling back, or raising `MIN_APP_VERSION`. The full fix can follow on the normal schedule.

The fast path, per surface:

- **API and web app:** merge the fix to `main` and check production after it deploys (see [Hotfixes](#hotfixes)).
- **Desktop and CLI:** run a release with the fix. Check only that the previous version updates to it.
- **Mobile:** submit a store build with expedited review, if the issue affects the mobile apps.
- **Self-hosted images:** run a release. Its version bump on `main` makes `images-publish.yml` publish the images and the Helm chart at the new version; check they appear in the GitHub Container Registry, then publish a GitHub security advisory.

Where the code comes from decides how a fix reaches production:

- **The API, the web app and the website build from the repo on Render's runtimes,** not from our Docker images. A dependency fix reaches them when it merges; an OS-level fix comes from Render. The container image scan (`image-scan.yml`) covers the published images that self-hosters and preview stacks run.
- **PowerSync runs a pinned image tag,** so an upstream fix needs a new image and a manual roll (see [`powersync`](#powersync)). The self-hosted Keycloak image is pinned the same way, in `deploy/docker/keycloak.Dockerfile`.
