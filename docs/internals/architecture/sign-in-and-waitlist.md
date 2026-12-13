# Sign-in and the Waitlist

Email-code sign-in (`AUTH_MODE=consumer`) has one path: type an email, receive an 8-digit code (also sent as a link), enter or
click it. `POST /v1/waitlist/join` is "sign up", "sign in" and "join the waitlist" at once; the server picks
which, and every oddity here follows from that.

Elsewhere: the challenge token, the two enforcement hooks and the other session-minting flows (SSO, CLI
device grant, PATs) in [backend/docs/authentication.md](../../../backend/docs/authentication.md); device-side
session storage in [Client Auth and Session](client-auth-and-session.md); operator env vars in
[Self-hosting § Configuration](../../self-hosting/configuration.md).

## One endpoint, two outcomes

```text
POST /v1/waitlist/join   { email }
  ├─ approved   → row in otp_challenge, Better Auth sends the sign-in email
  │               200 { success: true, challengeToken: "…" }
  └─ queued     → waitlist row created or left pending, "joined" / "reminder" email
                  200 { success: true, challengeToken: "…" }

POST /v1/api/auth/sign-in/email-otp   { email, otp }
     headers: x-challenge-token: <challengeToken>          → session
```

## Who gets a code?

`resolveApproval` ([backend/src/waitlist/routes.ts:63-103](../../../backend/src/waitlist/routes.ts)) checks in
a fixed order, and the order is the whole policy.

| Order | Caller                                      | Outcome                                                                                                                                                                                                    |
| ----- | ------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1     | An existing `user` row                      | Approved; past the gate once, never re-queued                                                                                                                                                              |
| 1     | An address `admitsWithoutWaitlist` allows   | Approved, with no waitlist row: a `BOOTSTRAP_ADMIN_EMAILS` address, a usable invitation, an enrollable org domain, or open sign-up ([identity-and-access.md](identity-and-access.md#admission-at-sign-in)) |
| 2     | A waitlist row with `status = 'approved'`   | Approved                                                                                                                                                                                                   |
| 3     | A domain in `WAITLIST_AUTO_APPROVE_DOMAINS` | Approved. Missing row created as `approved`, existing `pending` row upgraded in place (`isAutoApprovedDomain`, [utils.tsx:16](../../../backend/src/waitlist/utils.tsx))                                    |
| 4     | Anything else                               | Queued. New address: `pending` row plus the "joined" email. Known `pending` address: the "reminder" email. Known `removed` address: back to `pending` with the "joined" email                              |

Both branches return a challenge with the same lifetime and reuse rules. The token binds the
verification request to the email address. Only the approved branch sends a sign-in code
([waitlist routes](../../../backend/src/waitlist/routes.ts)). A queued address receives a waitlist email.

### Rate limits on `/join`

- **Shared `auth` IP tier**: 10 requests per 60s
  ([rate-limit.ts:37](../../../backend/src/middleware/rate-limit.ts)), handed to `createWaitlistRoutes` at
  [index.ts:198](../../../backend/src/index.ts), a no-op plugin under `RATE_LIMIT_ENABLED=false`.
- **Per-email cooldown**: 15s in a `Map` on the route instance
  ([routes.ts:105,139-163](../../../backend/src/waitlist/routes.ts)), pruned past 1000 entries. The timestamp
  is written _before_ any async work so two concurrent requests cannot both pass. In-memory and
  per-instance: a single-instance defence only.

## The gate runs three times, on purpose

The same approval decision runs in three places, and they are not interchangeable. All three ask
`admitsWithoutWaitlist` ([backend/src/identity/admission.ts](../../../backend/src/identity/admission.ts)) whether
a new address skips the waitlist, so a new way in is added to that one function.

| Copy                                  | Where                                                                 | What only it does                                                                                                                                                                                                                                      |
| ------------------------------------- | --------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `/join`                               | [routes.ts:63-103](../../../backend/src/waitlist/routes.ts)           | Selects the sign-in or waitlist email                                                                                                                                                                                                                  |
| `sendVerificationOTP`                 | [backend/src/auth/auth.ts:531-589](../../../backend/src/auth/auth.ts) | Blocks Better Auth's own send-OTP endpoint, which is reachable directly. `deletePersistedSignInOtp` then deletes the code Better Auth had already written to `verification` before the check ran, so no usable code survives for an unapproved address |
| `before` hook on `/sign-in/email-otp` | [auth.ts:457-465](../../../backend/src/auth/auth.ts)                  | Defence-in-depth backstop: a caller with no `user` row and no `approved` entry is refused even holding a valid challenge token                                                                                                                         |

Both send paths converge on `getOrCreateOtpChallenge`
([backend/src/dal/otp-challenge.ts:18-39](../../../backend/src/dal/otp-challenge.ts)): first-writer-wins. A
still-valid row is never replaced, and the function returns the row it reads back rather than what it tried
to write, so whichever path asked first, both hand out the same token.

## Approving an address

An admin approves or removes one address from the admin app (Members → Filters → Waitlist → Approve or Remove, which needs `WAITLIST_ENABLED=true`), through
`POST /v1/admin/waitlist/:requestId/approve` ([backend/src/identity/admin/waitlist.ts](../../../backend/src/identity/admin/waitlist.ts)),
which flips the row, audits it and emails a sign-in code in the admin's language. If the email fails the
approval stands and the route answers `WAITLIST_APPROVAL_EMAIL_FAILED`. The only automatic lever is
`WAITLIST_AUTO_APPROVE_DOMAINS`, and `approveWaitlistEntry` ([backend/src/dal/waitlist.ts:25](../../../backend/src/dal/waitlist.ts)) has two
callers, both on that branch.

Remove is a soft delete: `DELETE /v1/admin/waitlist/:requestId` sets a `pending` row to `removed` and audits
`waitlist.removed`; any other status is refused with 409 `WAITLIST_REQUEST_NOT_PENDING` and an unknown id is
`WAITLIST_REQUEST_NOT_FOUND`. Approving a removed request is refused the same way. A removed address that asks
again goes back to `pending` and gets the "joined" email, as a new address does, and an invitation or an
auto-approved domain still admits it.

The `waitlist` table ([backend/src/db/waitlist-schema.ts](../../../backend/src/db/waitlist-schema.ts)) is
`{ id, email (unique), status: 'pending' | 'approved' | 'removed', batchId, createdAt, updatedAt }`, indexed on `status`
and `batch_id`. `batchId` is carried for bulk approvals but no code reads or writes it.

## Approval becomes a membership at sign-in

An approval is recorded before the user exists, so the organization membership it grants is created
at the address's first sign-in, with source `waitlist` pointing at the waitlist row. The access check
then lets the session through. See [identity-and-access.md](identity-and-access.md#admission-at-sign-in).

## What the client does

The shared account-entry form posts the same body to `waitlist/join`, stores `challengeToken ?? ''` and
replays it as `x-challenge-token` on the Better Auth call; the magic-link route takes its token from the URL.

| Surface                   | State hook                                                                                  | Reached from                                                                                                     |
| ------------------------- | ------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| `/sign-in` page           | [use-account-entry-state.ts:103-134](../../../src/account-entry/use-account-entry-state.ts) | The unauthenticated redirect target under email-code sign-in                                                     |
| Sign-in modal             | [use-account-entry-state.ts](../../../src/account-entry/use-account-entry-state.ts)         | The sidebar footer and Preferences sign-in buttons, device approval for an anonymous visitor, and session expiry |
| `/auth/verify` magic link | [magic-link-verify.tsx:43-74](../../../src/components/magic-link-verify.tsx)                | The link in the email, or a Tauri deep link                                                                      |

### Shared headers come from `authRequestHeaders`

`buildFetchOptions` applies `authRequestHeaders` ([src/contexts/auth-context.tsx:116](../../../src/contexts/auth-context.tsx))
in `onRequest`, so every Better Auth call carries `X-App-Version`. A per-call `headers` object, such as the
challenge token on both OTP call sites and the magic-link page, is merged with those headers
([AGENTS.md § App version gate](../../../AGENTS.md#app-version-gate)).

### The magic link is the same code, not a second mechanism

`buildVerifyUrl` ([backend/src/auth/utils.tsx:40-46](../../../backend/src/auth/utils.tsx)) puts `email`, `otp`
and `challengeToken` in the query string of `${APP_URL}/auth/verify`; the page reads them off the URL and
calls the same `signIn.emailOtp`.

The host is the app URL rather than a custom scheme, so iOS Universal Links and Android App Links can route
it into the installed app: `parseVerifyLinkCallback`
([use-deep-link-listener.ts:97-110](../../../src/hooks/use-deep-link-listener.ts)) re-navigates to the same
in-app route with the same three params. It matches `app.thunderbolt.io` literally, so the deep-link leg is
production-only; a self-hosted `APP_URL` still works in the browser.

### The queued user sees the code screen too

Whichever branch the server took, page and modal both advance to "Check your email" and offer the OTP input,
with hedged copy: _"If you received a code to log in, enter it here:"_
([account-entry-content.tsx](../../../src/account-entry/account-entry-content.tsx)). Only the emails differ, which is why
the state hook never branches on an empty `challengeToken`.

Older servers can omit the challenge for queued users. New servers return the same response
shape for both cases. A cooldown response (429) leaves the form open for retry.

### After sign-in

Onboarding, the in-app account dialog and the consumer sign-in page share the same form. A successful
account sign-in or magic link opens encrypted sync setup. The app checks the local keys before showing the
next screen. A trusted device can start syncing immediately. Other devices need approval or recovery.
The first device asks the user to save a recovery phrase. Confirming identity in Settings leaves sync preferences alone.

Consumer sign-out returns to local use when local mode is active, including after deleting local data.
Otherwise it opens the email form at /sign-in. Old /waitlist links redirect there too.
SSO uses /signed-out to avoid an automatic IdP login loop.

## Which switches actually change the flow

| Switch                          | Where                                                                     | Effect                                                                                                                     |
| ------------------------------- | ------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| `WAITLIST_AUTO_APPROVE_DOMAINS` | Backend env, read through `getSettings()`                                 | Approves matching email domains when they join                                                                             |
| `VITE_BYPASS_WAITLIST`          | Build-time flag, [src/lib/auth-mode.ts:16](../../../src/lib/auth-mode.ts) | Allows guest entry when paired with the anonymous overlay; `/sign-in` remains available                                    |
| `VITE_AUTH_MODE=sso`            | Build-time flag, [src/lib/auth-mode.ts:5](../../../src/lib/auth-mode.ts)  | Replaces the sign-in screen with an IdP redirect. Email-code sign-in at `/sign-in/email-code` still runs the waitlist code |

`getSettings()` memoizes per process, so an auto-approve-domain change needs a backend restart; the `VITE_`
flags are baked into the bundle and need a rebuild.

The gate itself is **always on in the backend**. `WAITLIST_ENABLED` is parsed into `settings.waitlistEnabled`,
which `GET /config` exposes as `waitlistEnabled` to show the admin Members page's Waitlist filter; nothing
else reads it. The full env table is in [Self-hosting § Configuration](../../self-hosting/configuration.md).

### Anonymous previews keep account entry available

`VITE_BYPASS_WAITLIST=true` lets the gate create a guest session when the server allows anonymous access
(`AUTH_ALLOW_ANONYMOUS=true`). The client uses `VITE_AUTH_ENABLE_ANONYMOUS` only when `/config` omits
`authAllowAnonymous`. Otherwise, signed-out visitors use `/sign-in`.

### Render PR previews

Dismissing the sign-in modal after a session expiry skips the `/sign-in` (or `/sso-redirect`) bounce when
`isPrPreview()` matches the hostname
([sign-in-modal-context.tsx:59-63](../../../src/contexts/sign-in-modal-context.tsx),
[platform.ts:11](../../../src/lib/platform.ts)). Nothing else in the routing layer consults it.

## Emails

Four React components under [backend/src/emails/](../../../backend/src/emails) passed to Resend's `react`
option, not hosted templates. The approval decision above picks one.

| Template                 | Sent to                                                                                                   |
| ------------------------ | --------------------------------------------------------------------------------------------------------- |
| `magic-link.tsx`         | An approved address (the sign-in email, sent by `sendSignInEmail`)                                        |
| `waitlist-joined.tsx`    | A new address, on being queued                                                                            |
| `waitlist-reminder.tsx`  | A known address that is not approved and asks again                                                       |
| `waitlist-not-ready.tsx` | A not-approved address that reached send-OTP directly; the one email only Better Auth's native path sends |

Each renders in the recipient's locale from the request's `X-App-Language` header rather than a stored
column, because three of the four go to addresses with no `user` row yet. Traps in the backend's macro-free
Lingui setup:
[AGENTS.md § Transactional email (backend)](../../../AGENTS.md#transactional-email-backend).

**Locally, no email is sent.** `shouldSkipEmail`
([backend/src/lib/resend.ts:26-34](../../../backend/src/lib/resend.ts)) returns true whenever `RESEND_API_KEY`
is unset or `NODE_ENV=test`; `sendSignInEmail` logs the verify URL and code to the backend console instead
([backend/src/auth/utils.tsx:56-61](../../../backend/src/auth/utils.tsx)). It never tests for `development` as
such, and in production an unconfigured client throws rather than skipping, so the usual dev setup never
exercises the real send path. Account entry keeps the same neutral email instructions in local previews.
Use the backend log to retrieve the code; the test environment uses its fixed test OTP.

## Where the code lives

| File                                                                                                    | Role                                                                 |
| ------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------- |
| [backend/src/waitlist/routes.ts](../../../backend/src/waitlist/routes.ts)                               | `/v1/waitlist/join`, approval resolution, per-email cooldown         |
| [backend/src/waitlist/utils.tsx](../../../backend/src/waitlist/utils.tsx)                               | Auto-approve matching and the three waitlist email senders           |
| [backend/src/auth/auth.ts](../../../backend/src/auth/auth.ts)                                           | The second gate copy in `sendVerificationOTP`, both OTP hooks        |
| [backend/src/dal/otp-challenge.ts](../../../backend/src/dal/otp-challenge.ts)                           | Challenge issue / validate / cleanup                                 |
| [backend/src/dal/waitlist.ts](../../../backend/src/dal/waitlist.ts)                                     | Waitlist reads and the approve write                                 |
| [backend/src/identity/admin/waitlist.ts](../../../backend/src/identity/admin/waitlist.ts)               | The admin list, approve and remove of pending requests               |
| [backend/src/identity/admin/waitlist-routes.ts](../../../backend/src/identity/admin/waitlist-routes.ts) | The three admin routes, admin-server only                            |
| [src/account-entry/](../../../src/account-entry)                                                        | Shared email form, connection state, page, modal and language picker |
| [src/components/magic-link-verify.tsx](../../../src/components/magic-link-verify.tsx)                   | `/auth/verify`                                                       |
| [src/lib/auth-mode.ts](../../../src/lib/auth-mode.ts)                                                   | The build-time flags                                                 |
| [backend/src/waitlist/README.md](../../../backend/src/waitlist/README.md)                               | Module-local endpoint and schema reference                           |

Tests worth reading before changing any of this:

- Backend (`bun run test:backend`): `backend/src/waitlist/routes.test.ts`,
  `backend/src/auth/waitlist-integration.test.ts`, `backend/src/auth/otp-security.test.ts`,
  `backend/src/dal/otp-challenge.test.ts`
- Client (`bun run test`): `src/account-entry/use-account-entry-state.test.ts`,
  `src/account-entry/account-entry-page.test.tsx`, `src/components/auth-gate/use-auth-gate.test.ts`
