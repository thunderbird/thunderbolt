# Users and Access

Who can sign in to your deployment, and how you change that. The full list of settings lives in
[Configuration](../self-hosting/configuration.md); this page covers the decisions behind them.

## Pick where access is decided

| Mode       | `AUTH_MODE` | Users sign in with                  | You control access from                                                   |
| ---------- | ----------- | ----------------------------------- | ------------------------------------------------------------------------- |
| Email code | `consumer`  | An 8-digit code sent to their email | Approved email domains and the `waitlist` table ([below](#first-sign-in)) |
| OIDC SSO   | `oidc`      | Your identity provider              | Your identity provider                                                    |
| SAML SSO   | `saml`      | Your identity provider              | Your identity provider                                                    |

An unset `AUTH_MODE` falls back to `consumer`, but the packaged Docker Compose and Kubernetes
deployments both set `oidc` and ship a demo identity provider, so a stock install is on SSO until you
change it. Set the mode explicitly either way. The app build carries the same choice as a build
argument, `VITE_AUTH_MODE` (`sso` for either SSO mode, unset for email codes), so changing modes means
rebuilding the app image as well as restarting the API. The published app image is built with `sso`,
so email-code sign-in means building that image yourself.
[Authentication](../self-hosting/authentication.md) covers the provider settings.

We recommend SSO if your organization already runs an identity provider. Joining, leaving, and
multi-factor policy then stay where the rest of your accounts are.

Email-code sign-in has no passwords and no "sign in with Google" button; the emailed code is the only
credential. `GOOGLE_CLIENT_ID` and `MICROSOFT_CLIENT_ID`, if you have set them, let a signed-in user
connect their own mailbox and calendar to the app. They are not a sign-in method.

## Email-code sign-in

### First sign-in

An email address without an account is let in only once it is approved. Until then, asking for a code
puts the address on a waitlist and sends it a waitlist email instead of a code. Anyone who already has
an account always gets a code.

| To let in                      | Do this                                                                                                                           |
| ------------------------------ | --------------------------------------------------------------------------------------------------------------------------------- |
| Everyone at your email domains | In the admin app, open **Sign In**, add the domain, verify it with the DNS record, and turn on domain enrollment; no restart      |
| Same, without the admin app    | List the domains in `WAITLIST_AUTO_APPROVE_DOMAINS`, comma-separated, and restart the API; no DNS check                           |
| One address outside them       | In the admin app, open Members, switch on Filters → Waitlist, and choose Approve; they get an email code (Remove drops a request) |

Prefer the admin domain: it proves you own the domain, and turning enrollment off takes effect at once.
Both can be on during a move. To move a domain off the env var, open it to enrollment in the admin app
first, then remove it from `WAITLIST_AUTO_APPROVE_DOMAINS` and restart.

A domain entry must equal everything after the `@`, so `example.com` does not cover
`mail.example.com`. `WAITLIST_ENABLED` does not turn the waitlist off; it only shows the Members
page's **Waitlist** filter, which is hidden unless it is `true`.

An address with an invitation, or on a domain open to enrollment, skips the waitlist. With `OPEN_SIGNUP_ENABLED=true` on the API, every address that verifies its
email skips it, except on a domain an identity provider claims. A claim covers only the exact
domain: claiming `example.com` does not close `mail.example.com`, so claim each subdomain on its own.
A domain can be claimed only when the deployment signs people in through SSO (`AUTH_MODE` other than
`consumer`); otherwise the claim would lock its users out, and **Sign In** disables it with a note.

### Codes

One message carries both an 8-digit code and a link, and either one signs the person in.

| Property                | Value                                                                 |
| ----------------------- | --------------------------------------------------------------------- |
| Valid for               | 10 minutes                                                            |
| Wrong attempts allowed  | 3, then the code is dead                                              |
| Resend                  | Sends the same code again, so a resend cannot reset the attempt count |
| Asking for a new code   | Refused for 15 seconds per address                                    |
| Sign-in requests per IP | 10 per minute                                                         |

Typing the code also requires a challenge token issued alongside it, so the eight digits on their own
are not enough. That token is tied to the email address rather than to one browser, and the link in
the same email carries it, so treat the message itself as the credential.

The 15-second cooldown is held in memory by the process that served the request, so it is weaker on a
deployment running several workers or replicas. The per-IP limit is recorded in the database and so is
shared across them, unless you set `RATE_LIMIT_ENABLED=false`, which turns it off everywhere.

> Without `RESEND_API_KEY` no sign-in email is sent. Outside production the API logs the code and
> link instead, which is enough for a local evaluation. On `NODE_ENV=production`, which both the
> packaged Compose and Helm deployments set, the send throws and the request fails, so email-code
> sign-in needs the key.

## Anonymous access

Visitors can use the app with no account at all. Anonymous access is off by default and takes two
settings that have to agree: `AUTH_ALLOW_ANONYMOUS=true` on the API and
`VITE_AUTH_ENABLE_ANONYMOUS=true` in the app build. It is not available under SSO.

The app build also needs `VITE_BYPASS_WAITLIST=true`, or visitors are still sent to a sign-in wall. Set `VITE_BYPASS_WAITLIST` on its own and unauthenticated visitors
land on a not-found page, so use both or neither.

Both app settings are read when the app is built, and neither is offered as a build argument on the
published app image, so turning anonymous access on means building that image yourself. The API
setting is an ordinary environment variable and takes effect on restart.

With `AUTH_ALLOW_ANONYMOUS` off, the API has no anonymous sign-in endpoint at all, so a modified or
hand-rolled client cannot create an anonymous session either.

**Anonymous sign-in bypasses your identity provider.** Anonymous users are not members of the
organization, so neither your provider nor a block applies to them. The app hides anonymous access
under SSO, but the API setting doesn't depend on `AUTH_MODE`: leave `AUTH_ALLOW_ANONYMOUS` off on an
SSO deployment.

| Capability                          | Anonymous visitor                   |
| ----------------------------------- | ----------------------------------- |
| Chat, with data kept on that device | Yes                                 |
| Sync to their other devices         | No, there is no account to sync to  |
| Approving a command-line sign-in    | No, they are asked to sign in first |
| Spend on the models you provide     | A much smaller allowance            |

The allowance is tighter because an anonymous session costs an attacker nothing to create. By
default it is 10 cents per rolling 5 hours and 60 cents per rolling 7 days, against 1500 and 7500
cents for a signed-in account.

All four are set by the `INFERENCE_QUOTA_*` settings in [Models](../self-hosting/models.md), and
they only apply to models your deployment provides. A user running against their own provider key
spends their own money and is not metered here.

If an anonymous visitor signs in later, the work already on their device carries into the new account
and the anonymous record is removed. If that account already has local data on the device, the app
opens the account's own data instead and later deletes the anonymous work. See
[Devices and Accounts](devices.md#signing-out-revoking-and-deleting-which-to-use) for what happens to local data when sessions change.

> Turning anonymous access on means anyone who can reach the URL can use the deployment. Put it
> behind your network perimeter if that is not what you want.

## SSO deployments

Under `AUTH_MODE=oidc` or `saml` the sign-in screen becomes a redirect to your identity provider.
Provisioning, deprovisioning, multi-factor, and group membership are your
provider's job.

- Add the provider's origin to `TRUSTED_ORIGINS`, not `CORS_ORIGINS`. Containerized deployments
  usually need two entries: the origin the browser sees and the internal hostname the API uses.
- On a provider without SCIM, an identity is linked onto an existing account with the same email
  address, so a deployment can move from email codes to SSO without stranding accounts. The existing
  account's email must be verified, or the account must already have an identity from your provider,
  and no SCIM provider may manage it. Otherwise the sign-in fails with "account not linked". An account
  that already signs in through another SSO provider links only on a domain this provider claims;
  otherwise the sign-in fails with `LINK_REVIEW_PENDING` and waits for an admin under
  **Admin → Members**. It also
  fails when an OIDC provider reports the email as not verified (`email_verified` false), so mark
  addresses verified at the provider. See
  [Authentication](../self-hosting/authentication.md#what-single-sign-on-looks-like-to-the-user).
- On a provider with SCIM, email never links anything. A sign-in lands on the account the provider
  provisioned, matched on its `externalId`, and an existing account joins a provider only through a
  claimed domain or an admin's approval. See
  [Provisioning](../self-hosting/provisioning.md#collisions-and-the-review-queue).
- An admin edits a connection under **Admin → Sign In**. The name, the OIDC client
  secret and the SAML certificate can change at any time, and nobody has to link again. The OIDC
  client ID, the discovery URL and the SAML entry point can change only while nobody has signed in
  through the connection, and the match claim only while no identity is linked or waiting in the
  review queue. The provider ID, the OIDC issuer, the SAML entity ID and the SAML IdP issuer never
  change: retire the connection and create another. The env connection `sso` follows its settings
  and can't be edited here.
- A failed or cancelled sign-in returns the user to the app with a message and a "Try again" button.
- Under SAML, a login that starts at your provider's dashboard is refused by default. Point the
  dashboard icon at your app's address, or read the risk of `SAML_ALLOW_IDP_INITIATED` in
  [Authentication](../self-hosting/authentication.md#logging-in-from-the-providers-dashboard).

Your provider can also provision accounts ahead of first use over SCIM 2.0, at
`/v1/api/auth/scim/v2`. An admin creates the SCIM connection and its token under
**Admin → Sign In**; the token is shown once. On a connection with SCIM, only people
the provider has provisioned can sign in, and deactivating or deleting them there cuts their access.
Without SCIM, an account exists once the person signs in for the first time.
[Provisioning](../self-hosting/provisioning.md) covers setup for Entra, Okta and Keycloak.

People a provider with both SSO and SCIM manages sign in through SSO only: their email codes and
passkey sign-in are refused, so the provider's MFA always applies. That holds after the provider
deletes them, too, until an admin detaches the link from the member's page under **Admin → Members**.
Members of a SCIM-only
connection keep email codes.

### Invitations for people who join another way

The email code accepts an invitation, but so can SSO, SCIM and `BOOTSTRAP_ADMIN_EMAILS`: someone may
join through one of them first. Their pending invitation then follows the rules for linking an
identity to an existing account, with one stricter rule: it also waits when another connection
claims the email's domain. An invitation closed because a domain was claimed after it was sent is
left alone by these sign-ins too, as it is by the email code.

| They joined through                                      | The invitation                                                 |
| -------------------------------------------------------- | -------------------------------------------------------------- |
| SSO on a provider without SCIM, with a verified email    | Applies at once, unless another connection claims the domain   |
| SSO on a provider without SCIM, with an unverified email | Waits for review                                               |
| SCIM, or SSO on a provider with SCIM                     | Applies at once on a domain that connection claims; else waits |
| `BOOTSTRAP_ADMIN_EMAILS`, signing in through SSO         | Follows the SSO row for that provider                          |
| `BOOTSTRAP_ADMIN_EMAILS`, signing in by email code       | Not settled here: the email code accepts it like anyone else's |

Applying gives the groups and, when the person has none, the name, as the email code would; the Audit Log records a name it sets as a member update. An
invitation waiting for review shows under **Admin → Members** with a **Review pending** badge, beside
the identities waiting to be linked, saying why it waits. It stays until an admin decides, whatever
its expiry. **Apply** grants it as that admin, and is refused once the person has no access;
**Dismiss invitation** revokes it, and the person stays a member. If the person's account is
deleted, Apply is refused until the invitation is dismissed. An expired invitation is left alone.

## Removing access

| Goal                                             | How                                                                                                                                                                                                                                                                                 |
| ------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Offboard someone (SSO)                           | Disable or remove them in your identity provider. Without SCIM that stops new sign-ins only; block them too to end sessions                                                                                                                                                         |
| Offboard everyone a provider let in              | Retire the connection under **Admin → Sign In**. Members it alone admitted lose access; anyone another source admits keeps it. Retire its SCIM side first and wait until it shows as retired; the env connection `sso` can't be retired                                             |
| Offboard someone (any sign-in)                   | Block them under **Admin → Members**. It outranks every identity provider grant                                                                                                                                                                                                     |
| Let someone the provider deleted back in locally | Detach the link on their page under **Admin → Members**. Their other access, such as an invitation, then decides. Only a link the provider deleted, or one on a retiring or retired SCIM side, can be detached, and the provider no longer signs them in. You can't detach your own |
| Delete a member for good                         | **Delete** in the ⋯ menu of their page under **Admin → Members**, which deletes their account and data. Not shown for yourself, and refused for the last admin or a member the identity provider still manages: remove them there first                                             |
| Cut off one lost laptop or phone                 | The user revokes it under **Settings → Devices**                                                                                                                                                                                                                                    |
| Remove a person's data entirely                  | The user does it under **Settings → Preferences → Data**, or you delete their `user` row, which cascades to their synced data                                                                                                                                                       |

Deleting the account stops new requests at once. Each of their devices that has sync on notices on
its next check with the API, clears its local copy, and shows an account-deleted screen. A signed-in
device with sync off only sees its session fail and is asked to sign in again, and keeps its local
copy; so does a device that stays offline. Treat device recovery as a separate step for a high-stakes
departure.

Revoking a single device stops that device syncing and cuts its sessions. It clears its local copy the next time it connects; one that never comes back online keeps it.

## Admin screens

Admins see an **Admin** section in the app's sidebar. Anyone in `BOOTSTRAP_ADMIN_EMAILS` is an admin
from their first verified sign-in, and an admin can make others admins from there. Opening an item
shows it; **Edit**, in its ⋯ menu or a row's right-click menu, opens a form whose changes apply on
**Save**.

| Screen              | What an admin does there                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Members             | Find people, invite people by email (optionally with a name and local groups, which accepting the invitation grants; the form previews the agents those groups reach), rename them or change a local member's email (they verify the new address at their next email-code sign-in), block or unblock them, grant or revoke admin, detach a provider link, permanently delete a member. One list holds everyone: first what waits for an admin, the identities that arrived with the email of an existing account (**Review pending**, approve or reject them), the invitations held for review (**Review pending**, apply or dismiss them) and the pending invitations (**Invited**), then the members, then dimmed the rejected reviews (approving one undoes the rejection) and the expired and revoked invitations. Search narrows all of them. An admin's detail says whether they can still sign in when the identity provider is down, with the email-code sign-in address to keep, and the list warns when no admin can |
| Groups              | Create local groups, add and remove members; taking someone out of a group, here or on Members, asks first. Groups synced from your provider are listed too, marked with the connection they come from, and are read-only: change them in the provider. Groups don't grant admin                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| Agents              | Register ACP agents and grant them to groups, turn the personal-agent and built-in-agent policies on or off. See [Organization resources](./organization-resources.md#agents)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| Skills              | Add, edit, turn off and remove the skills the built-in agent loads for every member. Each has a slug, a name, a description and the instruction the agent follows; members use them as slash commands. See [Organization resources](./organization-resources.md#skills)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| Connections, Models | Set up the model providers, MCP servers and models every member uses, turn built-in models off or remove them, and turn the personal-model policy on or off. See [Organization resources](./organization-resources.md)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| Sign In             | One list of identity provider connections and domains. Add and edit SSO connections, add SCIM and issue or revoke its tokens, see a connection's provider groups, see rejected SCIM requests, retire a connection; add a domain, verify it with a DNS record, claim it for a connection, turn on domain enrollment                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| Audit Log           | Read and filter the organization's audit events                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| Usage               | See what the agents and managed models cost, by member and period. See [Organization resources](./organization-resources.md#usage)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |

Every screen calls the admin API under `/v1/admin` on the
[admin server](../self-hosting/configuration.md#admin-server), which is also the way to script any of
it, with an admin API key. The endpoints are listed in [Provisioning](../self-hosting/provisioning.md)
and [Identity and access](../internals/architecture/identity-and-access.md#admin-api).

## Programmatic access

Users can mint personal access tokens for scripts and the command-line client. A token authenticates
as its owner on the public API and carries that person's full access there; there are no scopes. It
never reaches the admin API, not even an admin's: automation that administers the organization uses
an admin API key, which only the admin server issues and accepts (see
[Admin server](../self-hosting/configuration.md#admin-server)).

| Property                 | Value                                                        |
| ------------------------ | ------------------------------------------------------------ |
| Default lifetime         | 90 days, set by `API_KEY_DEFAULT_EXPIRES_IN` in seconds      |
| Per-token lifetime       | 1 to 365 days, chosen when the token is created              |
| Where tokens are created | By a call to the API. There is no screen for this in the app |
| Confidential models      | Refused unless you set `CONFIDENTIAL_API_KEYS_ENABLED=true`  |

Confidential models are the tier that runs inside verified secure hardware, described in
[Models](../self-hosting/models.md). A token is refused there by default because it lives far longer
than a browser session. Turning the setting on does not help the command-line client, which refuses a
confidential model on a token of its own accord; the setting is for service callers.

Signing in from the command-line client uses a browser approval step instead, and the user must
already have a real account.

## What Thunderbolt does not have

- **One role:** `admin`, granted to a member directly. Groups, local or from your provider, don't
  grant it. Every other account can do the same things.
- **No bulk invite or import**, and no directory sync.
- **No central model policy:** a user can add their own model provider and key inside the app, so the
  providers you configure on the API are a default, not a restriction.
- **No view into another user's personal tokens, devices, or conversations:** nothing in the product
  exposes them (admins can list the organization's admin API keys, never their secret), and with end-to-end encryption turned on the server cannot read message content or chat titles
  at all.
