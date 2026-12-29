# Authentication

Every credential resolves to a Better Auth session. Everything downstream (the `auth: true` route macro, PowerSync token issuance, device binding) only ever sees the session, and only a session whose user has access to the organization: the `identity()` plugin refuses the rest ([identity-and-access.md](../../docs/internals/architecture/identity-and-access.md)). Anonymous sessions are not members and pass through unchanged.

| Credential               | Minted by                                         | Plugin / gate                                       | Documented in                                            |
| ------------------------ | ------------------------------------------------- | --------------------------------------------------- | -------------------------------------------------------- |
| Email OTP session        | `POST /v1/api/auth/sign-in/email-otp`             | `emailOTP` plugin                                   | [below](#email-sign-in-otp-bound-to-a-challenge-token)   |
| Enterprise SSO session   | `/v1/api/auth/sso/*`                              | `AUTH_MODE=oidc` or `saml`                          | [OIDC](./oidc-local-dev.md), [SAML](./saml-local-dev.md) |
| CLI device-grant session | `POST /v1/api/auth/device/token`                  | `deviceAuthorization` plugin                        | [below](#the-cli-device-grant-rfc-8628)                  |
| Anonymous session        | `POST /v1/api/auth/sign-in/anonymous`             | `AUTH_ALLOW_ANONYMOUS=true`                         | [below](#anonymous-sessions)                             |
| Personal access token    | `x-api-key` header, resolved to its owner         | `apiKey` plugin                                     | [pat-lifecycle.md](./pat-lifecycle.md)                   |
| Passkey session          | `POST /v1/api/auth/passkey/verify-authentication` | `passkey` plugin, `PASSKEY_ENABLED` + consumer mode | [below](#passkeys)                                       |

The stack is assembled in [`backend/src/auth/auth.ts`](../src/auth/auth.ts), mounted at `basePath: '/v1/api/auth'`.

## The session layer

`createAuth` is a factory, not a singleton, so tests inject their own database and email senders (`AuthEmailDeps`) instead of `mock.module()`, which leaks across files in the same Bun worker.

Sessions carry three fields beyond Better Auth's own:

| Field              | Why it exists                                                                                                                      |
| ------------------ | ---------------------------------------------------------------------------------------------------------------------------------- |
| `user.isNew`       | Cleared by the sign-in after-hook.                                                                                                 |
| `user.isAnonymous` | Exposed on the session so the PowerSync route guard needs no extra query.                                                          |
| `session.deviceId` | Binds a session to one device. See [powersync-account-devices.md](../../docs/internals/architecture/powersync-account-devices.md). |

### Bearer tokens are signed, and the signature is not optional

A credential is `rawSessionToken.base64Signature`, the same value Better Auth puts in the session cookie. The `bearer` plugin runs with `requireSignature: true` and checks the signature before looking the session up. **A bare session token, read out of the database or out of a `/device/token` response body, will not authenticate.**

[`bearer-token.ts`](../src/auth/bearer-token.ts)'s `verifySignedBearerToken` mirrors the check (HMAC-SHA256 over the raw token, `timingSafeEqual` on the digests) for routes needing the raw token: the CLI device endpoints in [`api/account.ts`](../src/api/account.ts) verify with `settings.betterAuthSecret`, then read the session row directly.

### Mounting and rate limits

Routes opt in with the `auth: true` macro from [`elysia-plugin.ts`](../src/auth/elysia-plugin.ts), which mounts Better Auth with `.all('/api/auth/*')`. Not Elysia's `.mount()`: it short-circuits before `onBeforeHandle` and would silently bypass the IP rate limiter `index.ts` passes in.

| Limiter                                      | Scope                                   | Budget                                            |
| -------------------------------------------- | --------------------------------------- | ------------------------------------------------- |
| `createAuthIpRateLimit` (the `auth` IP tier) | DB-backed; holds across replicas        | See [rate-limiting.md](./rate-limiting.md)        |
| Better Auth's own                            | In-memory, single-instance defence only | 10 requests / 60s; `/get-session` relaxed to 30/s |

Both read the client IP through `TRUSTED_PROXY` (`getTrustedIpHeaders(settings.trustedProxy)` feeds Better Auth's `ipAddressHeaders`). `createAuth` warns at startup when it is unset in production: `x-forwarded-for` is spoofable without a proxy in front, so the limiter would key on attacker-supplied values.

`trustedOrigins` always includes `tauri://localhost` (the desktop and mobile origin) and the backend's own origin, so the SSO desktop callback can be a `callbackURL`.

## Email sign-in: OTP bound to a challenge token

```text
POST /v1/waitlist/join           { email }         → { success: true, challengeToken? }
   (email arrives: 8-digit code + /auth/verify link)
POST /v1/api/auth/sign-in/email-otp                → session
   headers: x-challenge-token: <challengeToken>
```

`AUTH_MODE=consumer` configures neither `emailAndPassword` nor any `socialProviders`: the only credential is an 8-digit code, sent as both a code to type and a link to click. A code alone is guessable without touching the victim's browser, so the **challenge token** binds it to the client session that asked for it.

### The challenge token

One row per email in `otp_challenge` ([`otp-challenge-schema.ts`](../src/db/otp-challenge-schema.ts)), `email` unique, deleted by the sign-in after-hook and otherwise expiring with the code (`otpExpirySeconds = 600`, [`otp-constants.ts`](../src/auth/otp-constants.ts)).

`getOrCreateOtpChallenge` ([`otp-challenge.ts`](../src/dal/otp-challenge.ts)) is **first-writer-wins**: `ON CONFLICT ... DO UPDATE ... WHERE expires_at < now()`, then reads the row back rather than returning what it wrote, so two instances racing on one address hand out the same token. Both callers use it: `/v1/waitlist/join`, and `sendVerificationOTP` when a client hits Better Auth's send-OTP endpoint directly.

Two hooks in `auth.ts`, scoped to `/sign-in/email-otp`:

- **before**: missing `x-challenge-token` or `email` is `UNAUTHORIZED` (`Challenge token required`); a token with no live row for that email is `UNAUTHORIZED` (`Invalid challenge token`). The token is deliberately _not_ consumed here, so Better Auth's 3-attempt counter still gets its three attempts. It then re-checks the waitlist: an address with no `user` row and no `approved` entry is refused even with a valid token.
- **after**: deletes the challenge rows for that email, clears `isNew` on first sign-in.

A separate table rather than a field on the `verification` row, because `/v1/waitlist/join` issues the token before Better Auth is involved, and it must outlive individual attempts so the attempt counter is what stops a guessing client.

### Defence in depth

| Control                   | Where                                                                    | Why                                                                                               |
| ------------------------- | ------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------- |
| 8-digit code              | `otpLength: 8` in `auth.ts`                                              | 100M keyspace                                                                                     |
| 3 attempts                | `allowedAttempts: 3`                                                     | Better Auth returns `TOO_MANY_ATTEMPTS` past this                                                 |
| `resendStrategy: 'reuse'` | `auth.ts`                                                                | A resend reuses the existing code, so it cannot reset the attempt counter                         |
| 15s per-email cooldown    | `defaultCooldownMs` in [`waitlist/routes.ts`](../src/waitlist/routes.ts) | Blocks rapid code cycling; recorded before any async work so concurrent requests cannot both pass |
| Challenge token           | `otp_challenge` + the before-hook                                        | Binds the code to the requesting client                                                           |

The cooldown map is per-instance, in-memory, pruned past 1000 entries.

`otpLength` and the header name are duplicated on the client in [`src/lib/constants.ts`](../../src/lib/constants.ts). Changing either means changing both.

### The magic link is the same code

`buildVerifyUrl` ([`utils.tsx`](../src/auth/utils.tsx)) builds `${appUrl}/auth/verify?email=…&otp=…&challengeToken=…`. There is no second verification endpoint: [`magic-link-verify.tsx`](../../src/components/magic-link-verify.tsx) reads the three params and calls the same `signIn.emailOtp` with the same header. The host is always the app URL, so iOS Universal Links and Android App Links route it into the installed app.

### What the client must do

```text
authClient.signIn.emailOtp({ …, fetchOptions: { headers: authRequestHeaders({ [challengeTokenHeader]: token }) } })
```

See [`use-sign-in-form-state.ts`](../../src/components/sign-in/use-sign-in-form-state.ts) and [`use-waitlist-state.ts`](../../src/waitlist/use-waitlist-state.ts). Better Auth merges a per-call `headers` object with the client's headers, and `buildFetchOptions` adds `X-App-Version` to every request in `onRequest`, so the [app version gate](../../AGENTS.md#app-version-gate) always sees it.

Sign-in errors: `OTP_EXPIRED`, `INVALID_OTP`, `TOO_MANY_ATTEMPTS` (Better Auth), plus the before-hook's 401s; display mapping in [`otp-error-messages.ts`](../../src/lib/otp-error-messages.ts). `/v1/waitlist/join` answers `429 { error: 'code_already_sent' }` inside the cooldown, otherwise always `{ success: true }`. `challengeToken` is present only for an address allowed to sign in, so the response does not disclose account existence.

### The waitlist is always on

`sendVerificationOTP` runs the waitlist check regardless of `WAITLIST_ENABLED` ([configuration.md](../../docs/self-hosting/configuration.md)). A new address gets a `pending` entry and the "joined" email; a still-pending address gets the "not ready" email, and a `removed` one (taken off the list by an admin) goes back to `pending` and gets the "joined" email again. Neither reply carries a code, and `deletePersistedSignInOtp` removes the one Better Auth already wrote to `verification`, which would otherwise exist for an account not allowed to use it.

Addresses matching `isAutoApprovedDomain` skip straight to approved. Addresses `admitsWithoutWaitlist` allows (`BOOTSTRAP_ADMIN_EMAILS`, a usable invitation, an enrollable org domain, or open sign-up) skip the waitlist entirely and get no waitlist row.

Email locale comes from the `X-App-Language` header on the triggering request, never a stored column. Call-shape traps: [transactional email in AGENTS.md](../../AGENTS.md#transactional-email-backend).

## Enterprise SSO

`AUTH_MODE=oidc` or `saml` swaps the login page for an IdP redirect; `buildSsoPlugins` throws at startup if the mode's env vars are missing. Setup and the web redirect chain: [oidc-local-dev.md](./oidc-local-dev.md), [saml-local-dev.md](./saml-local-dev.md).

A deployment can have several SSO connections, OIDC and SAML mixed ([identity and access](../../docs/internals/architecture/identity-and-access.md#sso-connections)). Each is an `sso_provider` row paired with an `identity_connection` row. At boot, `ensureEnvSsoConnection` writes the env-configured IdP as the provider `sso` and its connection `sso`, so an existing deployment and the callback URLs its IdP knows (`/sso/callback/sso`, `/sso/saml2/sp/acs/sso`) keep working. The env stays authoritative for that one row: an env change applies at the next restart. Other connections come from `createSsoConnection`, which only server-side admin code calls. Client secrets sit in `sso_provider.oidc_config` in plain text, where the SSO plugin reads them. That includes the env OIDC client secret, which `ensureEnvSsoConnection` copies there at boot, and every secret an admin adds. A connection's IdP origin must be in `TRUSTED_ORIGINS`, because the plugin fetches OIDC discovery only from trusted origins.

SSO mode passes a `resolveUser` hook to the `sso` plugin (`resolveSsoUser` in [`identity/sso.ts`](../src/identity/sso.ts)). The hook runs on every SSO sign-in, before Better Auth looks the identity up. It records which connection the sign-in came through, for admission, and lets an identity that already has an account on that connection through to its own user. This keeps a returning user signing in to their own account even after the IdP changes their email to another user's address. On a connection without SCIM, a new identity whose email matches an existing user links to that user only when the connection claims the email's verified domain, or when an admin approved the link in the review queue. Otherwise the sign-in is refused with `LINK_REVIEW_PENDING` and a review is opened. A matching email never links on its own, so a connection an admin creates can't take over a user it has no claim on. See [Linking](../../docs/internals/architecture/identity-and-access.md#linking). On a connection with SCIM, it signs the identity into the user of the SCIM record whose `externalId` equals the connection's match claim (`oid` for Entra, `sub` otherwise), and refuses a deactivated or deleted record. It never links by email on a connection with SCIM, and never to a user a SCIM connection manages, whatever connection the identity arrives on: an IdP-managed member is reached only through their SCIM record. It never links when an OIDC id_token or userinfo says `email_verified` is false (boolean `false` or the string `"false"`), and that sign-in fails with "account not linked". SAML has no such claim. A new email creates a user, except that a new identity whose email no user holds is refused with `SSO_EMAIL_UNVERIFIED` when the IdP says `email_verified` is false, and with `SSO_DOMAIN_CLAIMED_ELSEWHERE` when another connection claims the email's verified domain.

A user the IdP creates is stored with `emailVerified: false`, because we do not use the IdP's claim to verify. That user keeps signing in while the IdP sends the same subject (OIDC) or NameID (SAML), since Better Auth finds the account by that ID first. A changed ID is a new identity, so it goes through the linking rules above.

For an OIDC IdP that reports `email_verified` false, the fix is at the IdP: mark the address verified. Keycloak marks an address verified only when the realm requires "Verify email" or an admin ticks "Email verified". When Keycloak loads users from LDAP, it sends `email_verified` false unless "Trust Email" is turned on in the LDAP user federation settings, so turn it on.

What we trust is a connection an operator or admin created on the server, and only after Better Auth has checked the SAML signature or the OIDC id_token. Better Auth does not trust a provider by name for SSO, so without the hook the plugin would refuse every user who first signed in by email code with "account not linked"; with it, those users reach the linking rules instead.

Only those connections may sign in. Better Auth still reads `sso_provider` rows, which older releases let any signed-in user add through `/sso/register`, and a row's owner controls its IdP: with `resolveUser` in place, that IdP would sign them in as any verified user. So in SSO mode the before-hook in `createAuth` (`isForeignSsoRequest`) refuses every SSO route except sign-in, the OIDC callback, the SAML ACS and the SP metadata, and refuses those unless they name the provider of a connection that isn't retired. Sign-in must name the provider: the plugin's own routing by email domain would find any row. `providersLimit: 0` refuses `/sso/register` to every caller even if that check regresses. Operators delete the old rows ([upgrading](../../docs/self-hosting/upgrading.md#single-sign-on-changes)).

The login screen finds the connection with `POST /v1/sso/discover` ([`identity/sso-routes.ts`](../src/identity/sso-routes.ts)): the only connection, else the one whose `org_domain` claims the email's domain, else all of them, shown as one button each. It decides from the domain alone, so it never says whether an address is a member. In SSO mode, email-code sign-in lives at `/sign-in/email-code`, for people no IdP manages (an invitee, a break-glass admin); the email-code gates decide who may use it. The email step, the connection list and `/sso-error` link to it. With one connection the app goes straight to the IdP and shows no link first, so a break-glass admin must know the URL in advance: an IdP that is down never redirects back to `/sso-error`.

SAML refuses a response that carries no `InResponseTo`, which is a login started at the IdP dashboard. `SAML_ALLOW_IDP_INITIATED=true` turns that on (`saml.allowIdpInitiated`). `saml.idpInitiatedCallbackUrl` is `APP_URL`: such a response has no RelayState, so without it Better Auth redirects, accepted or refused, to the API origin instead of the app.

Both sign-in requests send `errorCallbackURL`, because Better Auth sends a failed login to its own `/error` page on the API host when it is missing. The web app sends `/sso-error` ([`sso-error.tsx`](../../src/components/sso-error.tsx), which maps the `error` code to copy and never shows it raw). A sign-in the access check refuses arrives there with its code (`ACCESS_BLOCKED`, `ACCESS_DEPROVISIONED`, `ACCESS_NOT_MEMBER`, …), as does `SSO_USER_RESOLUTION_FAILED` when the hook throws. `desktop-initiate` sends the `desktop-callback` URL, which forwards `error` to the loopback instead of looking for a session. SAML sends an unlinkable account to the callback URL, not the error URL, and a refused IdP-initiated response (`unsolicited_response`) to `APP_URL`, so `useAuthGate` turns an `?error=` on `/` into `/sso-error`. A login attempt whose state expired still ends on Better Auth's own `/error` page; `onAPIError.errorURL` would cover that and is not set.

The hook runs inside a database transaction and Better Auth refuses to call it otherwise. The Drizzle adapter runs with `transaction: true` in every mode: SCIM needs it too, and the identity plugin's sign-in writes (membership, source, audit event) must commit together. Code inside a Better Auth hook reads and writes through `getCurrentAdapter`, never the root Drizzle `db`, which deadlocks on PGlite while the transaction is open.

### The desktop bridge (Tauri)

```text
app  → start_oauth_server (Rust) binds a loopback port
     → system browser opens /v1/api/auth/sso/desktop-initiate?loopback_port=N&provider_id=P
         → backend POSTs Better Auth /sign-in/sso, forwards its Set-Cookie headers,
           sets a nonce cookie, 302s the browser to the IdP
     → IdP authenticates, Better Auth 302s to /v1/api/auth/sso/desktop-callback?loopback_port=N
         → `isolateDesktopSsoSessionCookie` moves the minted session out of `better-auth.session_token`
           into a short-lived `thunderbolt_desktop_sso_session` cookie scoped to `/desktop-callback`
         → `/desktop-callback` reads and clears that handoff cookie and 302s to
           http://127.0.0.1:N/?token=…
     → Rust server emits `oauth-callback`; the app stores the token
```

Tauri cannot use the web chain: WKWebView drops cookies across the cross-origin redirects. Desktop follows RFC 8252 (system browser plus loopback listener), bridged by two endpoints in [`sso-desktop-callback.ts`](../src/auth/sso-desktop-callback.ts). Client half: [`sso-loopback.ts`](../../src/lib/sso-loopback.ts), reached from [`use-sso-sign-in-state.ts`](../../src/components/sso-sign-in/use-sso-sign-in-state.ts), which branches on `isTauri()`. A desktop build from before SSO connections sends no `provider_id` and gets the env provider.

- **Port allowlist, hard-coded on both sides.** `allowedLoopbackPorts = {17421, 17422, 17423}` in `sso-desktop-callback.ts` must match `OAUTH_PORTS` in [`src-tauri/src/commands.rs`](../../src-tauri/src/commands.rs), and those ports are the redirect URIs registered in the Google and Microsoft OAuth consoles. A port off the list returns a 400 HTML error page, not a redirect.
- **The nonce cookie is HMAC-bound to the callback parameters.** `thunderbolt_desktop_sso_nonce` is `HttpOnly; SameSite=Lax; Path=/v1/api/auth/sso; Max-Age=600` (plus `Secure` when initiate arrived over HTTPS), set only by `desktop-initiate`, verified against `callback_state`, and cleared by `desktop-callback`.
- **The desktop session never touches the browser's `better-auth.session_token` cookie.** `isolateDesktopSsoSessionCookie` (called from [`elysia-plugin.ts`](../src/auth/elysia-plugin.ts) on `/v1/api/auth/sso/*` redirects targeting `/desktop-callback`) rewrites Better Auth's `Path=/` session cookie into `(__Secure-)?thunderbolt_desktop_sso_session` (`HttpOnly; SameSite=Lax; Path=/v1/api/auth/sso/desktop-callback; Max-Age=120`) and `/desktop-callback` reads only that cookie before clearing it. Without this isolation, signing in on desktop would overwrite an active web session (or leave the desktop's session in the browser jar for a later web visit), putting both clients on one session whose write-once `deviceId` (THU-873) can only bind to one device.
- **Both routes are a no-op under `AUTH_MODE=consumer`.** `createSsoDesktopCallbackRoutes` returns an empty router, so `desktop-initiate` 404s rather than failing later with a confusing 502.
- **`desktop-initiate` calls Better Auth over HTTP** at `settings.betterAuthUrl` rather than through the internal API, which keeps it working behind a reverse proxy and uncoupled from Better Auth internals, at one network hop.
- `/v1/api/auth/sso` is in `appVersionExemptPrefixes` ([`app-version.ts`](../src/middleware/app-version.ts)): browser redirects carry no `X-App-Version`, and the gate is fail-closed.

## The CLI device grant (RFC 8628)

```text
POST /v1/api/auth/device/code    { client_id }            → device_code, user_code, interval, expires_in,
                                                            verification_uri, verification_uri_complete
user opens ${APP_URL}/device (or the verification_uri_complete link / QR) and approves
POST /v1/api/auth/device/token   { grant_type: urn:ietf:params:oauth:grant-type:device_code, … }
                                                          → 400 authorization_pending | slow_down
                                                          → 200 + set-auth-token: <signed bearer>
```

`thunderbolt login` has no browser, so it uses Better Auth's `deviceAuthorization` plugin with `verificationUri: ${appUrl}/device`, derived from `APP_URL` so a self-hoster's frontend is used with nothing hard-coded. `DEVICE_AUTH_EXPIRES_IN` (`30m`) and `DEVICE_AUTH_INTERVAL` (`5s`) are in [configuration.md](../../docs/self-hosting/configuration.md). With rate limiting on, the polls draw from the fixed `device-token` tier, 60 a minute per IP ([rate-limiting.md](rate-limiting.md)), whatever the interval (how many logins that covers: [configuration.md](../../docs/self-hosting/configuration.md#tokens-and-cli-sign-in)). Past that, polling gets `429`, and the CLI slows down and keeps polling. A `5xx` also keeps it polling, except Better Auth's own JSON `server_error` body, which ends the login at once. Better Auth answers a permanent failure that way, such as a code in the wrong state.

**The usable credential is the `set-auth-token` response header, not the body's `access_token`.** The token endpoint mints a session without a cookie, so the bearer plugin's after-hook has nothing to expose, and the body's raw session token is unsigned and fails `requireSignature`. The `auth.ts` after-hook re-signs with `makeSignature` and adds `set-auth-token` to `Access-Control-Expose-Headers`, merging rather than overwriting. The CLI treats a missing header as a hard error ([`http-transport.ts`](../../cli/src/auth/http-transport.ts)).

The polling loop ([`device-grant.ts`](../../cli/src/auth/device-grant.ts)) is a pure state machine with injected clock and transport. It polls immediately rather than sleeping first (a short-lived code could otherwise expire before the first request), widens the interval by 5s on `slow_down`, and keeps a deadline from `expires_in` as a backstop to the server's `expired_token`.

Approval happens at [`device-approval.tsx`](../../src/components/device-approval.tsx), which needs a signed-in **real** account. A visitor without one, signed out or anonymous, stays on `/device` and signs in from a prompt there. A redirect to `/` would loop: in local mode the auth gate lets everyone through, and the home route sends the visitor back to the saved `/device` URL.

- **Signing in happens in place.** The sign-in modal opens over the page. A user who leaves for SSO comes back to `/device` through a saved return, kept for a fixed 30 minutes in the browser, whatever `DEVICE_AUTH_EXPIRES_IN` says.
- **A rejected session asks again.** If the backend answers `401` to the stored session, the page offers sign-in again.
- **A rate-limited lookup, approve or deny shows "Too many requests"** with a button to try again.

`/v1/api/auth/device` is in `appVersionExemptPrefixes`: the polling client is headless.

### The pending-device marker

Sessions from `/device/token` are stamped `session.deviceId = 'cli-registration-pending'` by the `databaseHooks.session.create.before` hook (`cliRegistrationPendingDeviceId`, [`dal/sessions.ts`](../src/dal/sessions.ts)): from the device grant, no device row claimed yet. The CLI then calls `PUT /v1/account/devices/cli` ([`api/account.ts`](../src/api/account.ts)) with `x-device-id`, `x-device-name` and `x-app-version`, upserting the device row and swapping the marker for the real id inside a per-user registration lock.

The CLI makes this call each time it sets up a Thunderbolt-managed model, before the first chat message. The route reads the session row from the database itself, because Better Auth's `getSession` also accepts a PAT through `x-api-key`, and a PAT has no session row to bind. After a successful registration it calls `getSession` with only the bearer, so Better Auth extends the session by its `updateAge` rule: at most once a day, back to the full 7-day lifetime. So a CLI that is opened with a managed model but sends no chat message still keeps its session alive. Chat requests get the same refresh from the auth macro. A refused registration extends nothing. If the refresh itself throws, the route answers 500 after the device row has committed. The CLI reads that as a network error and keeps a stored session. After a first login there is no stored bearer yet, so the user logs in again; the CLI reuses its device id, so the retry only updates the committed row.

Every 401 from this route and from `POST /v1/account/devices/cli/logout` carries `code: 'UNAUTHENTICATED'` (`sessionRejectedCode` in [`shared/session-rejected.ts`](../../shared/session-rejected.ts)), as the auth macro's 401 does. A registration 401 clears the CLI's stored session only when it carries that code, so a 401 error page from a proxy in front of the API leaves the session alone.

| Response                                                          | Status |
| ----------------------------------------------------------------- | ------ |
| `INVALID_DEVICE_ID`, `INVALID_DEVICE_NAME`, `INVALID_APP_VERSION` | 400    |
| `UNAUTHENTICATED`                                                 | 401    |
| `DEVICE_DISCONNECTED`                                             | 403    |
| `SESSION_DEVICE_MISMATCH`, `DEVICE_ID_TAKEN`                      | 409    |
| `DEVICE_LIMIT_REACHED`                                            | 422    |
| Route absent unless `CLI_DEVICE_REGISTRATION_ENABLED=true`        | 404    |

Until the swap, `rejectUnregisteredCliDevice` ([`inference/cli-device.ts`](../src/inference/cli-device.ts)) answers `409 CLI_DEVICE_NOT_BOUND` on the managed-inference and confidential routes: a device-grant session is not usable for metered work until it is attributable to a device the user can see and revoke.

Both halves ride the same kill switch: with `CLI_DEVICE_REGISTRATION_ENABLED` unset the marker is still stamped but the check returns early, so the session reaches those routes unregistered.

## Personal access tokens

The `apiKey` plugin runs with `enableSessionForAPIKeys: true`, so `x-api-key` authenticates as the key's owner, and with its per-key rate limit **disabled**: the 10 requests/day default is unusable for automation, and the account/IP limits still apply.

A key whose owner has no access to the organization is refused with `INVALID_API_KEY`: the plugin's `customAPIKeyValidator` runs `apiKeyOwnerHasAccess` ([api-key-access.ts](../src/identity/api-key-access.ts)) on every request carrying `x-api-key`, because on `/get-session` the plugin returns its session before any after-hook could check it.

A PAT registers no CLI device, so `rejectUnregisteredCliDevice` returns early for any request carrying `x-api-key` rather than looking for a device row that will never exist. Lifecycle, expiry and the confidential-model gate: [pat-lifecycle.md](./pat-lifecycle.md).

## Anonymous sessions

The `anonymous` plugin is registered only when `AUTH_ALLOW_ANONYMOUS=true`; otherwise `/v1/api/auth/sign-in/anonymous` 404s, so a client bypassing the `VITE_AUTH_ENABLE_ANONYMOUS` overlay gains nothing.

- The before-hook rejects `/sign-in/anonymous` when the caller already holds a non-anonymous session (session fixation).
- `disableDeleteAnonymousUser: true` closes Better Auth's unauthenticated `/delete-anonymous-user`; the anonymous row is deleted from `onLinkAccount` when the account is promoted.
- With Better Auth's cleanup off, `sweepIdleAnonymousUsers` ([idle-anonymous-users.ts](../src/auth/idle-anonymous-users.ts)) hard-deletes anonymous users idle for more than `ANONYMOUS_USER_IDLE_DAYS` (default 30, `0` disables) at startup and hourly, through the same cascading `user` delete as account deletion. Activity is defined in `deleteIdleAnonymousUsers` ([users.ts](../src/dal/users.ts)).

Anonymous sign-in is intentionally _not_ waitlist-gated: trying the app without an account is the feature.

## Passkeys

The `passkey` plugin is registered only when `isPasskeyEnabled` holds (`PASSKEY_ENABLED=true` on a consumer-auth deployment); otherwise every `/passkey/*` route 404s. Sign-in (`generate-authenticate-options` → `verify-authentication`) needs no session. Management routes go through the before-hook. It runs ahead of the bearer plugin, so it looks the caller up with `auth.api.getSession` (`getSessionFromCtx` can't see a bearer-only session there), and then:

- answers 401 when the lookup finds no session, which includes a member the identity plugin refuses (the plugin's routes would otherwise authenticate them with their own internal lookup, which skips that check);
- refuses anonymous users;
- refuses API-key and CLI device-grant sessions (`isCliGrantSession`), so a delegated credential can never mint a permanent interactive sign-in;
- allows one passkey per account, checked at both registration steps and backed by a unique index on `passkey.user_id`;
- lets the plugin's own rule stand that registration needs a session under a day old (`SESSION_NOT_FRESH`, Better Auth's default `freshAge`). When sync setup hits it, the user confirms with a code sent to the account's own email and signs in again in place. The email can't be changed, so it's the same account and the device keeps its keys and data;
- refuses to delete a passkey that still holds the account's E2EE passkey slot (`passkeyHoldsSyncSlot`); the client clears the slot with an AK rotation first.

The plugin keeps the WebAuthn challenge in a signed cookie, but the Apple apps' webview never stores it: every API call from `tauri://localhost` is cross-site. So `elysia-plugin.ts` copies the cookie into an `X-Passkey-Challenge` header on the two options responses, and turns that header back into the cookie on the verify calls; the client sends no cookies at all. That cookie makes Better Auth check the verify calls' Origin, which is why `parseTrustedOrigins` always trusts the Android and Windows apps' `http://tauri.localhost` alongside `tauri://localhost`. The Windows app runs the ceremony through `webauthn.dll`, which takes the clientDataJSON from the caller, so the app presents `https://{PASSKEY_RP_ID}` as its WebAuthn origin and needs no setting like `PASSKEY_ANDROID_ORIGINS`. Older web builds still send cookies on ceremonies, so the plugin also strips any stale Better Auth session cookie — both the plain and `__Secure-` names — from passkey requests that carry a bearer token. The E2EE side of the passkey is in [e2e-encryption.md](../../docs/internals/architecture/e2e-encryption.md#the-passkey-slot-a-second-virtual-device).

## Tests

All in `backend/src/auth/`, run with `bun run test:backend`:
[`otp-security.test.ts`](../src/auth/otp-security.test.ts) (challenge binding, attempt counter, resend),
[`waitlist-integration.test.ts`](../src/auth/waitlist-integration.test.ts),
[`device-auth-apikey.test.ts`](../src/auth/device-auth-apikey.test.ts),
[`auth-passkey.test.ts`](../src/auth/auth-passkey.test.ts),
[`sso-desktop-callback.test.ts`](../src/auth/sso-desktop-callback.test.ts),
[`oidc-integration.test.ts`](../src/auth/oidc-integration.test.ts),
[`saml-integration.test.ts`](../src/auth/saml-integration.test.ts).
