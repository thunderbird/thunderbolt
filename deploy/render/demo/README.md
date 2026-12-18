# Run the ACME demo on Render

**Never sign in to Thunderbolt as an ACME user before the live SCIM push, even for a smoke test.** An existing account triggers a 409 and [link review](../../../docs/self-hosting/provisioning.md#collisions-and-the-review-queue). You can test logins in Keycloak's account console.

## Hosts

The demo runs in the MZLA Render workspace. The four custom domains live in the `thunderbolt.io` Cloudflare zone. When Render creates the Blueprint, it appends a suffix such as `-ls3q` to every resource name, so the dashboard shows `haystack-full-api-ls3q` where this page says `haystack-full-api`.

| Placeholder    | Host                                    | Service               |
| -------------- | --------------------------------------- | --------------------- |
| `<app host>`   | `haystack-full.thunderbolt.io`          | `haystack-full-web`   |
| `<api host>`   | `api.haystack-full.thunderbolt.io`      | `haystack-full-api`   |
| `<admin host>` | `admin.haystack-full.thunderbolt.io`    | `haystack-full-admin` |
| `<idp host>`   | `auth.haystack-full.thunderbolt.io`     | `haystack-full-idp`   |
| `<agent host>` | `haystack-full-agent-ls3q.onrender.com` | `haystack-full-agent` |

Only the backend calls the agent, so it keeps its `onrender.com` host.

## Prepare the accounts and secrets

1. Use a Render workspace with a payment method and a Cloudflare zone you can edit.
2. In the Anthropic Console, create a dedicated workspace for the CLI agent. Set a monthly spend limit of about $20 and create a key there. The default workspace cannot take a spend limit.
3. Save separate long passphrases for `TBDEMO_OPS_PASSWORD` and `TBDEMO_USER_PASSWORD` in a password manager for autofill. The five ACME users share the latter.
4. Generate `KC_BOOTSTRAP_ADMIN_PASSWORD` and `AGENT_PATH_SECRET`, in that order. Save both in the password manager. The bridge refuses path secrets shorter than 32 characters or containing anything outside `A-Z`, `a-z`, `0-9`, `_` and `-`.

   ```sh
   openssl rand -base64 24
   openssl rand -hex 24
   ```

## Create the Blueprint

The free Render database expires 30 days after creation, so start 10–14 days before the demo.

Open [Deploy to Render](https://render.com/deploy?repo=https://github.com/thunderbird/thunderbolt/tree/ital0/chore-render-demo-usage-limits). Check that the branch is `ital0/chore-render-demo-usage-limits` before submitting. If it differs, use Dashboard → New → Blueprint and select that branch manually.

Take the hosts from the [table above](#hosts). Enter these `sync: false` values now. **Use final origins for `TBDEMO_API_URL` and `TBDEMO_APP_URL`.** Keycloak expands realm placeholders only on the first successful import. The redirect templates append `/v1` themselves.

If either origin is wrong after import, correct **Valid redirect URIs** and **Web origins** for `thunderbolt-operator` in `tbdemo-ops` and `thunderbolt-acme` in `acme` in the Keycloak console. Changing the variables alone has no effect.

| Service                                    | Setting                                                                      | Value                               |
| ------------------------------------------ | ---------------------------------------------------------------------------- | ----------------------------------- |
| `haystack-full-web`                        | `VITE_THUNDERBOLT_CLOUD_URL`, `VITE_THUNDERBOLT_CLOUD_SERVICE_URL`           | `https://<api host>/v1` for both    |
| `haystack-full-api`, `haystack-full-admin` | `APP_URL`, `CORS_ORIGINS`                                                    | `https://<app host>` for both       |
| `haystack-full-api`, `haystack-full-admin` | `BETTER_AUTH_URL`                                                            | `https://<api host>`                |
| `haystack-full-api`                        | `BOOTSTRAP_ADMIN_EMAILS`                                                     | `ops@tbdemo.example`                |
| `haystack-full-idp`                        | `TBDEMO_API_URL`                                                             | `https://<api host>`                |
| `haystack-full-idp`                        | `TBDEMO_APP_URL`                                                             | `https://<app host>`                |
| `haystack-full-idp`                        | `KC_BOOTSTRAP_ADMIN_PASSWORD`, `TBDEMO_OPS_PASSWORD`, `TBDEMO_USER_PASSWORD` | Corresponding saved passwords       |
| `haystack-full-agent` only                 | `ANTHROPIC_API_KEY`, `AGENT_PATH_SECRET`                                     | Dedicated key and saved path secret |

Leave the remaining fields blank until Render assigns public hosts. If Render will not accept a blank value, use the URL format in the next table with a placeholder host such as `admin.invalid`. Replace it with the real host before adding `OIDC_ISSUER`.

Wait for `haystack-full-web` to finish building. Leave the API and admin failures for now. The API runs migrations, then stops before importing connections because `OIDC_ISSUER` is missing.

## Connect the domains

1. In **Settings → Custom Domains** of the web, API, admin and Keycloak services, add each service's host from the [table](#hosts).
2. In Cloudflare, create one CNAME per host that points to the service's `onrender.com` host. Set the proxy status to **DNS only**. Render can verify a domain and issue its certificate only when requests reach it directly.
3. Click **Verify** on each domain. Wait until Render shows all four certificates as issued.
4. Switch the four records to **Proxied**. The backend sets `TRUSTED_PROXY=cloudflare` and trusts the client IP that Cloudflare forwards, so a record left on **DNS only** lets anyone forge that IP. Cloudflare then takes a few minutes to issue edge certificates for the three two-level names.

## Prepare Postgres and Keycloak

Open a shell in a private directory outside the checkout. Copy the **External** database URL for `haystack-full-db`. Run the command below, paste the URL and press Enter. This reads the URL without echoing it or saving it in shell history. Use the same shell and directory for backups and restores.

```sh
read -rs EXTERNAL_URL
```

Docker runs a disposable `postgres:18` client, so you need no local Postgres install. An older client cannot dump this server. The commands stream files through stdin and stdout, so they also work when Docker runs on another machine.

Create the schema Keycloak uses.

```sh
docker run --rm postgres:18 psql "$EXTERNAL_URL" -c 'CREATE SCHEMA IF NOT EXISTS keycloak;'
```

1. Set `KC_HOSTNAME=https://<idp host>` on `haystack-full-idp`. Without it, the image falls back to its `onrender.com` URL and the issuer stops matching `OIDC_ISSUER`. Redeploy `haystack-full-idp`. Wait for `https://<idp host>/realms/master` to return 200.
2. Open `https://<idp host>/realms/tbdemo-ops/.well-known/openid-configuration` and `https://<idp host>/realms/acme/.well-known/openid-configuration`. Check that both issuers start with `https://<idp host>/realms/`.
3. Sign in to the Keycloak console with `KC_BOOTSTRAP_ADMIN_USERNAME` and `KC_BOOTSTRAP_ADMIN_PASSWORD`. Check that `acme` has five users in Engineering, Legal and Sales.
4. Sign in as `maya.chen` at `https://<idp host>/realms/acme/account` and as `ops` at `https://<idp host>/realms/tbdemo-ops/account`. Neither should prompt for profile updates or a password change.
5. In `master`, create a permanent admin and switch to that account because the bootstrap admin is temporary.
6. Raise **SSO Session Idle** to a few hours in both `master` and `acme` (Realm settings → Sessions). Otherwise the console and the members' Keycloak sessions expire mid-presentation.

## Start the backend

Check the `onrender.com` host of `haystack-full-agent` in the dashboard against the [table](#hosts). Render's private hostnames cannot be reached from outside.

Check that `https://<agent host>/health` returns 200. Save `wss://<agent host>/<AGENT_PATH_SECRET>/ops-copilot` in the password manager with no trailing slash. For the second row, replace `/ops-copilot` with `/legal-assistant`. The final `<name>` uses lowercase letters, digits and dashes and only tells agent rows apart.

Fill the remaining `sync: false` fields. The API refuses to start if the public admin URL lacks HTTPS or the final `/v1`.

| Service                                    | Setting           | Value                                   |
| ------------------------------------------ | ----------------- | --------------------------------------- |
| `haystack-full-api`, `haystack-full-admin` | `TRUSTED_ORIGINS` | `https://<app host>,https://<idp host>` |
| `haystack-full-api`, `haystack-full-admin` | `ADMIN_API_URL`   | `https://<admin host>/v1`               |

1. Set `OIDC_ISSUER=https://<idp host>/realms/tbdemo-ops` on both `haystack-full-api` and `haystack-full-admin`. A value set on the service overrides the environment group, so change it there later too. Leave `haystack-full-oidc-client` unchanged.
2. Deploy `haystack-full-api`. Look for "PowerSync is not configured, skipping PowerSync routes" and no `deployment_*` warnings. A successful import logs nothing.
3. Deploy `haystack-full-admin` once the dashboard shows `haystack-full-api` as live. It waits for the database schema.

## Between sessions

Suspend `haystack-full-idp` and `haystack-full-api` after each session. Only Render staff on the community forum say that suspended services incur no compute charges, so check **Billing** after the first suspension.

Resume both **before opening the app**. Wait for `https://<idp host>/realms/master` and `https://<api host>/v1/health` to return 200. The app gives up on `/v1/config` after 5 seconds and asks again when the window becomes visible, on reconnect and every five minutes. Reload if Admin says "This deployment has no admin server configured."

## Set up the operator and save the baseline

Use four windows for the [presentation](DEMO-SCRIPT.md). Window A is the operator's admin window, B is the Keycloak console, C is Maya's window and D is Tom's.

1. In a fresh profile (Window A), open `https://<app host>`. While SSO is the only connection, the app goes straight to the `tbdemo-ops` login page without asking for an email. Sign in as `ops`. Check that **Admin** appears.
2. Open **Admin → Security → Usage**. It should show the **Overview**, **Members**, **Limits** and **Settings** tabs. If it doesn't, `haystack-full-web` is still on an older build. **Limits** should say **No limits yet**.
3. In **Admin → Security → Sign In**, click **+** (**New Sign-in Method**) and choose **OIDC single sign-on**. Set **Identity provider** to **Keycloak**, **Name** to `ACME`, **Provider ID** to `acme`, **Issuer** to `https://<idp host>/realms/acme`, **Client ID** to `thunderbolt-acme`, **Client secret** to `TBDEMO_ACME_CLIENT_SECRET` from `haystack-full-idp` and **Match claim** to `sub`. Click **Create**. **Keep SCIM off. Stay signed in as the operator.**
4. Save the baseline once and protect it like a password. It holds sessions, password hashes and client secrets.

```sh
umask 077
docker run --rm postgres:18 pg_dump -Fc "$EXTERNAL_URL" > baseline.dump
```

## Rehearse and reset

Days before the event, time the [presentation](DEMO-SCRIPT.md) on Render at least once, ideally twice. For each rehearsal and on demo morning, switch `haystack-full-admin` and `haystack-full-agent` to `0.5c-512mb` in the dashboard. Wait for both deploys to succeed. A failed deploy keeps the old size.

Change sizes only in the dashboard and leave `plan:` in `render.yaml` as it is. A Blueprint sync resets each plan to the file's value. Avoid pushes to the demo branch until you downgrade, or turn off **Auto Sync** in the Blueprint's settings before upgrading.

- Check the first member screen with `DISABLE_BUILT_IN_AGENT=true`, including what Tom's new chat shows while no agent is shared with Sales. Confirm the new user Jordan Lee appears in **Members** without a manual sync. Check that agent verification finishes well under 30 seconds.
- Signed in as Maya with Ops Copilot registered, inspect `GET /v1/org/resources` in DevTools → Network. The agent URL must start with `wss://<api host>/v1/`. If it starts with `ws://`, Render is not passing `https` as the first `X-Forwarded-Proto` value, and member chats with the agent will fail. Fix the forwarding before the event.
- Check costs in **Usage** for a tool call and an interrupted turn. Check that Maya's row under **Top members** shows her spend against the Engineering limit. Run the optional limit stop and check that Maya gets the monthly limit message. Watch Keycloak and agent memory.
- As a member, ask the agent in chat to print its environment and to read `/proc/self/environ`. Expect no shell and a refused read. Check agent logs for leaked keys or secret paths.
- Open three concurrent agent sessions. The bridge runs at most two processes on 512 MB. The third should fail cleanly while the other two continue. Check Render events for restarts.

Restore only a baseline saved on the branch the services run now. A baseline from another branch carries that branch's migrations. After a branch move, follow [Start over with an empty database](#start-over-with-an-empty-database) instead.

After each rehearsal, suspend `haystack-full-idp`, `haystack-full-api` and `haystack-full-admin`. Confirm `EXTERNAL_URL` points to `haystack-full-db`, then restore the baseline.

```sh
docker run --rm -i postgres:18 pg_restore --clean --if-exists --no-owner --single-transaction -d "$EXTERNAL_URL" < baseline.dump
```

Resume the three services in that order. Wait for health checks, then sign in again in Window A. Clear site data for `<app host>` in separate profiles for Maya (Window C) and Tom (Window D). Confirm **Members** lists only the operator, ACME has no SCIM configuration and **Usage → Limits** says **No limits yet**. Return the two temporary upgrades to `free` after rehearsal day.

## Start over with an empty database

Use this when the services move to a branch with different migrations, or to throw away everything the demo stored. It deletes the Thunderbolt tables, the migration history and Keycloak's realms, users and admins.

1. If `haystack-full-idp` or `haystack-full-api` is suspended, resume it. Wait for `https://<idp host>/realms/master` and `https://<api host>/v1/health` to return 200. Both still boot against the old database, which is safe.
2. In the shell from [Prepare Postgres and Keycloak](#prepare-postgres-and-keycloak), back up the database before any sync or deploy. Each run writes a new file, so a failed dump never overwrites an older backup. Stop unless it prints `Backup OK`.

   ```sh
   umask 077
   dump="before-wipe-$(date -u +%Y%m%dT%H%M%SZ).dump"
   docker run --rm postgres:18 pg_dump -Fc "$EXTERNAL_URL" > "$dump" &&
     docker run --rm -i postgres:18 pg_restore -l < "$dump" > /dev/null &&
     echo "Backup OK: $dump"
   ```

3. On `haystack-full-api`, add `SKIP_MIGRATIONS=true` and deploy. Wait until it is live. From now on, an API build that Render restarts boots without migrating, so an old build can never migrate the empty database. A restart reuses the deployed configuration, flag included.
4. When moving to another branch, open the Blueprint's settings and change its branch to `ital0/chore-render-demo-usage-limits`. A manual sync reads `render.yaml` from the Blueprint's branch, so syncing before the change does nothing. Sync only while `haystack-full-admin` and `haystack-full-agent` are on `free`, because a sync resets each plan to the file's value. Click **Manual sync** and let any deploys it starts finish, failed or not. Check that **Settings → Build & Deploy → Branch** shows the new branch on every service. If the Blueprint's branch cannot be changed, set the branch on each of the five services by hand and do not sync the Blueprint again.

   Render keeps the services and variables that `render.yaml` drops, so a sync keeps `SKIP_MIGRATIONS` and leaves `haystack-full-fakes` running. Delete `haystack-full-fakes` yourself. The three `HAYSTACK_*` variables go in step 6.

5. Check the connection before the wipe. `\conninfo` must show the external host of `haystack-full-db` from the dashboard and the database `thunderbolt`. Stop if any extension other than `plpgsql` is listed, because the demo user may not own it and the drop would fail.

   ```sh
   docker run --rm postgres:18 psql "$EXTERNAL_URL" -c '\conninfo' -c '\dx'
   ```

   Drop the four schemas the demo uses and create the two that nothing else creates. The API's migrations create `drizzle` and `powersync` again. Keycloak only needs its empty `keycloak` schema.

   ```sh
   docker run --rm postgres:18 psql "$EXTERNAL_URL" -v ON_ERROR_STOP=1 \
     -c 'DROP SCHEMA IF EXISTS public, drizzle, powersync, keycloak CASCADE; CREATE SCHEMA public; CREATE SCHEMA keycloak;'
   ```

6. On `haystack-full-api`, delete `SKIP_MIGRATIONS`, and after a branch move also `HAYSTACK_BASE_URL`, `HAYSTACK_WORKSPACE` and `HAYSTACK_PIPELINES`. Deploy the latest commit. Its boot runs every migration on the empty database and does not need Keycloak. While it builds, restart `haystack-full-idp`. On the empty schema Keycloak creates its tables and the temporary bootstrap admin. Its image starts with `--import-realm`, so it then imports `tbdemo-ops` and `acme` with the current `TBDEMO_*` values. Wait for `https://<idp host>/realms/master` to return 200. In the API log, look for the same lines as in [Start the backend](#start-the-backend). Then check the migration history, even if the deploy failed.

   ```sh
   docker run --rm postgres:18 psql "$EXTERNAL_URL" -At -c "SELECT to_regclass('public.org_usage_limit') IS NOT NULL, NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'org_secret' AND column_name = 'key_length'), count(*), max(created_at) FROM drizzle.__drizzle_migrations"
   ```

   On this branch it must print `t|t|53|1797474503655`: the number of entries and the last `when` in `backend/drizzle/meta/_journal.json`. Only this branch creates `org_usage_limit`, and only the old branch adds `org_secret.key_length`. For any other output, or an error that `drizzle.__drizzle_migrations` does not exist, read the API deploy log before you repeat step 5.

7. Deploy `haystack-full-admin` once the dashboard shows `haystack-full-api` as live. After a branch move, also deploy `haystack-full-web` and `haystack-full-agent` if they still run the old branch. The admin screens ship in the web build.
8. Repeat steps 2–6 of [Prepare Postgres and Keycloak](#prepare-postgres-and-keycloak). `KC_HOSTNAME` and the `keycloak` schema are already in place.
9. Clear site data for `<app host>` in Window A. Redo [Set up the operator and save the baseline](#set-up-the-operator-and-save-the-baseline). The new `baseline.dump` replaces the old one. Delete the `before-wipe-*.dump` file once a rehearsal on the new baseline works.

## Demo day

Upgrade the two services as for rehearsal. Resume the API and Keycloak and check both health URLs before opening the app. Follow the [warm-up and presentation](DEMO-SCRIPT.md) starting 30 minutes before the event.

Paid instances stay awake. The keep-warm loop covers services still on `free` after a failed upgrade. Run it only during the event. Stop it with Ctrl+C when the event ends. Free services in the workspace share 750 instance-hours per month.

```sh
while true; do
  curl -fsS 'https://admin.haystack-full.thunderbolt.io/v1/health' \
    'https://haystack-full-agent-ls3q.onrender.com/health' >/dev/null
  sleep 300
done
```

## Tear down

Immediately suspend `haystack-full-idp`, `haystack-full-api` and `haystack-full-agent`. Return `haystack-full-admin` to `free`. Delete the Anthropic key because the path secret that guards the agent was on screen. Rotate `AGENT_PATH_SECRET` before any restart.

The next day, remove the four custom domains and their CNAMEs. Delete the `Haystack - Full Integration` Blueprint, every `haystack-full-*` service, the database and both environment groups. Delete the Anthropic demo workspace and the local `baseline.dump`.

If this branch ever goes into a pull request, first remove `render.yaml`, `deploy/render/demo/` and `backend/src/test-utils/render-demo-agent.test.ts`. The agent test imports `cli/` through the bridge. Backend CI does not install the CLI dependencies.
