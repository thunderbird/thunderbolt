# Provider connections

A provider is a service with optional capabilities. A connection is a named authorization to that service. Models and web search use connections; neither owns a copy of its credentials.

`src/providers/catalog.ts` declares each provider's name and model/search capabilities, and `src/providers/registry.ts` is the member view of it. `fetchProviderModels` and `addProviderModels` expose the model capability; `getSearchConnectionApi` exposes search/fetch through the existing provider-specific transports. Tinfoil retains its confidential transport. Otari uses its direct tools API. Compute implementations are deliberately not part of this change.

## Data and authentication

`provider_connections` syncs metadata: provider type, name, endpoint, authentication method, enabled state, timestamps and soft deletion. Names, endpoints and `models.provider_connection_id` use the existing encrypted sync columns. `provider_connection_secrets` is device-local and keyed by connection ID. Its credential binding covers provider, authentication method and endpoint; a synced routing change cannot reuse an existing device key.

OAuth uses a stable `oauth:<provider>` identity: one sign-in per service, regardless of endpoint. Named API-key connections have independent IDs. A synced connection with no matching local credential requires signing in on that device. Disabling a connection does not modify model toggles. Disconnecting clears only local authorization and retains metadata and model/history references.

`enabled` is synced, but credentials are per device, so "usable here" is derived and never written: Settings shows a connection, and each of its models, as off on a device without its credentials, and switching such a connection on opens the reconnect form instead. Reconnecting keeps the connection's synced `enabled` state; only a new or previously removed connection is saved enabled.

Removing a connection soft-deletes it and keeps its models, since chats reference them by ID; they stay unavailable until the connection is added back. When a connection is created or revived, the models of the most recently removed connection with the same provider, endpoint and authentication method move onto it (`reattachRemovedConnectionModels`), keeping their toggles. A model the new connection already has is not duplicated. Matching the authentication method keeps a removed API key's models off a sign-in and the reverse; two API keys for one provider and endpoint are treated as the same connection, since the account behind a removed key is no longer known. The move is an ordinary synced edit, so a device that has not yet received another device's reattach can move the same models again when it adds the provider; legacy migrations never reattach.

The DAL provides one connection API for metadata, device credentials and request-time resolution. The integration credential DAL remains a compatibility boundary for the existing OAuth session lifecycle and pre-migration rows. Google and Microsoft retain their separate account/integration flow.

An opaque fingerprint detects asynchronous authorization or verification superseded by a disconnect, configuration change or replacement sign-in. Credential generations stay stable through normal token refresh; refresh writes compare the original snapshot and binding before storing rotated tokens. Inference and search requests resolve authorization again and reject a changed connection. Catalog additions compare the captured monotonic `updatedAt` value inside their transaction, so an old catalog cannot silently add models to a replacement account.

## User flows

Connections creates and manages authorizations without requiring a model. Multiple models can be selected from a searchable catalog; custom endpoints also accept a manually entered model ID. Model settings retain model-specific preferences and link to the exact named connection for credentials.

Onboarding connects a provider and chooses an initial/default model. Otari/Tinfoil search can finish search setup when available; an unconfigured Otari search service explains the missing configuration and leaves the search step visible. Changing connections in Settings preserves an explicit search choice, except that removing the selected search connection turns search off on that device, so re-adding an OAuth connection (which keeps its ID) does not quietly restore it.

Search onboarding uses one choice per provider, reusing an available connection after authorization rather than adding a duplicate choice. Exa and Tavily offer OAuth or an API key; Brave and Kagi use an API key. Browser and native OAuth returns resume the originating wizard or aside.

Otari is an opt-in preview under **Settings → Preferences → Preview Features**. The `experimental_feature_otari` setting defaults to false and controls its visibility in onboarding, connections, model selection and search. Switching it off preserves saved connections and models.

## Migration, backup and rollout

Runtime migrations preserve model IDs, profiles, enabled settings and history. See [standalone mode](standalone-mode.md) for the cross-device legacy credential migration and search-selection behavior. Legacy tables remain readable while older devices and backups can still supply their rows; new authoring flows write connection-owned credentials.

Exports include connection metadata and user-entered API keys with their bindings. OAuth access and refresh tokens are excluded and are never restored from an import. See [export format](export-format.md).

The backend preparation must ship first: schema migration, shared table registry and all three PowerSync configurations. Deploy that PowerSync image before merging the frontend registration. The frontend remains runnable locally in standalone mode while that deployment is pending. See [synced table rollout](powersync-account-devices.md#pr-flow-for-adding-tables).
