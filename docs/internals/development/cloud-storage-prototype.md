# Cloud storage prototype

Admin → Data Retention → Prevent on-device data retention applies to the deployment's current organization. Local-first remains the default. Wait for all devices to finish uploading before switching. Clients pick the policy when opening their next database, so reload each running tab. A confirmation dialog explains that switching modes preserves existing local databases. There is no remote wipe. Turning the switch off allows the next launch to build a full local replica.

## How it works

- The client reads the public storage policy before choosing the database. If the server is unreachable it uses cached configuration. A first launch with a server configured and no cached policy stops before opening the database if discovery fails. An offline or already-open local client cannot learn about a policy change until it gets online and reloads.
- Each cloud tab has a private PowerSync SQLite worker with an in-memory virtual filesystem. SQLite runs the same queries and encryption middleware. No SQLite file is created in browser storage. The browser still remembers the login, encryption keys, device identity, client preferences and configuration. This mode cannot remove prior device data or prevent a modified client from saving a copy.
- With a trusted device and encrypted sync enabled, the client requests a token carrying the memory claim. The backend refuses new full-replica tokens when cloud storage is required. Deploy the migration and updated sync rules before enabling the policy. Older clients and existing sessions require a rollout plan.
- Settings, models, projects, tasks and other non-chat collections still sync normally. The authenticated history endpoint returns batches of 20 owned thread IDs ordered by UUIDv7 activity and a total. Recents initially subscribes to 20 headers. Each use of **Show more** reveals five older chats, requesting more IDs when necessary. The open chat and its messages have a separate subscription. Either subscription can change independently. Old rows expire after the subscription grace period and a PowerSync checkpoint. A direct link can load any owned chat outside the visible list.
- New messages upload through the normal encrypted pipeline. Cloud mode shortens the upload delay and warns on pending changes. Forced closure, a crash or ignoring the warning can lose unsent changes. Drafts, device-only database fields and uploaded file bytes are temporary. Attachments are still excluded from server sync.

## Try it locally

Use an isolated development stack with PostgreSQL, PowerSync, the main API, the admin API and a Vite build with the admin screens. Use the same origin for reloads. Enable the switch, reload, then use a fresh local test account with encrypted sync set up. The seed helper checks that the API host is localhost, the client is a development build in cloud mode and the account has no prior chats. In that tab's development console, run the following once.

```js
await (await import('/src/devtools/cloud-storage-demo.ts')).seedCloudDemo()
```

Reload after completion. The helper generates 5,000 synthetic chats, 13,334 messages, four projects, five custom tasks and preferences. It uses the signed-in account's normal encryption and upload path. The demo selects Opus 5.5. To simulate replies, point the local backend at the repository's test provider.

1. Open a new chat. Scroll to the end of Recents and select **Show more**. Each click should append five older chats.
2. Open an older chat and reload its URL. Its messages should return even though the sidebar starts with the newest 20 chats.
3. Send a message, let the saving banner clear and reload to confirm it came back.
4. In a fresh profile that has only run the demo in cloud mode, inspect browser storage. The origin-private file system should have no SQLite files. IndexedDB should contain only the device key store.
5. To compare local-first storage, use a separate test profile. Reloading the 5,000-chat account with the policy off intentionally downloads the full history to disk.

## Remaining work before rollout

Global encrypted search and project listings currently cover only loaded records. Full import/export, mass chat deletion and project deletion are unavailable in cloud mode because the local replica is incomplete. Single-chat export and deletion subscribe to the requested chat first.

The history query aggregates the account's message IDs and counts live threads when a batch is requested. The sidebar checks the newest batch every 30 seconds and refreshes loaded batches after uploads. For larger deployments, benchmark concurrent accounts, maintain indexed activity per thread and consider keyset pagination. Each selected conversation downloads in full. Very long chats and large non-chat collections need their own limits. Test native platforms, connection loss, older client upgrades and device recovery before rollout.
