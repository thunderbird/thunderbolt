# Configuration

Thunderbolt's API is configured entirely through environment variables, read once at startup, so **restart the API after any change**. A missing or invalid required value stops the process at startup, with a message naming the setting.

The provider keys are the exception: they are imported once into the database, and admins manage them under **Admin → Connections** from then on (see [Models and inference](#models-and-inference)).

## Start here: the minimum

| Variable                 | What it is                                                                                                                                                                     |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `BETTER_AUTH_SECRET`     | Random string used to sign sessions. Generate with `openssl rand -hex 32`.                                                                                                     |
| `SECRETS_ENCRYPTION_KEY` | Seals stored provider keys and SSO client secrets. Base64 of 32 random bytes: `openssl rand -base64 32`. See [Secrets at rest](#secrets-at-rest).                              |
| `DATABASE_URL`           | PostgreSQL connection string.                                                                                                                                                  |
| One model provider key   | `ANTHROPIC_API_KEY` or `TINFOIL_API_KEY`, imported at the first start that sees it. Without one the deployment-provided models fail on send, and users must add their own key. |

Add `POWERSYNC_URL` and `POWERSYNC_JWT_SECRET` if you want conversations to sync between a user's devices. Everything else below has a working default.

## Secrets at rest

Organization provider keys (`org_secret.value`) and each OIDC provider's configuration, client secret included (`sso_provider.oidc_config`), are sealed before they reach the database. Each value gets its own ML-KEM-768 key encapsulation, and the shared secret becomes an AES-256-GCM key. The key pair is derived from `SECRETS_ENCRYPTION_KEY`, so the secrecy of that variable is what protects the values. SAML provider configuration (`saml_config`) holds an issuer, an entry point and a certificate, none of them secret, and is not sealed.

| Variable                  | What it does                                                                                             |
| ------------------------- | -------------------------------------------------------------------------------------------------------- |
| `SECRETS_ENCRYPTION_KEY`  | Required. Seals new values and opens them. Base64 of exactly 32 random bytes: `openssl rand -base64 32`. |
| `SECRETS_DECRYPTION_KEYS` | Optional, comma-separated, same format. Retired keys that can still open values until they are resealed. |

**What it protects.** A database dump, a backup or a read-only SQL leak shows envelopes, not keys. **What it does not.** Anyone with the variable or with a shell in the running API can read every secret, because the API has to. Back the key up with your database ([Backup and restore](./backup-and-restore.md)). A lost key cannot be recovered and the sealed values cannot be read without it: the API refuses to start until you [clear them](#lost-key).

**Rotate the key.**

1. Add the new key to `SECRETS_DECRYPTION_KEYS`, on both the API and the admin server, and restart every instance. Each one can now open values sealed under either key.
2. Swap them: the new key in `SECRETS_ENCRYPTION_KEY`, the old one in `SECRETS_DECRYPTION_KEYS`, then restart again. Skipping step 1 leaves instances that still run the old key unable to read what the restarted ones reseal.
3. At boot, and hourly, the API reseals every value under the new key. Look for `secrets_reencrypted` in the log.
4. Once a later restart finds nothing left to reseal, remove the old key from `SECRETS_DECRYPTION_KEYS`.

The API refuses to start, naming the column, the row id and the key id, when a stored value is sealed under a key that is in neither variable. If you still have that key, add it to `SECRETS_DECRYPTION_KEYS`. The Pulumi stacks generate the key and have no input for retired keys, so they cannot rotate it yet.

<a id="lost-key"></a>

**If the key is lost.** The sealed values cannot be recovered, and the API will not start while a row sealed under the lost key remains, so the admin screens are unreachable. The error names the key id (`<kid>`). With database access, remove what that key sealed, then start the API with the key you now have:

```sql
DELETE FROM org_secret WHERE starts_with(value, '$tbs1$<kid>$');
UPDATE sso_provider SET oidc_config = NULL WHERE starts_with(oidc_config, '$tbs1$<kid>$');
```

Connections and MCP servers keep their rows and show no key, so an admin enters each key again. A sign-in provider defined by environment variables is rewritten from them at the next start. One an admin created lost its client secret and can't be edited back, so retire it under **Admin → Sign In** and create another; [Removing access](../admin/users-and-access.md#removing-access) says what retiring does to the members it admitted.

**Sign-in tokens are separate.** OAuth access and refresh tokens that Better Auth stores for linked accounts are encrypted with a key derived from `BETTER_AUTH_SECRET`; rotating that secret leaves old ones unreadable, which is harmless. The ID token is stored as issued: a signed JWT with the user's identity claims. Token rows written before this release stay plain until the user next signs in. To upgrade, see [Stored secrets are encrypted](./upgrading.md#stored-secrets-are-encrypted).

## Core URLs and server

Get `APP_URL` and `BETTER_AUTH_URL` wrong and sign-in redirects land on the wrong host.

| Variable          | Default                                        | What it does                                                                                                  |
| ----------------- | ---------------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| `APP_URL`         | `http://localhost:1420`                        | Public URL where users reach the web app. Used in emails and redirects.                                       |
| `BETTER_AUTH_URL` | `http://localhost:8000`                        | Public URL of the API itself. Must match the redirect URI registered with your identity provider.             |
| `PORT`            | `8000`                                         | Port the API listens on.                                                                                      |
| `HOST`            | `0.0.0.0` in production, `localhost` otherwise | Network interface to bind. The published container image runs in production mode.                             |
| `WEB_CONCURRENCY` | One worker per CPU in production, 1 otherwise  | Honoured only by the compiled single-binary build. The container image runs one process; scale with replicas. |
| `LOG_LEVEL`       | `INFO`                                         | `DEBUG`, `INFO`, `WARN`, or `ERROR`.                                                                          |
| `SWAGGER_ENABLED` | `false`                                        | Publishes an interactive API browser at `/v1/swagger`. Leave off in production.                               |

## Admin server

The organization admin API (members, groups, sign-in methods, the audit log) runs as a second service, separate from the public API, so it can sit where the internet can't reach it: a private network, a VPN or a tailnet. Start it with `bun run src/admin-server.ts` from `backend/` (health check: `GET /v1/health`). It needs the same environment as the public server, plus `ADMIN_PORT`: the same `DATABASE_URL`, `BETTER_AUTH_SECRET`, `SECRETS_ENCRYPTION_KEY`, `BETTER_AUTH_URL` and `CORS_ORIGINS` above all. Leave its `TRUSTED_PROXY` empty when browsers reach it directly rather than through a proxy, or its access log records a client address any caller can spoof. It never migrates the database: it waits, for up to five minutes, until the public server has, then exits if it still hasn't. It reads Drizzle's migrations table (`drizzle.__drizzle_migrations`) to know, so a deployment that sets `SKIP_MIGRATIONS=true` and migrates with another tool must keep that table current.

| Variable        | Default | What it does                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| --------------- | ------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ADMIN_API_URL` | empty   | Set on the **public** server: the admin server's API base, ending in `/v1` (for example `https://admin.example.internal/v1`). The app sends the admin screens' requests there. In production it must be `https`, unless its host is `localhost`, `127.0.0.1` or `[::1]`, or `APP_URL` is set and is itself `http` (an app served on an internal network; an unset `APP_URL` doesn't count); anything else stops the server at startup. Empty means no admin server: the admin screens say so. |
| `ADMIN_PORT`    | `8001`  | Port the admin server listens on, a number from 1 to 65535; anything else stops it at startup. It binds `HOST`, like the public server.                                                                                                                                                                                                                                                                                                                                                       |

The admin screens trade the signed-in admin's session for a short-lived admin pass on the public server (`POST /v1/admin-pass`, only while `ADMIN_API_URL` is set) and send it to the admin server, which accepts nothing else from a browser. The admin's browser must reach `ADMIN_API_URL`. Chrome treats a public page calling a private address as local network access and asks once; if someone chose Block, they allow it again in the site settings next to the address bar. A managed browser can allow it ahead of time with the `LocalNetworkAccessIpAddressSpaceOverrides` policy. The desktop and mobile apps reach the admin server only over `https`: their content security policy (`connect-src` in `src-tauri/tauri.conf.json`) allows any `https` origin, but plain `http` only to a few fixed local development ports, `http://localhost:8001` among them.

### Admin API keys

Automation calls the admin server with an admin API key in `x-api-key`. Personal access tokens from the app are not accepted there, and an admin key works nowhere else: on the public API it signs in to nothing, and the public `/api-key/*` routes can't list, change or delete it. A key gets the default lifetime, `API_KEY_DEFAULT_EXPIRES_IN` (90 days), which can't be changed afterwards. Issue the first one as an admin:

```sh
# 1. An admin pass, from an admin's app session token (the app's bearer, or a session cookie).
curl -X POST https://api.example.com/v1/admin-pass -H "Authorization: Bearer $APP_TOKEN"
# 2. The key, from the admin server, with that pass. The answer holds the key's secret, shown once.
curl -X POST https://admin.example.internal/v1/admin/api-keys -H "Authorization: Bearer $PASS" \
  -H 'Content-Type: application/json' -d '{"name":"Deploy bot"}'
```

Only a pass can issue a key, not another key. List keys with `GET /v1/admin/api-keys` and revoke one with `DELETE /v1/admin/api-keys/:keyId`. With `MIN_APP_VERSION` set, automation must also send `X-App-Version`.

## Database

Thunderbolt stores accounts, sessions, and usage records in PostgreSQL. When sync is turned on, the database also holds the server-side copy of each user's synced data (conversations, settings, devices and the rest). Its content fields are encrypted on the device before upload, so your servers hold them as ciphertext they cannot read.

| Variable             | Default    | What it does                                                                                                                                                                |
| -------------------- | ---------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `DATABASE_URL`       | none       | PostgreSQL connection string. Required.                                                                                                                                     |
| `DATABASE_DRIVER`    | `postgres` | Set to `pglite` to run an embedded database with no PostgreSQL server. Sync does not work in this mode.                                                                     |
| `SKIP_MIGRATIONS`    | unset      | `true` skips the migrations the API applies when it starts. Run them yourself first, from a source checkout: `cd backend && bun db migrate`.                                |
| `MIGRATIONS_DIR`     | `drizzle`  | Location of the migration files, relative to the working directory.                                                                                                         |
| `POSTGRES_ADMIN_URL` | unset      | Admin connection used at container start to create the database named in `DATABASE_URL` if it does not exist. For shared PostgreSQL instances hosting several environments. |

Don't use the embedded `pglite` driver outside evaluation and testing. The sync service cannot replicate from it, and under this driver `DATABASE_URL` is a directory path rather than a connection string. The embedded database also lives inside a single process, so the separate admin server cannot open the same directory: the admin app needs PostgreSQL.

> Leave a `postgresql://` value in place under `pglite` and the API falls back to an in-memory database with only a warning in the log, losing everything on restart.

## Authentication

Pick one mode.

| Variable               | Default                                                          | What it does                                                                                                           |
| ---------------------- | ---------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| `AUTH_MODE`            | `consumer`                                                       | `consumer` for email sign-in codes, `oidc` or `saml` for enterprise SSO.                                               |
| `AUTH_ALLOW_ANONYMOUS` | `false`                                                          | Lets visitors use the app without an account. Off by default, and the API rejects anonymous sign-in outright when off. |
| `TRUSTED_ORIGINS`      | `http://localhost:1420,tauri://localhost,http://tauri.localhost` | Comma-separated origins accepted for sign-in callbacks and identity provider discovery.                                |

`tauri://localhost` and `http://tauri.localhost` (the desktop and mobile apps) and the `BETTER_AUTH_URL` origin are always accepted, whatever you set.

### First-time email sign-in

Under `AUTH_MODE=consumer`, an address with no account gets a sign-in code only once it is approved. Everyone else is put on a waitlist and receives a waitlist email instead of a code. Addresses that already have an account always get a code.

| Variable                        | Default | What it does                                                                                                     |
| ------------------------------- | ------- | ---------------------------------------------------------------------------------------------------------------- |
| `WAITLIST_AUTO_APPROVE_DOMAINS` | empty   | Comma-separated email domains, for example `example.com,example.org`, whose addresses are approved on first use. |

Each entry must equal everything after the `@`, ignoring case, so `example.com` does not cover `mail.example.com`. The list is read once at startup, so restart the API after changing it.

To let in one address outside those domains, an admin approves its request in the admin app under Members, Filters, Waitlist; the person is emailed a sign-in code. You can also set its row in the `waitlist` table to `status = 'approved'`.

| Variable              | Default | What it does                                                                   |
| --------------------- | ------- | ------------------------------------------------------------------------------ |
| `OPEN_SIGNUP_ENABLED` | `false` | When `true`, any address that verifies its email gets in without the waitlist. |

Open sign-up skips domains an identity provider claims: people there sign in through that provider.

### First admin

| Variable                 | Default | What it does                                                                                                                            |
| ------------------------ | ------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| `BOOTSTRAP_ADMIN_EMAILS` | empty   | Comma-separated emails that get the admin role once, at their first verified sign-in by email code or SSO. They also skip the waitlist. |

Set this before the first start if you set provider keys: once imported, a key can only be changed under **Admin → Connections**, so until someone holds the admin role nobody can rotate it.

Each address is granted once. Removing the role later, deleting the account, or removing the email and restarting does not bring it back; adding a new email grants that address at its next sign-in. A listed address that signs in again after its account was deleted joins as a plain member, so remove it from the list when its owner leaves. On SSO, the grant trusts the email your IdP sends, unless an OIDC provider says the address is unverified (`email_verified: false`), in which case that sign-in grants nothing.

On Kubernetes, set these through the chart's `backend.env.openSignupEnabled` and `backend.env.bootstrapAdminEmails`. On Docker Compose, put them in `.env`. The AWS stack doesn't pass them through.

> `WAITLIST_ENABLED` appears in the packaged Compose, Helm and AWS configurations but has no effect. Unless `OPEN_SIGNUP_ENABLED` is on, the waitlist applies to every new address that has no invitation and isn't on an approved organization domain.

### OIDC

| Variable             | Default                                     | What it does                                                                                                                                               |
| -------------------- | ------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `OIDC_ISSUER`        | none                                        | Issuer URL. Required when `AUTH_MODE=oidc`.                                                                                                                |
| `OIDC_CLIENT_ID`     | none                                        | Client ID registered with your provider.                                                                                                                   |
| `OIDC_CLIENT_SECRET` | none                                        | Client secret.                                                                                                                                             |
| `OIDC_DISCOVERY_URL` | `<issuer>/.well-known/openid-configuration` | Override when the API reaches the provider at an internal hostname but tokens carry a browser-facing one. A trailing slash on the issuer is dropped first. |

Works with any OIDC provider: Keycloak, Okta, Auth0, Entra ID, and others.

### SAML

| Variable                   | Default | What it does                                                                                                                                                                                                            |
| -------------------------- | ------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `SAML_ENTRY_POINT`         | none    | Identity provider sign-on URL. Required when `AUTH_MODE=saml`.                                                                                                                                                          |
| `SAML_ENTITY_ID`           | none    | Service provider entity ID. Must match the SAML client in your identity provider.                                                                                                                                       |
| `SAML_IDP_ISSUER`          | none    | Identity provider entity ID.                                                                                                                                                                                            |
| `SAML_CERT`                | none    | Identity provider signing certificate, base64, without PEM headers.                                                                                                                                                     |
| `SAML_ALLOW_IDP_INITIATED` | `false` | `true` accepts SAML responses that answer no login request, which is a login started at the provider's dashboard. Read the risk in [Authentication](./authentication.md#logging-in-from-the-providers-dashboard) first. |

Under OIDC, add the identity provider's origin to `TRUSTED_ORIGINS`, not to `CORS_ORIGINS`. SAML has no discovery step, so it does not need the entry. Containerized deployments usually need two entries: the browser-facing issuer origin and the internal hostname the API uses to reach the provider.

### Google and Microsoft connections

Optional, and not a sign-in method. These credentials power the Google Workspace and Microsoft (Outlook, OneDrive) connections a signed-in user makes under Settings.

| Variable                  | Default          |
| ------------------------- | ---------------- |
| `GOOGLE_CLIENT_ID`        | none             |
| `GOOGLE_CLIENT_SECRET`    | none             |
| `GOOGLE_MCP_SERVICES`     | `gmail,calendar` |
| `MICROSOFT_CLIENT_ID`     | none             |
| `MICROSOFT_CLIENT_SECRET` | none             |

The desktop app completes the consent flow through a local callback, trying three fixed ports in order and falling back to none. Register `http://localhost:17421`, `http://localhost:17422` and `http://localhost:17423` as redirect URIs with Google and Microsoft alongside your web one, or connecting an account from the desktop app fails.

The app reaches Google Workspace through Google's own MCP servers, so the Google Cloud project that owns the client needs three things beyond the client itself:

- On the OAuth client, tick **Use this client for an AI-powered agent**. Without it Google refuses the app's MCP calls.
- Enable the MCP API of each product you offer (Gmail MCP API, Calendar MCP API, and so on), and list the same products in `GOOGLE_MCP_SERVICES`, comma-separated, from `gmail`, `calendar`, `drive`, `docs` and `sheets`. Users are asked to consent to exactly those products, and a product listed without its API enabled fails every request. An empty value offers none. Drive also needs the Google Drive API itself enabled, as Google's Drive MCP setup guide says.
- On the OAuth consent screen (**Data access**), add the scopes the listed products request. The example files list `gmail,calendar,drive`:

  | Product    | Scopes                                                                          |
  | ---------- | ------------------------------------------------------------------------------- |
  | `gmail`    | `gmail.modify`, `gmail.compose`, `gmail.settings.basic`                         |
  | `calendar` | `calendar.calendarlist.readonly`, `calendar.events.freebusy`, `calendar.events` |
  | `drive`    | `drive.readonly`, `drive.file`                                                  |
  | `docs`     | `drive.readonly`, `drive.file`, `documents`                                     |
  | `sheets`   | `drive.readonly`, `drive.file`, `spreadsheets`                                  |

  Each is short for `https://www.googleapis.com/auth/<name>`. `gmail.modify` and `drive.readonly` are restricted scopes: before the app is published to users outside your organization, Google requires verification and a security assessment, and an unverified app shows a warning and is capped at 100 users.

On the web app, Google requests travel through your API (`/v1/proxy`), because Google's MCP servers do not accept requests from browsers. Your API relays users' mail, calendar and file data without storing it.

### Tokens and CLI sign-in

Users create personal access tokens in the app so a script or the command-line client can call the API without an interactive sign-in.

| Variable                     | Default             | What it does                                                                                                                                                                                                     |
| ---------------------------- | ------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `API_KEY_DEFAULT_EXPIRES_IN` | `7776000` (90 days) | Default lifetime, in seconds, of a personal access token.                                                                                                                                                        |
| `DEVICE_AUTH_EXPIRES_IN`     | `30m`               | How long a code shown by the command-line client stays valid. Digits plus `s`, `m`, `h`, or `d`. The browser's return to `/device` after an SSO sign-in lasts a fixed 30 minutes and does not follow this value. |
| `DEVICE_AUTH_INTERVAL`       | `5s`                | Minimum interval at which the command-line client polls while waiting for approval.                                                                                                                              |

With rate limiting on, the API takes at most 60 of those polls a minute from one address, whatever `DEVICE_AUTH_INTERVAL` is (see [Rate limiting](#rate-limiting)). Five sign-ins can wait at once behind one address at `5s`, and only one at `1s`. Past that, polling gets `429`.

### Passkeys

Lets users sign in with a passkey, and unlock sync on a new device with it instead of approving it from another device. Consumer sign-in only; ignored under OIDC and SAML.

| Variable                  | Default               | What it does                                                                                                                                                                                                               |
| ------------------------- | --------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `PASSKEY_ENABLED`         | `false`               | Turns passkeys on.                                                                                                                                                                                                         |
| `PASSKEY_RP_ID`           | `APP_URL`'s hostname  | WebAuthn Relying Party ID. Set it only to share passkeys across subdomains (use the apex domain).                                                                                                                          |
| `PASSKEY_RP_NAME`         | the branding app name | Name shown in the browser's passkey prompt. Unset, it uses the app name stored in [Admin → Branding](#branding), then `Thunderbolt`. The API reads the name at boot, so a changed name reaches the prompt after a restart. |
| `PASSKEY_ANDROID_ORIGINS` | empty                 | Comma-separated `android:apk-key-hash:<hash>` origins of the Android app's signing keys. The Android app's passkeys verify only when its key is listed.                                                                    |

> [!WARNING]
> The Relying Party ID is permanent once users register passkeys. Changing it — including by moving `APP_URL` to a new domain while `PASSKEY_RP_ID` is unset — orphans every passkey: users can no longer sign in with them or use them to unlock sync.

> [!NOTE]
> The official macOS, iOS and Android apps can only use passkeys for `app.thunderbolt.io`, the domain their signature is associated with. The Windows app follows the same rule. Against any other Relying Party ID they hide the passkey options, so passkeys on a self-hosted deployment work in the browser only.

## Models and inference

Set a key for each provider you want to fund. The shipped models are listed either way: without the matching key they look selectable and fail when a message is sent. See [Models](./models.md).

These variables seed the deployment's connections and are read only until then. On the first start that sees a provider's key, the API imports the key and URL into a deployment connection, once, and every API worker and replica agrees on one copy. After that the connection is the source of truth and the variable is ignored: change the key, change the URL, or turn the provider off under **Admin → Connections**. A deployment connection can also be removed, and a removed one is never imported again from the variables; add it back under **Admin → Connections** with a key, and it returns with its models. A provider whose variable was never set is imported the first time it is. The keys are sealed with `SECRETS_ENCRYPTION_KEY` before they reach the database (see [Stored provider keys](../admin/security-and-privacy.md#stored-provider-keys)).

Each start compares the variables with what is stored and logs, by name only, never the value:

| Log event                          | Meaning                                                                                                                                                                                      |
| ---------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `deployment_env_ignored`           | A variable differs from the stored connection, or names one that was removed. The stored one stays; change it in the admin app.                                                              |
| `deployment_env_outside_org_rules` | A value breaks a rule admins must follow (`https`, `url` for credentials, a query or a fragment, `key_length`, `key_characters`). It is used as it is; an admin change must follow the rule. |
| `deployment_env_invalid`           | A URL that doesn't parse, or a key under 4 characters. That provider is not imported.                                                                                                        |
| `deployment_import_failed`         | The import of one provider failed. The log names only the provider. The next start tries again.                                                                                              |

An imported value is kept as it is, even where an admin couldn't save it: a plain `http` URL on a private network keeps working, and its key can be rotated. Only a change of URL has to meet the admin rules (`https`, except to `localhost` in development).

| Variable              | Default                           | Provider                                                                                                                                    |
| --------------------- | --------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| `ANTHROPIC_API_KEY`   | none                              | Anthropic (Claude)                                                                                                                          |
| `ANTHROPIC_BASE_URL`  | `https://api.anthropic.com`       | Anthropic API root, without `/v1`. Leave it alone unless you are pointing the API at a stand-in during testing. Admins can change it later. |
| `FIREWORKS_API_KEY`   | none                              | Fireworks. Only the hosted agent uses it, when `AGENT_MODEL` names a Fireworks model.                                                       |
| `TINFOIL_API_KEY`     | none                              | Tinfoil, a confidential tier that runs models inside verified secure hardware, so the provider cannot read the request                      |
| `TINFOIL_ENCLAVE_URL` | `https://inference.tinfoil.sh/v1` | Tinfoil endpoint. Keep the `/v1` suffix. Admins can change it later.                                                                        |
| `EXA_API_KEY`         | none                              | Exa, used for web search                                                                                                                    |

Turning a connection off stops everything that runs on it: the Anthropic connection stops Opus 5.5, the Tinfoil connection the confidential models and the built-in voice engine, the Exa connection web search and page fetches, and the hosted agent's provider stops the agent. Removing a connection stops the same things. Admins can also turn off or remove each built-in model, and set its visibility and prices, under **Admin → Models** (see [Models](./models.md#managing-the-built-in-models)).

There is no server setting for a custom OpenAI-compatible endpoint. Users add those themselves in the app, including a local Ollama or llama.cpp server, and those keys stay on the user's device.

The list of models offered by default is built into the API image rather than configured, so changing it means rebuilding.

### Spending limits

Rolling caps on what the API will spend on model usage per user, in whole cents. Anonymous sessions get less because they cost an attacker nothing to create.

| Variable                              | Default | Window                     |
| ------------------------------------- | ------- | -------------------------- |
| `INFERENCE_QUOTA_ANONYMOUS_5H_CENTS`  | `10`    | Anonymous, rolling 5 hours |
| `INFERENCE_QUOTA_ANONYMOUS_7D_CENTS`  | `60`    | Anonymous, rolling 7 days  |
| `INFERENCE_QUOTA_REGISTERED_5H_CENTS` | `1500`  | Signed in, rolling 5 hours |
| `INFERENCE_QUOTA_REGISTERED_7D_CENTS` | `7500`  | Signed in, rolling 7 days  |

Enabling `CONFIDENTIAL_API_KEYS_ENABLED`, `false` by default, lets a personal access token use the confidential tier, which otherwise takes an interactive session.

## Sync

The sync service (PowerSync) is a separate component of the deployment, replicating each user's data to their other devices. Leave `POWERSYNC_URL` unset to run without sync; the app still works on one device at a time.

| Variable                         | Default         | What it does                                                                                                                                                                                                                                     |
| -------------------------------- | --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `POWERSYNC_URL`                  | none            | URL of your sync service, as the browser reaches it. Setting it turns sync on.                                                                                                                                                                   |
| `POWERSYNC_INTERNAL_URL`         | `POWERSYNC_URL` | Address the API itself uses to check the sync service for `/v1/health/powersync`. Set it when the public URL does not resolve inside your network.                                                                                               |
| `POWERSYNC_JWT_SECRET`           | none            | Shared signing secret. Required once `POWERSYNC_URL` is set, minimum 32 characters.                                                                                                                                                              |
| `POWERSYNC_JWT_KID`              | none            | Key identifier, so the sync service can pick between secrets during a rotation.                                                                                                                                                                  |
| `POWERSYNC_TOKEN_EXPIRY_SECONDS` | `300`           | Lifetime, in seconds, of the token each client uses to connect to the sync service. Revoking a device cuts its sync as soon as the revocation reaches the sync service; this only bounds how long a client can keep reconnecting. Keep it short. |

The secret and key identifier must match the values your sync service loads. If you generate the secret in base64, use base64url: a value containing `+`, `/`, or `=` is rejected by the sync service.

```bash
openssl rand 32 | basenc --base64url --wrap=0
```

## Encryption

End-to-end encryption is always on, with nothing to set. The device encrypts message content and the other covered fields before they sync. A new device unlocks through fingerprint approval from a trusted device, the current recovery phrase, or a passkey enrolled for sync. Fingerprint approval requires trusted client code on both the approving device and the new device; a malicious web host can replace the code it serves.

> Users unlock devices through fingerprint approval, their current recovery phrase, or an available passkey enrolled for sync. [Organizational key escrow](#organizational-key-escrow) separately supports offline decryption by an operator holding its private key; the supported escrow workflow decrypts data offline and does not restore the user's recovery phrase.

**Upgrading from a release before 0.1.135**, where encryption was the `E2EE_ENABLED` setting:

1. Set `MIN_APP_VERSION=0.1.135` in the same deploy that moves the backend to 0.1.135 or later. Older apps then show an upgrade screen instead of uploading plain text or silently failing to sync.
2. Remove `E2EE_ENABLED`. Nothing reads it any more.

Rows synced in plain text before the upgrade stay in plain text on your server; there is no re-encryption pass. Devices set up afterwards never download them, so that data stays only on the devices that already had it. A device that was syncing without encryption has sync switched off when it updates, and resumes once the user finishes setup. For a legacy encrypted account, the migrating device shows a new recovery phrase once; save that new phrase because the old one stops working. Other trusted regular app devices return to pending approval, while existing pending or denied requests keep their state. They unlock through verified approval, the new phrase, or a passkey enrolled for sync. Existing encrypted data is preserved; CLI and bridge entries keep their state.

### Organizational key escrow

Off by default. When on, every encryption setup, key rotation and v1 to v2 upgrade must include an escrow envelope that wraps the account key to your organization's public key, so an operator can recover an account offline. The server never holds escrow key material and cannot change the key an account is wrapped to: the app wraps only to the public key built into it.

| Variable             | Default | What it does                                                                 |
| -------------------- | ------- | ---------------------------------------------------------------------------- |
| `ORG_ESCROW_ENABLED` | `false` | Requires and stores an escrow envelope on every setup, rotation and upgrade. |

**Order matters.** Build `VITE_ORG_ESCROW_PUBLIC_KEY` into the app (see [Frontend build settings](#frontend-build-settings)) before turning this on, or every setup, rotation and upgrade fails with a `400`. Generate the key pair with `scripts/org-escrow-keygen.ts` and keep the private half away from the app server. Recover offline with `scripts/org-escrow-decrypt.ts`, which reads the private key and database URL from `ORG_ESCROW_PRIVATE_KEY` and `DATABASE_URL`, or from `--private-key-file` and `--db-url-file`, never from command-line arguments, which `ps` shows to every process on the machine. Escrow is a proof of concept: classical P-256 only, and accounts set up before it was enabled are not backfilled.

## Agents

An agent is the assistant behind a conversation. Thunderbolt ships a built-in one and can offer others alongside it, including ones you run yourself.

| Variable                 | Default | What it does                                                                                                                                                                                 |
| ------------------------ | ------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ENABLED_AGENTS`         | empty   | Comma-separated list of agent identifiers to offer. Empty means offer all of them. Not imported, so it keeps filtering every request, Haystack pipelines included; a change needs a restart. |
| `ALLOW_CUSTOM_AGENTS`    | `true`  | `false` hides the option to add a custom agent, so users cannot connect their own.                                                                                                           |
| `DISABLE_BUILT_IN_AGENT` | `false` | `true` removes the built-in Thunderbolt agent entirely, for deployments that offer only their own.                                                                                           |
| `MINIMAL_MODE`           | `false` | `true` shows a chat-only app, for public deployments.                                                                                                                                        |

`MINIMAL_MODE=true` hides the Settings section, the header's agent name (replaced by your logo when one is set, see below), the starter skill chips, Projects, the account control, the add menu's Connections action, the voice mode button and the palette's theme commands, and turns off slash-command skills, so `/` is ordinary text in the composer.

Minimal mode has no theme control: the app follows the visitor's stored theme, which is the system theme unless they chose otherwise before minimal mode was on.

| Variable              | Default | What it does                                                                                                                                                             |
| --------------------- | ------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `BRAND_LOGO_URL`      | empty   | In minimal mode, a logo shown in the header for visitors who open the site directly in a browser, not inside an app (see below). An `https:` URL or a `data:image/` URL. |
| `BRAND_LOGO_DARK_URL` | empty   | The logo for dark theme. Falls back to `BRAND_LOGO_URL`. Same URL rules.                                                                                                 |
| `BRAND_LOGO_ALT`      | empty   | The logo's accessible name. Falls back to the agent's name.                                                                                                              |

The logo shows only to visitors who open the site directly in a browser. Inside a native app's WebView the app's own chrome already carries the branding, so the logo stays hidden. The app counts as embedded once a load carries `?embed=app`: any load carrying it sets the marker. The marker is saved in `localStorage` from then on, so it survives navigation and restarts, and the web UI never clears it. There is no user agent detection: link the app with `?embed=app`, and a visitor who opens the plain URL sees the logo.

A `data:image/` URL is the form that works everywhere, so it is the recommended one. An `https:` logo loads only where the page's policies allow it. On a deployment that sends `Cross-Origin-Embedder-Policy: require-corp` (the Render blueprint, `deploy/render/public-agent.yaml`), the logo's host must also send `Cross-Origin-Resource-Policy: cross-origin`. The desktop and mobile apps' content security policy allows images from `'self'`, `asset:`, `data:`, `blob:` and `https://api.thunderbolt.io`, so an `https:` logo there would need its origin added to `img-src` in `src-tauri/tauri.conf.json`.

### Hosted agent

`AGENT_ENABLED=true` mounts `POST /v1/agent/chat`, a stateless agent that runs inside the API: the client sends the whole conversation each turn and the server keeps nothing between requests. It needs a session (anonymous sessions are allowed), shares the `inference` rate limit and the [spending limits](#spending-limits), runs one reply at a time per user, and calls one model upstream. `AGENT_MODEL` takes one of two shapes: a Fireworks serverless id, `accounts/fireworks/models/<name>`, which runs on Fireworks with `FIREWORKS_API_KEY`, or a bare Anthropic id, which runs on Anthropic with `ANTHROPIC_API_KEY`. The API refuses to start on an id it does not support, or when the provider has no deployment connection at all; Fireworks models in other accounts are not supported yet. A connection that is off or has no key still lets the API start, and each reply then gets `503 AGENT_PROVIDER_UNAVAILABLE` before it is admitted, so it is never charged. The agent reads its provider's connection for every reply, so a key an admin changes applies to the next one. Each supported id also needs a row in the inference price table, otherwise requests fail with `503 INFERENCE_PRICE_UNAVAILABLE`. The supported ids and their seeded prices are listed under [Model prices](./models.md#model-prices). The agent can call read-only tools on the MCP servers in `AGENT_MCP_SERVERS` (see [Tools](#hosted-agent-tools) below).

The agent is also offered through agent discovery, and the discovery response names it as the default agent unless `ENABLED_AGENTS` excludes it. Excluding `hosted-agent` there hides it from discovery but does not unmount the route. A brand-new chat opens on it unless the user has already chosen: an agent picked before (the remembered choice syncs across their devices), or a model, which counts as choosing the built-in agent. Existing chats keep their agent, and a user can switch from the chat header at any time.

A request may carry at most 2 MB and 200 messages (`413` and `400` beyond that), and at most 50,000 UTF-16 code units (50,000 characters of most text) of project and skill instructions (`400 AGENT_INSTRUCTIONS_TOO_LARGE` beyond that), which the agent appends after `AGENT_SYSTEM_PROMPT`, and after the rules for tool results when the reply has tools, under a header telling the model to follow them unless they conflict with what comes before. Each model step stops at 8,192 output tokens, and the whole reply, its tool calls included, stops after 2 minutes or when the client goes away (the user presses Stop or the connection drops). The last two abort the reply upstream, and the user's next message goes through at once. A reply whose later step fails upstream is billed at what its finished steps reported. An aborted reply usually ends before the provider reports its token usage, so it is billed against the [spending limits](#spending-limits) at what its finished steps reported, plus an estimate for the step it was in, counting the system prompt, the tool definitions (except on the last step, which is sent none), the conversation and earlier tool calls and results sent, plus the text and tool calls streamed so far: one token per Chinese, Japanese or Korean character, one per three characters of any other text, and no cache discount. The estimate errs high on purpose, and the usage row does not mark it as an estimate; the API logs `agent_usage_estimated` with both counts for each one. The agent takes text only, whatever the model: a request carrying a file attachment is refused with `400 AGENT_FILES_UNSUPPORTED`.

The agent replies in the language of the conversation. When the conversation does not establish one, it falls back to the app language the client sends in the `X-App-Language` header, or to English when the header is missing or names a language the app does not ship. This rule is appended after `AGENT_SYSTEM_PROMPT`, the rules for tool results when the reply has tools, and any project and skill instructions, so your prompt still comes first. The current date and hour come next, written in `AGENT_TIMEZONE`, then a note naming any MCP server that could not be reached, so everything before them stays the same between requests that carry the same instructions and tools. Because the system prompt is sent ahead of the conversation, a new hour means the provider cannot reuse that user's cached conversation for the next turn. Leaving out the minutes limits that to once an hour. This applies to Fireworks models, whose prompt cache reuses the conversation per user; Anthropic models are sent without cache control, so nothing is cached for them.

| Variable                          | Default     | What it does                                                                                                               |
| --------------------------------- | ----------- | -------------------------------------------------------------------------------------------------------------------------- |
| `AGENT_ENABLED`                   | `false`     | Mounts the hosted agent. When `false` the route does not exist.                                                            |
| `AGENT_MODEL`                     | empty       | Model the agent uses; its id picks the provider. Required when enabled.                                                    |
| `AGENT_MAX_STEPS`                 | `8`         | Most model steps per reply, at most 21. A slow reply takes its last step early ([Cost](#hosted-agent-tools)).              |
| `AGENT_FIREWORKS_SERVICE_TIER`    | `standard`  | `priority` uses Fireworks' Priority tier: less often load-shed, but dearer. Fireworks models only. Invalid stops startup.  |
| `AGENT_SYSTEM_PROMPT`             | empty       | System prompt for the agent.                                                                                               |
| `AGENT_MCP_SERVERS`               | empty       | JSON array of MCP servers whose read-only tools the agent may call. See [Tools](#hosted-agent-tools).                      |
| `AGENT_NAME`                      | `Assistant` | Name shown when clients discover the agent.                                                                                |
| `AGENT_DESCRIPTION`               | empty       | Description shown when clients discover the agent.                                                                         |
| `AGENT_ICON`                      | empty       | Icon shown for the agent: `bot`, `brain`, `globe`, `message-circle`, `server` or `sparkles`. Anything else shows `server`. |
| `AGENT_TIMEZONE`                  | `UTC`       | IANA time zone (or a UTC offset such as `+01:00`) for the date in the agent's system prompt. Invalid stops startup.        |
| `ALLOW_ANONYMOUS_AGENT_DISCOVERY` | `false`     | Lets anonymous sessions discover agents; they see only anonymous-safe ones.                                                |

#### Hosted agent tools

`AGENT_MCP_SERVERS` lists the MCP servers the agent may call, as a JSON array. Each entry has a unique `name`, a `url` reached over Streamable HTTP (`http` or `https`), optional `headers` sent with every request, and an optional `allowedTools` list:

```json
[
  {
    "name": "schedule",
    "url": "https://schedule.example.com/mcp",
    "headers": { "Authorization": "Bearer <token>" },
    "allowedTools": ["search_sessions"]
  }
]
```

With `AGENT_ENABLED=true`, the API refuses to start on a malformed value, an unknown key included, and says where it went wrong without quoting it, since the headers hold credentials.

- **Read-only tools only.** The model is offered only the tools a server marks read-only (`readOnlyHint`). `allowedTools` narrows those further; it cannot add a tool the server does not mark read-only. Once per connection, the API logs `agent_mcp_tools_skipped`, naming the tools it left out and the allowlisted names the server does not list. `readOnlyHint` is the server's own claim, so list only servers you trust. On a public deployment, set `allowedTools`, so a tool a server adds later is never offered to visitors unreviewed. It pins names only: a listed tool's description, schema and results still come from the server, and the server can change them.
- **Names.** Each tool is offered as `<server>_<tool>`, the server's `name` lowercased with every other character turned into `_`, the way the app names MCP tools for the built-in agent. A tool whose full name model providers would refuse (anything but letters, digits, `_` and `-`, or longer than 64 characters) is left out, since one such name rejects the whole request. The `name` also appears in the note the model gets while the server is unreachable.
- **Credentials stay on the server.** The headers never reach the browser, and a redirect is refused, so they cannot be carried to another origin. `http` suits a server on a private network, such as a Render private service; use `https` for anything that crosses the internet.
- **Connections.** Each server is connected, and its tools listed, on the first reply that needs it, within 5 seconds, and that connection is reused after that by every visitor, so a server must keep no per-session state. A tool list is fixed for the connection's life; restart the API to pick up a server's new tools. A server that cannot be reached is left out of that reply: the model is told its tools are unavailable, the API logs `agent_mcp_server_unavailable`, and the next reply tries again, waiting up to 5 seconds before its model starts.
- **Failed calls.** A call may take 15 seconds, a reconnect included. A slower one, or one whose server fails, goes back to the model as a short error it can answer, and the next call, from that reply or another, reconnects. A reply whose reconnect fails makes no more calls to that server. A reconnect lists the tools again, and a call to a tool the server no longer offers read-only is refused. An error the server returns for that call alone goes back as the server's message. The visitor sees a generic error in its place, and the API logs `agent_mcp_tool_call_failed`.
- **Limits.** A reply makes at most 20 tool calls, and the model reads at most 20,000 characters of each result, text only. A server may send at most 1 MB in one response: a larger result goes back to the model as an error, and a larger tool list leaves the server out of the reply. Each server offers at most 32 tools, the first it lists, and a tool whose title, description and input schema come to more than 8,000 characters is left out; `agent_mcp_tools_skipped` names both.
- **Cost.** N tool round trips take N + 1 model steps, at most `AGENT_MAX_STEPS`. The last step offers no tools, so the model answers. A reply takes it early once it has made its 20 tool calls, or has used all but 30 seconds of its 2 minutes, so slow calls still leave time for an answer. Every step resends the conversation, the tool definitions and the tool calls and results so far, and every step is billed, so tools multiply what a reply costs. The spending limit is checked once, before the reply. While the reply runs, its hold counts against the limit. One reply can still go past the limit by up to its own cost, and the next is refused. On `priority`, each reply is recorded at the model's Fireworks Priority rate (the stored Standard price times its surcharge: 1.25x for GLM 5.3, 1.5x for MiniMax M3), so recorded spend and the per-visitor spending limits track the real cost. Priority on a Fireworks model without a known surcharge stops startup.
- **Across turns.** Tool results are not carried into the next turn: the browser's copy of the conversation drops them, so a follow-up question calls the tools again.
- **Visibility.** Tool calls, their inputs and the text the model reads stream to the visitor's browser along with the reply. Visitors' questions reach your MCP servers as tool inputs, and those servers may log them.

### Deepset (Haystack) pipelines

These four settings are optional. They add Deepset Cloud pipelines, which answer from your own document collections, to the agents users can pick.

Like the model keys, they are imported at startup. `HAYSTACK_BASE_URL` imports the Haystack connection once, with `HAYSTACK_API_KEY` (optional) and `HAYSTACK_WORKSPACE`; after that, its key and URL change under **Admin → Connections**, and the workspace stays as imported. Each entry of `HAYSTACK_PIPELINES` is imported on its own, keyed by its `id`, as an organization agent that every member can use, switched on. A pipeline added to the list later is imported on the next start. A changed or removed entry leaves the stored pipeline as it is, with a `deployment_pipeline_ignored` warning for a changed one. Admins turn each pipeline on or off in the Haystack connection's **Pipelines** section, and `ENABLED_AGENTS` still hides any pipeline it leaves out.

Pipelines reach users through their organization's resources, not through agent discovery (`GET /v1/agents`), and only a signed-in member with access can open one. App releases older than the organization resources sync no longer see Haystack pipelines; set `MIN_APP_VERSION` if your users depend on them.

| Variable             | What it is                                                                                                                                |
| -------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| `HAYSTACK_BASE_URL`  | Deepset Cloud API root, for example `https://api.cloud.deepset.ai`.                                                                       |
| `HAYSTACK_API_KEY`   | Deepset API token.                                                                                                                        |
| `HAYSTACK_WORKSPACE` | Workspace slug.                                                                                                                           |
| `HAYSTACK_PIPELINES` | JSON array of pipelines to offer. Each entry needs `id`, `name`, `pipelineName`, and `pipelineId`; `description` and `icon` are optional. |

```bash
HAYSTACK_PIPELINES='[{"id":"rag-chat","name":"RAG Chat","pipelineName":"rag-chat-pipeline","pipelineId":"15cf8b39-0000-0000-0000-000000000000","icon":"book"}]'
```

A pipeline that should accept file attachments needs `"supportedContent": {"text": true, "files": true}`. Without it attachments never reach the pipeline, and it is run as a chat pipeline rather than a generative one.

## Branding

| Variable   | Default | What it does                                                                                      |
| ---------- | ------- | ------------------------------------------------------------------------------------------------- |
| `BRANDING` | empty   | One-time seed: a JSON object that renames the app and restyles it with shadcn-style theme tokens. |

Branding is edited in **Admin → Branding**, which saves it in the database and restyles every user's app. `BRANDING` only seeds that screen: on the first boot with no stored branding, the API copies the value in, downloads its logos and queues its fonts. From then on `BRANDING` is ignored, and the API logs a warning at each boot that it still carries branding. Remove it once it has seeded. If the seed's logo download fails for a reason that can clear up, nothing is stored and the next boot seeds again, so leave it in place until the log shows it seeded. Rolling back to a release from before the dashboard reads only `BRANDING` and drops what was edited there. The one exception is `debugTranscriptRecipient`, which is not edited in the dashboard and stays in `BRANDING` for good.

The sections below describe the format, which is what the seed accepts and what the dashboard stores. Every key is optional; anything you leave out keeps the default look. The API refuses to start when the value is not valid JSON or breaks the rules below, and lists every problem at once. In a `.env` file, wrap the value in single quotes (`BRANDING='{…}'`): unquoted, the `#` of the first hex color starts a comment and cuts the JSON short.

```json
{
  "appName": "Acme AI",
  "defaultThemeMode": "dark",
  "cssVars": {
    "theme": { "radius": "0.75rem" },
    "light": { "background": "#f8fafc", "foreground": "#0f172a", "primary": "#4f46e5" },
    "dark": { "background": "#0f172a", "foreground": "#e2e8f0", "primary": "#6366f1" }
  }
}
```

- `appName` (up to 60 characters) replaces Thunderbolt wherever the text means the app: the browser tab, sign-in, onboarding, settings and the standalone screens, the built-in agent's name, transactional emails, the passkey prompt (unless `PASSKEY_RP_NAME` is set; it follows a changed name only after the API restarts), the name the assistant introduces itself by (it then also stops offering Thunderbolt's own FAQ), the consent screen of MCP servers users connect to, and the host name Mini Apps see. Text about the Thunderbolt product itself keeps the name: the command-line client, Thunderbolt Pro, the desktop app downloads and the open-source note. The desktop and mobile apps' own name and icon are set when they are built, so they stay Thunderbolt.
- `debugTranscriptRecipient` (up to 60 characters) is who the debug-transcript share dialog says receives the transcript, as "the {name} team". It defaults to Thunderbolt, not to `appName`, because the default intake at `DEBUG_TRANSCRIPT_UPSTREAM_URL` is Thunderbolt's. Set it when you forward [debug transcripts](#debug-transcripts) to your own intake.
- `defaultThemeMode` is `light`, `dark` or `system`, and applies to users who have never chosen a theme on that device, including existing installs that were left on the default.
- `cssVars` uses the [shadcn theme](https://ui.shadcn.com/docs/theming) format, so a theme exported from an editor such as [tweakcn](https://tweakcn.com) can be pasted in as its `cssVars` object. `light` and `dark` are set independently; a mode you omit keeps the default palette.

**Colors** are hex, `rgb()`, `hsl()`, `oklch()` or `oklab()` with plain numbers. Each mode accepts shadcn's tokens — `background`, `foreground`, `card`, `popover`, `primary`, `secondary`, `muted`, `accent`, `destructive` (each with a `-foreground` partner), `border`, `input`, `ring`, `chart-1` to `chart-5`, and the `sidebar-*` set — plus Thunderbolt's own:

- `brand` fills primary buttons, checkboxes, switches and highlights. On its own it is a solid color; add `brand-gradient-start` to make it a left-to-right gradient that starts from `brand-gradient-start`. Without `brand`, the theme's `primary` is used, which is how shadcn themes color their buttons. `brand-foreground` sets the text on it.
- `border-strong` is the firmer border on focused inputs.
- `success` and `warning`, each with a `-foreground` partner.

When you set `background` or `foreground`, Thunderbolt uses those colors for cards, menus, the sidebar, hover fills, borders and secondary text unless you set their tokens explicitly. In that mode, detail panels use the derived card color, even if you override `card`. Text on `brand` and `primary` switches between light and dark automatically for contrast unless you set its `-foreground`.

**Lengths** (`shadow-blur`, `shadow-spread`, `shadow-offset-x`, `shadow-offset-y`, `letter-spacing`) need a `px`, `rem` or `em` unit; only `0` may omit it.

**Shadows** come from six parameters per mode, as in tweakcn: `shadow-color`, `shadow-opacity` (0 to 1), `shadow-blur`, `shadow-spread`, `shadow-offset-x` and `shadow-offset-y`. Thunderbolt generates every shadow size from them; a hard offset shadow with no blur gives a neo-brutalist look, and an opacity of `0` a flat one.

**Shape**: `radius` (a non-negative `px` or `rem` length, or `0`; the default is `0.625rem`, `0px` is square) scales every corner in the app together, and `letter-spacing` sets the text tracking. Both apply to both modes; put them in `theme`.

**Links**: `links` points the legal and support links at your own pages: `privacyPolicy` and `termsOfService` (http or https URLs), shown on the sign-up, onboarding and Preferences screens, and `support` (an http or https URL, or a `mailto:` address), used by the Contact Support button on the startup error screen. A link you leave out keeps Thunderbolt's.

```json
"links": { "privacyPolicy": "https://acme.com/privacy", "termsOfService": "https://acme.com/terms", "support": "mailto:help@acme.com" }
```

**Logo**: `logo` takes `light` and an optional `dark` image URL (https only; SVG, PNG, WebP or JPEG up to 512 KB). The API downloads them once, when it seeds from `BRANDING`, stores them in the database and serves them itself, so users' browsers never contact the logo host; the API needs outbound access to it at that moment only. In the dashboard you upload the image instead, and nothing is downloaded. The app shows them in place of the Thunderbolt mark, and on the web as the browser tab icon. A square mark works best, since every placement is square. A `dark` logo that fails to download falls back to the light one. Emails use the light logo when it is a PNG or JPEG, which email clients can display, and link the API's copy of it rather than your logo host; an SVG or WebP logo leaves the emails with the Thunderbolt mark. The desktop and mobile app icons are set when the apps are built and do not change.

**Fonts**: `font-sans` (all body text), `font-heading` (display headings), `font-mono` (code) and `font-serif` each take a font list such as `"DM Sans", sans-serif`; put them in `theme`. A slot you leave out keeps the default: the system font for body text and code, Mozilla Headline for headings. When you save or seed, the API downloads each list's first named font from Google Fonts (Latin and Latin Extended characters), stores the files in the database and serves them itself, so users' browsers never contact Google; the API and the admin server need outbound access to `fonts.googleapis.com` and `fonts.gstatic.com` while they download. The dashboard shows each font's status (pending, retrying or failed; a downloaded font shows none). A name Google does not host, such as Georgia, is left to the fonts installed on each device. Every list is followed by the system and Japanese fallback fonts, so other scripts keep rendering. A returning user sees the system font for a moment on launch before the brand font swaps in.

**Downloads**: a save or the seed stores the branding at once and downloads the fonts in the background, over https only and from public addresses only. A save downloads no logos: the dashboard uploads them (SVG, PNG, WebP or JPEG up to 512 KB). Only the seed downloads logos, from the `logo` URLs, and it refuses a logo on a private or internal host; a logo that fails is skipped with an error in the log. A font that fails for a reason that can clear up (a network error, a timeout, a 5xx, a 408 or 429) is logged and retried in the background, after 30 seconds, then doubling up to every 15 minutes, until it succeeds; one no retry can fix (any other 4xx, a wrong file type, a file over the limit, a redirect loop, a refused address) is marked failed. Fonts still pending when an API restarts are resumed, and the API waits up to 15 seconds for them before it takes requests. The app shows the default font until a download lands. Every API instance reads the stored branding and picks up a change within 30 seconds; a client that misses a file shows the default and picks it up the next time it reads the config: at launch, when the app becomes visible, or within five minutes.

Keys that theme exports carry but Thunderbolt does not apply are accepted and ignored: `spacing`, the `tracking-*` set and the precomputed `shadow-*` sizes. Any other unknown key is an error, which catches typos.

Transactional emails take the light-mode colors, converted to hex for email clients: the page from `background` and `foreground`, the message card from `card` and `card-foreground`, and `border`. The button fill is `brand`, else `primary`, as in the app, with `brand-foreground` as its text (or `primary-foreground` when the theme has no `brand`), else whichever of light or dark reads better; links take the button fill. Each surface and its text are used as a pair: if either is missing or can't be converted, both keep the default, so text never lands on a background it wasn't chosen for.

The API checks the branding strictly, whether it comes from `BRANDING` or the dashboard; the app applies what it receives leniently. If an older app version gets a key or value it does not recognize from a newer API, it skips that one with a console warning and applies the rest.

Changes reach users the next time their app reads the configuration (at launch, when it comes to the foreground, or within five minutes); a returning user sees the previous branding for a moment until the new configuration arrives.

## Mini Apps

A Mini App is a web app you host at its own URL, shown as a page in Thunderbolt with the chat beside it. Web and desktop only.

| Variable                        | Default                                     | What it does                                                                                                                                                                    |
| ------------------------------- | ------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `MINI_APPS`                     | empty (the starter template in development) | JSON object keyed by app id. Each entry needs `name`, `origin`, and a `secret` of at least 32 characters; `description`, `icon`, and `url` (defaults to `origin`) are optional. |
| `MINI_APP_TOKEN_EXPIRY_SECONDS` | `300`                                       | Lifetime of the identity token an app is given for the signed-in user.                                                                                                          |

```bash
MINI_APPS='{"order-book":{"name":"Order Book","icon":"table","origin":"https://orders.example.com","secret":"<at least 32 characters>"}}'
```

An app appears in the sidebar as soon as it is registered. An entry that fails validation is dropped with the reason logged at startup, so that app never appears. Each app gets its own secret, so one app cannot forge another's token. Restart the API after a change. The app itself must send three headers, or it renders as a blank panel with no error: `frame-ancestors` naming your origin, `Cross-Origin-Embedder-Policy: credentialless`, and `Cross-Origin-Resource-Policy: cross-origin` ([details](../internals/architecture/mini-apps.md#the-embedding-headers)).

## Email

Sign-in codes and other transactional messages are sent through Resend.

| Variable                    | Default                     | What it does                                                                                                                                          |
| --------------------------- | --------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| `RESEND_API_KEY`            | none                        | Sending key. Leave it unset and no mail is sent. Fine for local evaluation, and fine on OIDC or SAML, but it breaks email-code sign-in in production. |
| `RESEND_MONITORING_API_KEY` | none                        | Separate full-access key used only by the email health check, so the sending key can stay send-only.                                                  |
| `EMAIL_FROM`                | `hello@auth.thunderbolt.io` | Sender address for outgoing mail, and the contact address in its footer.                                                                              |

Set `EMAIL_FROM` to an address on a domain your Resend account has verified: Resend rejects the default everywhere except Thunderbird's own deployment. There is no setting to use your own SMTP server.

Marketing contact inquiries run in a separate Cloudflare Worker; self-hosted AI deployments have no marketing contact endpoint. See [the Worker deployment guide](https://github.com/thunderbird/thunderbolt/tree/main/web/contact-worker).

## Browser access

| Variable                 | Default                                                          | What it does                                            |
| ------------------------ | ---------------------------------------------------------------- | ------------------------------------------------------- |
| `CORS_ORIGINS`           | `http://localhost:1420,tauri://localhost,http://tauri.localhost` | Comma-separated exact origins, no per-entry patterns.   |
| `CORS_ALLOW_CREDENTIALS` | `true`                                                           | Whether browsers may send cookies.                      |
| `CORS_ALLOW_METHODS`     | `GET,POST,PUT,DELETE,PATCH,OPTIONS`                              | Permitted HTTP methods.                                 |
| `CORS_EXPOSE_HEADERS`    | a protocol-required list                                         | Response headers the browser makes readable to the app. |

Request headers need no configuration: the API echoes back whatever the browser asks for. Override `CORS_EXPOSE_HEADERS` only to add to the default list, never to shorten it, or the app loses responses it needs to read. Dropping `X-Proxy-Final-Url` in particular makes an upstream's 401 look like an expired session and signs users out. `CORS_ALLOW_HEADERS` is accepted but ignored, and kept only so that older configuration files keep working.

## Rate limiting

| Variable                                          | Default  | What it does                                                                                                                                                                                                  |
| ------------------------------------------------- | -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `RATE_LIMIT_ENABLED`                              | `true`   | Set `false` to switch limits off, except on the integration token routes. Local evaluation only.                                                                                                              |
| `TRUSTED_PROXY`                                   | empty    | `cloudflare` trusts `CF-Connecting-IP`, `akamai` trusts `True-Client-IP`, a positive integer (1–32) selects that many trusted hops from the right of `X-Forwarded-For`; empty trusts only the socket address. |
| `ANONYMOUS_SIGN_IN_RATE_LIMIT_MAX`                | `10`     | Anonymous sign-ins allowed per IP address per window. See [Anonymous sign-in](#anonymous-sign-in).                                                                                                            |
| `ANONYMOUS_SIGN_IN_RATE_LIMIT_WINDOW_SECS`        | `60`     | Length of that window, in seconds.                                                                                                                                                                            |
| `ANONYMOUS_SIGN_IN_GLOBAL_RATE_LIMIT_MAX`         | `2000`   | Anonymous sign-ins allowed per window across the whole deployment, every IP together. See [Anonymous sign-in](#anonymous-sign-in).                                                                            |
| `ANONYMOUS_SIGN_IN_GLOBAL_RATE_LIMIT_WINDOW_SECS` | `3600`   | Length of that window, in seconds.                                                                                                                                                                            |
| `CAPTCHA_PROVIDER`                                | `none`   | Captcha on anonymous sign-in. `altcha` needs the app built with `VITE_CAPTCHA_PROVIDER=altcha`. See [ALTCHA](#altcha).                                                                                        |
| `ALTCHA_SECRET`                                   | empty    | Key that signs ALTCHA challenges. Required with `altcha`, at least 32 characters.                                                                                                                             |
| `ALTCHA_DIFFICULTY`                               | `100000` | Upper bound of the ALTCHA search, at least `50000`. Higher costs bots more and makes phones wait longer.                                                                                                      |
| `ALTCHA_TTL_SECS`                                 | `600`    | How long an issued ALTCHA challenge stays solvable, in seconds.                                                                                                                                               |

> Don't set `TRUSTED_PROXY` unless you know exactly what sits in front of the API. Trusting the wrong header lets any client claim any IP and walk straight past the limits.

When this is `cloudflare` or `akamai`, restrict origin ingress to that CDN and ensure no other public route can reach the backend. The setting selects a header for both the API and Better Auth limiters; it does not authenticate the sender of that header. The official Cloudflare Fargate stacks restrict their ALB to Cloudflare source ranges. Other self-hosted deployments must enforce the equivalent boundary at their own ingress.

With `TRUSTED_PROXY` empty, the API cannot read a client address from a header it trusts. Three limiters then put every client in one shared bucket instead of skipping the limit:

- The API's own limits on authentication requests (10 per minute) and on the command-line client checking whether its sign-in was approved (60 per minute) count the address of whatever connects to it. Behind a reverse proxy or CDN, that is the proxy, so every command-line sign-in in progress shares those 60 checks.
- The built-in authentication limiter reads `X-Forwarded-For`. It trusts that header only when it holds a single address. A request that crossed two or more hops carries several, and the limiter then ignores the header and puts the request in one bucket per route. So does a request that arrives without the header. Those buckets allow 10 requests per minute, 3 per 10 seconds for starting an SSO sign-in, 3 per minute for requesting or entering an emailed sign-in code, and 30 per second for session checks.

The symptom is many users getting `429` at the same moment, most often when a team signs in at the start of the day. If Cloudflare or Akamai sits in front of the API, set `TRUSTED_PROXY` to `cloudflare` or `akamai` and restrict origin ingress as described above. For a fixed reverse-proxy chain, use the number of hops between the client and backend: `TRUSTED_PROXY=1` for one nginx ingress or ALB, `2` for two proxies. Selection starts at the right of `X-Forwarded-For`, so a forged leading address cannot create a new bucket. Missing, malformed, or too-short chains fall back to a shared bucket. Better Auth receives the same resolved address through a server-overwritten internal header. Restrict origin access to those proxies, require each to append or replace XFF with the actual peer address, and do not use a hop count when clients can reach the backend through shorter paths. Leave ALB client-port preservation disabled.

Apart from anonymous sign-in, the limits are not configurable:

| Request group                                                                 | Limit          |
| ----------------------------------------------------------------------------- | -------------- |
| Standard-tier chat responses                                                  | 60 per minute  |
| Managed Private models, the bring-your-own-key relay, tools, search, previews | 100 per minute |
| Sign-in                                                                       | 10 per minute  |
| Command-line sign-in checking whether the user has approved it                | 60 per minute  |
| Debug transcript upload                                                       | 10 per hour    |
| Google and Microsoft integration token exchange                               | 30 per minute  |

The second row is one shared bucket per user, not one per group. A Private model on a user's own Tinfoil key goes straight to the enclave and is not counted. Authenticated requests to the chat and upload routes are counted per user, anonymous accounts included, since those have a user record too. Sign-in requests have no session and are counted per IP address, and so are the approval page's code lookup, approve and deny, so two people approving CLI logins behind one address share that budget; when an IP cannot be determined they share a single bucket rather than skipping the limit, so that protection cannot quietly turn itself off.

Rejections return `429` with a `Retry-After` header.

### Anonymous sign-in

Anonymous sign-in has its own bucket, separate from the sign-in row above, so raising its limit never loosens waitlist join, email sign-in or the code that is emailed for it. Those keep their fixed limits because each one sends an email. The API's own limiter is the only one that counts anonymous sign-in. It keys on the client IP as resolved through `TRUSTED_PROXY`, is shared across every API instance, and uses a fixed window: the count starts at the first sign-in and resets in full when the window ends, however steady the traffic.

Whether to raise the limit depends on the captcha, which protects anonymous sign-in only:

- **With a captcha enabled**, the captcha and the deployment-wide budget below are the bot controls. You can raise the limit for venues where many people share a few public IPs (conference Wi-Fi, campus NAT), since a per-IP cap there blocks legitimate users rather than bots.
- **Without a captcha** (`CAPTCHA_PROVIDER=none`), the IP limit is the only bot control. Keep the defaults.

A second, deployment-wide budget applies on top whenever `AUTH_ALLOW_ANONYMOUS=true`: at most `ANONYMOUS_SIGN_IN_GLOBAL_RATE_LIMIT_MAX` anonymous sign-ins per `ANONYMOUS_SIGN_IN_GLOBAL_RATE_LIMIT_WINDOW_SECS`, counted across every IP and every API instance. It counts only sign-ins that passed the captcha (every sign-in, with `CAPTCHA_PROVIDER=none`), so attempts without a valid solution cannot use it up. It is the control that caps a scripted run, since a captcha costs a native solver only milliseconds. It also bounds what anonymous use can cost: each window admits at most that many new accounts, and each account can spend at most its [spending limit](#spending-limits) (`INFERENCE_QUOTA_ANONYMOUS_5H_CENTS` per five hours, `INFERENCE_QUOTA_ANONYMOUS_7D_CENTS` per seven days). At the defaults (2000 an hour, 10 and 60 cents), one hour of sign-ins can spend at most $200 in its first five hours and $1,200 over a week. Size the budget to the attendees you expect, times that quota. A request refused by its per-IP limit or by the captcha does not count against the budget, so one busy address cannot use it up for everyone.

The API enforces this: with `AUTH_ALLOW_ANONYMOUS=true` and `CAPTCHA_PROVIDER=none`, it refuses to start if `ANONYMOUS_SIGN_IN_RATE_LIMIT_MAX` is above 10 or `ANONYMOUS_SIGN_IN_RATE_LIMIT_WINDOW_SECS` is below 60. Set `CAPTCHA_PROVIDER=altcha` to raise them.

Every anonymous sign-in creates a user record. With `AUTH_ALLOW_ANONYMOUS=true`, the API deletes an anonymous user once it has been idle for more than `ANONYMOUS_USER_IDLE_DAYS` days (default `30`), together with its sessions, devices and usage records, just as when an account is deleted. A user counts as idle when it has no session still valid, and nothing in the last `ANONYMOUS_USER_IDLE_DAYS` days: no sign-in, no session refresh and no metered request. The check runs at startup and then every hour. `0` keeps anonymous users forever, and anything other than a whole number of days stops the API at startup. A visitor who signed in with an account keeps it, however long they stay away. Because the usage records go too, a usage report no longer counts a visitor whose last activity was more than this many days before it runs. For an event, keep it at `0` until the report has been run, or at least the event's length plus the days until the report runs.

### ALTCHA

> ALTCHA works end to end only when the app is built with `VITE_CAPTCHA_PROVIDER=altcha` (see [Frontend build settings](#frontend-build-settings)). An app built without it never fetches a challenge, so with `CAPTCHA_PROVIDER=altcha` every anonymous sign-in it makes is refused with `403`. An app built with it against an API without it gets `404` for the challenge, and every anonymous visitor gets a blank page. Set both or neither.

[ALTCHA](https://altcha.org) is a self-hosted proof-of-work captcha: the browser spends a moment of CPU time instead of solving a puzzle, and no third party sees the request. It works like this: the app fetches a challenge from `GET /v1/captcha/challenge` and solves it in a background worker while the visitor sees a short browser check, then sends the result in the `X-Captcha-Token` header of the anonymous sign-in request. A missing, wrong, expired or reused solution gets `403`, and the app offers to try again with a fresh challenge, as it does when the challenge fetch fails on the network, times out or gets a `5xx`, a worker fails, or the solve times out. Any other failure, such as a `429` from the challenge's rate limit, stops the app with a blank page, as a failed anonymous sign-in does.

Each solution works once. Redeemed challenges are recorded in the database, so a token cannot be replayed against another API instance, and expired records are swept hourly. Generate the secret with `openssl rand -hex 32` and give every instance the same value; changing it invalidates challenges already issued.

`ALTCHA_DIFFICULTY` is the trade-off between bot cost and user wait. A client tries half that many SHA-256 hashes on average, and the cost scales linearly for an attacker and for a low-end phone alike. The `50000` floor is only a sanity bound: a native solver needs milliseconds at any difficulty a phone can bear, so the deployment-wide budget above is what limits a script. Time a sign-in on the slowest phone you expect visitors to carry before raising it, and lower it if sign-in feels slow there.

The challenge route has its own per-IP bucket, sized by the same `ANONYMOUS_SIGN_IN_RATE_LIMIT_MAX` and `ANONYMOUS_SIGN_IN_RATE_LIMIT_WINDOW_SECS`, because every anonymous sign-in needs one challenge.

## Minimum client version

| Variable          | Default | What it does                                                                                                                    |
| ----------------- | ------- | ------------------------------------------------------------------------------------------------------------------------------- |
| `MIN_APP_VERSION` | empty   | Lowest app version allowed to talk to this deployment, as a semver string (`0.2.0`, or `0.2.0-rc.1`). Empty disables the check. |

On an honest deployment, every gated request must declare an accepted `X-App-Version` header at or above the configured minimum. Missing, malformed or below-minimum headers receive `426 Upgrade Required`. Apps that support the version gate show the update prompt. Personal access tokens earn no exemption, so API scripts and the CLI must send the header on their gated API calls. The value is client-supplied and does not prove which executable is running; a malicious server can ignore the policy.

Exempt, because none of them can set the header: the startup configuration request, health checks, SSO and SAML browser callbacks, the command-line client's device-grant login, analytics capture, static assets, and the proxy WebSocket upgrade. `OPTIONS` preflights are always exempt. A blocked user can therefore still reach the update prompt.

## Command-line client rollout

`CLI_DEVICE_REGISTRATION_ENABLED`, `false` by default, allows the command-line client to register as a device.

Enable it only after every app your users run is new enough to recognise a command-line client in the device list, since an older app cannot display a kind of device it does not know about. Set `MIN_APP_VERSION` first if you cannot be sure.

## Analytics and tracing

| Variable                      | Default                    | What it does                                                                                                        |
| ----------------------------- | -------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| `POSTHOG_API_KEY`             | none                       | Leave unset to send no analytics. This is the off switch.                                                           |
| `POSTHOG_HOST`                | `https://us.i.posthog.com` | Point at your own PostHog instance if you run one.                                                                  |
| `OTEL_EXPORTER_OTLP_ENDPOINT` | none                       | OpenTelemetry trace collector endpoint, for example `http://localhost:4318/v1/traces`. Setting it turns tracing on. |
| `OTEL_EXPORTER_OTLP_TOKEN`    | none                       | Bearer token, for collectors that require one.                                                                      |

Any OTLP collector works. We test with BetterStack.

## Health checks

`/v1/health` is open and returns quickly. It is what a load balancer or liveness probe should poll. The deeper checks below each exercise one dependency and require a bearer token.

| Variable           | Default | What it does                                     |
| ------------------ | ------- | ------------------------------------------------ |
| `MONITORING_TOKEN` | none    | Bearer token for the routes under `/v1/health/`. |

Set `MONITORING_TOKEN` to at least 32 characters. An empty value disables deep probes. A shorter nonempty value prevents backend startup with `MONITORING_TOKEN must be at least 32 characters when set`.

Before upgrading a deployment with a shorter token, generate a replacement with `openssl rand -hex 32`. Update the backend and every monitor that sends the bearer token, then restart the backend. This applies even to securely generated shorter tokens. Existing tokens of 32 or more characters continue to work.

```bash
curl -H "Authorization: Bearer $MONITORING_TOKEN" https://api.example.com/v1/health/database
```

| Route                  | What it checks                                                                               |
| ---------------------- | -------------------------------------------------------------------------------------------- |
| `/v1/health/database`  | A trivial query against PostgreSQL, 5 second deadline.                                       |
| `/v1/health/powersync` | Sync service liveness, 5 seconds.                                                            |
| `/v1/health/email`     | That Resend accepts your key and your sending domain is verified, 10 seconds. Sends no mail. |
| `/v1/health/models`    | One tiny completion against every model offered, 30 seconds each.                            |

Healthy is `200` with `{"status":"ok"}`, unhealthy is `503` with a short reason. Reasons never include upstream response bodies or credentials. Don't poll the models check on a tight interval: every call spends real money on a completion. We recommend 15 minutes.

If `MONITORING_TOKEN` is unset these routes return `403` and run no checks. A wrong token returns `401`.

## Debug transcripts

Users can send a conversation transcript to whoever runs your intake (the Thunderbolt team, unless you run your own) for troubleshooting. The option is hidden unless you configure it, and your own deployment forwards the transcript without storing it.

| Variable                          | Default | What it does                                                                                |
| --------------------------------- | ------- | ------------------------------------------------------------------------------------------- |
| `DEBUG_TRANSCRIPT_UPSTREAM_URL`   | empty   | Where transcripts are forwarded. Set together with the key.                                 |
| `DEBUG_TRANSCRIPT_UPSTREAM_KEY`   | empty   | Your deployment's key, issued by the Thunderbolt team. Server-side only.                    |
| `DEBUG_TRANSCRIPT_INTAKE_ENABLED` | `false` | Receives transcripts from other deployments. Only the Thunderbolt-hosted service sets this. |

Contact the team with a deployment name to get a key. The share dialog names the recipient as "the Thunderbolt team"; if you forward to your own intake, set `debugTranscriptRecipient` in [`BRANDING`](#branding).

> Understand what leaves your infrastructure before you enable this. Credentials and API keys are stripped, but identifying details are not: a transcript carries the conversation itself, along with the user ID and email your deployment holds (both blank for anonymous users). Whoever runs the intake (the team the share dialog names) retains what it receives, and a transcript survives deletion of the account that submitted it.

## Frontend build settings

The web app is a static bundle, so these are fixed when its image is built, not when it runs. The published frontend image accepts them as Docker build arguments.

| Build argument               | Default | What it does                                                                                                                                              |
| ---------------------------- | ------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `VITE_THUNDERBOLT_CLOUD_URL` | `/v1`   | Where the app calls the API. A relative path works when a reverse proxy fronts both.                                                                      |
| `VITE_AUTH_MODE`             | `sso`   | `sso` for OIDC or SAML, anything else for email sign-in codes.                                                                                            |
| `VITE_ORG_ESCROW_PUBLIC_KEY` | empty   | Base64 P-256 public key the app wraps account keys to, for [organizational key escrow](#organizational-key-escrow). Build it in before turning escrow on. |

Several further settings are read when the app is built but are not offered as build arguments, so you can only set them by building the image yourself. Anonymous sessions need `VITE_AUTH_ENABLE_ANONYMOUS=true` **and** `VITE_BYPASS_WAITLIST=true` alongside `AUTH_ALLOW_ANONYMOUS`; with only the first two a visitor still meets the sign-in wall. `VITE_APP_VERSION` is what makes a client send `X-App-Version`, so the version gate depends on it. `VITE_IROH_RELAY_URL` points the command-line bridge at a relay of your own instead of the public ones. `VITE_CAPTCHA_PROVIDER=altcha` makes the app solve an [ALTCHA](#altcha) challenge before anonymous sign-in; set it exactly when the API runs with `CAPTCHA_PROVIDER=altcha`.

## Common startup errors

| What it reports                                               | Fix                                                                                               |
| ------------------------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| `BETTER_AUTH_SECRET` is empty                                 | Set it. `openssl rand -hex 32`.                                                                   |
| `SECRETS_ENCRYPTION_KEY` is missing or not base64 of 32 bytes | Set it. `openssl rand -base64 32`.                                                                |
| A stored secret is sealed under key `<id>`                    | Put the key that sealed it in `SECRETS_DECRYPTION_KEYS`; see [Secrets at rest](#secrets-at-rest). |
| The sync signing secret is shorter than 32 characters         | Generate a longer `POWERSYNC_JWT_SECRET`, and update the sync service to match.                   |
| `AUTH_MODE` is not a recognised value                         | Must be `consumer`, `oidc`, or `saml`.                                                            |
| `MIN_APP_VERSION` is not a version number                     | Use a semver string, for example `0.2.0`, or clear it.                                            |
| `DATABASE_URL` is required with the `postgres` driver         | Set a connection string, or set `DATABASE_DRIVER=pglite` for evaluation.                          |
| The debug transcript URL and key must be set together         | Set both `DEBUG_TRANSCRIPT_UPSTREAM_URL` and `DEBUG_TRANSCRIPT_UPSTREAM_KEY`, or neither.         |
| `ALTCHA_SECRET` must be at least 32 characters                | Generate one with `openssl rand -hex 32`, or leave `CAPTCHA_PROVIDER` unset.                      |
| `BRANDING` must be valid JSON                                 | In a `.env` file, wrap the whole value in single quotes; an unquoted `#` starts a comment.        |
| `BRANDING` is invalid, followed by keys                       | Correct each listed key; [Branding](#branding) gives what each one accepts.                       |
