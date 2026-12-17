# Backup and Restore

Thunderbolt ships no backup scheduler, no snapshot job, and no built-in restore command. Backing up is your job, and what there is to back up is one PostgreSQL database plus the secrets in your configuration.

A meaningful part of each user's data is deliberately kept off the server. Read [what a backup cannot recover](#what-a-server-backup-does-not-recover) before you rely on any of this.

## What to back up

| Item                       | Where it lives                           | Back it up?                                                                                                                                                                                                                                                            |
| -------------------------- | ---------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The application database   | PostgreSQL, database `postgres`          | **Yes.** This is the critical piece.                                                                                                                                                                                                                                   |
| `BETTER_AUTH_SECRET`       | Your configuration or secret store       | **Yes.** Losing it signs every user out; they can sign back in.                                                                                                                                                                                                        |
| `POWERSYNC_JWT_SECRET`     | Your configuration or secret store       | **Yes.** The API and the sync service must keep sharing one value.                                                                                                                                                                                                     |
| `SECRETS_ENCRYPTION_KEY`   | Your configuration or secret store       | **Yes, with every database backup.** Without it the stored provider keys and SSO client secrets cannot be read, and the API will not start until they are cleared (see [Secrets at rest](./configuration.md#secrets-at-rest)). Keep any `SECRETS_DECRYPTION_KEYS` too. |
| Model provider keys        | The application database, once imported  | Covered by the database backup, encrypted with `SECRETS_ENCRYPTION_KEY`.                                                                                                                                                                                               |
| Identity provider data     | Your own identity provider               | Yes, on its own schedule. See [the identity provider](#the-identity-provider).                                                                                                                                                                                         |
| Sync service storage       | PostgreSQL, database `powersync_storage` | No. It is derived from the application database and rebuilds itself.                                                                                                                                                                                                   |
| Each user's on-device data | The browser, desktop app, or phone       | Not possible from the server. See [below](#what-a-server-backup-does-not-recover).                                                                                                                                                                                     |

Don't restore into an older release than the dump came from; there is no downgrade path. Forwards is fine: the API applies any pending schema migrations when it starts, so a dump from an older release comes up to date on its own. (If you set `SKIP_MIGRATIONS=true` because you run migrations separately, run yours after the restore.)

## What the database holds

| Contents                     | Notes                                                                                                                                                                                                                                                                                       |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Accounts and sessions        | Including the link between a Thunderbolt account and the identity your provider authenticated.                                                                                                                                                                                              |
| The synced copy of user data | Chats, messages, settings, tasks, projects, prompts, skills, automations, model and agent configuration.                                                                                                                                                                                    |
| Registered devices           | Which devices are on each account and whether they are trusted or revoked.                                                                                                                                                                                                                  |
| Encryption metadata          | A copy of the account's content key locked separately for each approved device, plus the check value that confirms a recovery key is correct.                                                                                                                                               |
| Personal access tokens       | Only if you issue them: the tokens used for command-line and programmatic access.                                                                                                                                                                                                           |
| Token usage and cost records | Only when the server supplies model access: what each user spent, for the per-user spending caps.                                                                                                                                                                                           |
| Branding                     | What **Admin → Branding** saved: the theme, the uploaded or seeded logos and the downloaded fonts. The logo and font files are stored in the same database row, so a database backup holds them. `debugTranscriptRecipient` is not stored; it stays in the `BRANDING` environment variable. |
| Organization resources       | The connections, models, MCP servers, skills, agents, group grants and policies an admin set up, and the provider and MCP server keys, stored sealed under `SECRETS_ENCRYPTION_KEY`; restoring them needs that key. See [Organization resources](../admin/organization-resources.md).       |

Content reaches the database only for users who turn sync on. With sync off, a backup still holds their account, any personal access tokens they issued and their usage records, but none of their content.

**Don't back up selected tables.** Encrypted content, the per-device key copies that open it, and device trust are one state; restoring them from different points leaves accounts that cannot read their own data.

## What a server backup does NOT recover

None of the following is ever sent to the server, so no server-side backup, snapshot, or replica contains it.

| Not recoverable from the server               | Why                                                                                                                                                         |
| --------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| File attachments                              | Attached files are kept on the device that added them and are sent to the model only while a reply is being generated. The server never stores the bytes.   |
| Model provider API keys                       | A key a user types into the app stays on that device and is never uploaded.                                                                                 |
| Tool server connections and their credentials | A Model Context Protocol (MCP) server is an external tool source a user connects. Both the address and the token it authenticates with stay on that device. |
| Credentials for user-connected agents         | Also held on the device that added them, never uploaded.                                                                                                    |
| Google and Microsoft connections              | The access tokens stay on the device. Reconnecting is the only way back.                                                                                    |
| End-to-end encryption keys                    | Private keys and the key that decrypts content live on each device and are never uploaded.                                                                  |
| Anything from a user who never turned sync on | Their data has never left their device.                                                                                                                     |

Users can back up most of this themselves. See [what users can back up](#what-users-can-back-up-themselves).

## Back up

Dumps are consistent without stopping anything, so a backup can run against a live deployment.

### Docker Compose

```bash
cd thunderbolt/deploy
docker compose exec -T postgres pg_dump -U postgres -Fc postgres > thunderbolt-$(date +%F).dump
```

Check the file is readable before you trust it:

```bash
docker compose exec -T postgres pg_restore --list < thunderbolt-$(date +%F).dump | head
```

Copying the `pg_data` Docker volume also works, but only while the stack is stopped, and only back into the same PostgreSQL major version.

### Kubernetes

```bash
kubectl exec -n thunderbolt postgres-0 -- \
  pg_dump -U postgres -Fc postgres > thunderbolt-$(date +%F).dump
```

Adjust the user and database name if you changed `postgres.credentials` in your Helm values.

The database lives on a PersistentVolumeClaim named `pg-data-postgres-0`. We recommend volume snapshots of that claim as a second layer, never as a replacement for a dump you have verified. `helm uninstall` leaves the claim in place; deleting the namespace destroys it.

### Managed PostgreSQL

If you pointed `DATABASE_URL` at a managed service, use that service's own backups and point-in-time recovery. Nothing about Thunderbolt's schema needs special handling.

### The embedded database

If you set `DATABASE_DRIVER=pglite`, there is no PostgreSQL server and `DATABASE_URL` is a directory on disk. Back up that directory with the API stopped. If `DATABASE_URL` is unset or still holds a connection string, PGlite runs in memory and there is nothing on disk to back up. The mode is for evaluation only, and sync does not work under it.

## Restore

> Restoring replaces live data. Take a fresh dump of the current state first.

> A restore only removes the tables the dump knows about. Restoring an older dump under a newer release therefore leaves that release's newer tables in place, with whatever they hold, and the API then fails to start. Roll the image back to the release the dump came from, or drop the leftover tables by hand.

A dump carries the database, not the cluster. The `powersync_role` login and the separate `powersync_storage` database are cluster-level, created once by the init script that runs on a brand-new PostgreSQL data directory, and a dump of `postgres` carries neither. Restoring into an instance that never ran that script leaves the sync service unable to connect.

### Docker Compose

```bash
cd thunderbolt/deploy
docker compose stop backend admin-backend powersync
docker compose exec -T postgres pg_restore -U postgres -d postgres --clean --if-exists \
  < thunderbolt-2026-09-23.dump
docker compose start backend admin-backend powersync
```

### Kubernetes

```bash
kubectl scale -n thunderbolt deploy/backend deploy/admin deploy/powersync --replicas=0
kubectl exec -i -n thunderbolt postgres-0 -- \
  pg_restore -U postgres -d postgres --clean --if-exists < thunderbolt-2026-09-23.dump
kubectl scale -n thunderbolt deploy/backend deploy/admin deploy/powersync --replicas=<your replica count>
```

The API and the admin server stop because both write to the database, and the sync service because it streams changes out of the database continuously, and restoring underneath it produces a mix of old and new rows on user devices.

`pg_restore` prints warnings for objects it cannot drop. Those are expected on a database that was created empty and do not mean the restore failed.

### After a restore

1. Watch the API log for the schema migrations to apply, then for the server to start accepting traffic.
2. Sign in, open the same account in a second window, and confirm a new message appears in both.

If sync does not resume, reset the sync service's bookkeeping database and let it rebuild from the restored data:

```bash
docker compose stop powersync
docker compose exec -T postgres psql -U postgres -c 'DROP DATABASE IF EXISTS powersync_storage'
docker compose exec -T postgres psql -U postgres -c 'CREATE DATABASE powersync_storage OWNER postgres'
docker compose start powersync
```

On Kubernetes the same reset is `kubectl scale -n thunderbolt deploy/powersync --replicas=0`, the two `psql` statements above run through `kubectl exec -n thunderbolt postgres-0 --`, then scale the sync service back up.

The sync service reads the application database again from the beginning and every device downloads a fresh copy. Expect the first sync after this to take longer than usual.

## Rolling back to an older backup is destructive

Devices are kept in step with the server, so rolling back to an earlier backup rolls those devices back too: content created after the backup was taken can disappear from them when they reconnect. Devices that still hold newer data do not push it back up on their own. To recover it, have the user export their data from that device before it reconnects, then import it afterwards.

Device trust rolls back with everything else. A device revoked after the backup was taken comes back trusted, with its copy of the encryption key, and has to be revoked again.

Where the server supplies model access, the per-user spending caps are sums over the usage records, so a rollback discards recent spend and hands every user their allowance back.

## End-to-end encryption and restores

End-to-end encryption is always on. The server holds ciphertext for the fields on its encrypted-columns list: message content, thread and prompt titles, settings values, tasks, skills, projects, model configuration, and each connected agent's name, address and description. It also holds the account's data keys, locked under an account key, and a copy of that account key locked separately for each approved device and for the recovery key. Device names stay readable.

| Situation                                    | What a database restore does                                                                                        |
| -------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| A device the user still has                  | Keeps working. Its keys are on the device, not in the backup.                                                       |
| A device approved after the backup was taken | Its copy of the key is gone. The user approves it again from a device that already works, or uses the recovery key. |
| Every device lost, recovery key kept         | The user enters the 24-word recovery key and reads their restored data.                                             |
| Every device lost, recovery key lost         | The data is unrecoverable. You hold ciphertext and nothing that opens it.                                           |

> There is no administrative override unless you run [organizational key escrow](configuration.md#organizational-key-escrow). Without it, neither you nor Thunderbolt can decrypt an account whose keys are gone, and the recovery key is shown once. Make sure your users know that.

## The identity provider

Thunderbolt accounts reference identities in your identity provider, so its backups belong beside the database ones. If it reissues different identifiers for the same people, they arrive as new, empty accounts.

The bundled Keycloak keeps nothing beyond the life of its container. It runs in development mode with its database inside the container, and imports its realm on the first boot of an empty one, so any user you create in its admin console, and any change you make there, is gone as soon as the container or pod is replaced. It exists so that sign-in works on first boot.

For anything beyond an evaluation we recommend pointing Thunderbolt at your own identity provider. Failing that, give Keycloak an external database of its own and back that up.

## What users can back up themselves

The only way to capture what never reaches the server is from the device that holds it. Under **Settings → Preferences → Data**, **Export My Data** writes out chats and messages, settings, tasks, projects, prompts, skills, automations, model and agent configuration, and the provider keys, tool server credentials and agent credentials the user typed. It also includes the attached files the chats refer to, all in one ZIP file, unless the user turns off **Include attachments** before exporting; the dialog shows the expected size either way. Older JSON exports, which hold no attachments, still import. **Import Data** reads such an export back in; anything in the file that shares an ID with existing data replaces it. Both run in a dialog that shows their progress and keep running if you close them, and end on a summary of what was saved or restored.

The export leaves out the account's encryption keys, its device trust records, and Google and Microsoft connections.

An import lands locally straight away, but sync carries none of it anywhere until the device has finished encryption setup.

> The export is not encrypted, API keys included. Tell users to treat the file like a password.

Importing on a device with sync on pushes the restored content to the user's other devices as well, so an old export can overwrite newer content everywhere. A ZIP export, a full backup or a single chat, is restored in steps, and a step that has finished stays, and syncs, even if the import stops; importing the same file again finishes it. A ZIP export has no size limit beyond the device's free space, though a single file over 512 MiB is not restored (the app never creates one that big); an older JSON export is still read whole, and refused over 200 MB. The provider keys, the whole tool server record, and the agent credentials in the file are the exception: they never leave the device that imported them. The app warns about this before it writes anything, and it warns again if the file was exported by a different account.

## A workable routine

1. Take a dump of the application database on a schedule that matches how much work you can afford to lose, and store it off the deployment machine.
2. Keep `BETTER_AUTH_SECRET`, `SECRETS_ENCRYPTION_KEY`, `POWERSYNC_JWT_SECRET`, and your model provider keys in a secret store, versioned alongside those dumps.
3. Restore a dump into a scratch deployment at least once, so the first time you run the procedure is not during an incident.
4. Tell users that attachments, their own API keys, and their encryption keys are theirs to back up, and point them at the export.
