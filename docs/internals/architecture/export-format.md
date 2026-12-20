# User Data Export Format

The versioned backup behind **Settings → Preferences → Export My Data**: chats, tasks, models, MCP servers, agents, skills, prompts, settings, the user-typed API keys pairing with those rows, and the attachment files the chats refer to. The importer reads `schemaVersion` to pick its restore path.

There are two formats:

- **v2, the backup archive.** A ZIP64 file with a manifest, the rows as JSON Lines parts per table, and the attachment files. Every platform writes it. Both export and import stream, so neither holds the whole file in memory, except the in-memory fallback described under [where it's saved](#v2-the-backup-archive).
- **v1, legacy JSON.** One JSON envelope, without attachments, which earlier versions wrote. Nothing writes it now, but every platform still reads it.

The import picker accepts `.zip,application/zip,.json,application/json`. [`readImportFile`](../../../src/lib/import-upload.ts) tells them apart by the first four bytes: `PK\x03\x04` is an archive, anything else is parsed as JSON.

## v2: the backup archive

Named `thunderbolt-export-YYYY-MM-DD.zip` (a single chat: `thunderbolt-chat-<title>-YYYY-MM-DD.zip`). The date is the user's local calendar day, not UTC. Inspect with `unzip -l` and `unzip -p … rows/chat_messages/000001.jsonl | jq`.

The format lives in [`src/dal/archive-format.ts`](../../../src/dal/archive-format.ts). zip.js is used only through [`src/lib/zip.ts`](../../../src/lib/zip.ts), from its `zip-core-native` entry (no inline worker, no WebAssembly) with web workers off, because the Tauri CSP has no `blob:`. A webview without a native `CompressionStream('deflate-raw')` (iOS before 16.4, older macOS and WebKitGTK) gets zip.js's bundled JS zlib: correct, but slower for the row parts. Files are stored uncompressed, so they aren't affected.

| Entry                         | Compression | Content                                                                             |
| ----------------------------- | ----------- | ----------------------------------------------------------------------------------- |
| `manifest.json`               | deflate     | the manifest, written first                                                         |
| `rows/<table>/<nnnnnn>.jsonl` | deflate     | one row per line, in the Drizzle `select()` shape; parts are numbered from `000001` |
| `files.jsonl`                 | deflate     | one line per file: `{"id","filename","mimeType","size","createdAt"}`                |
| `files/<uuid>`                | store       | the file's bytes                                                                    |

- A new part starts before a row would take the current one past 16 MiB, measured in UTF-8 bytes, so a part only goes over 16 MiB when it holds a single row: a row larger than that gets a part of its own.
- Names are strict: `<table>` is `[a-z][a-z0-9_]{0,62}`, `<nnnnnn>` is six digits, `<uuid>` a lowercase uuid. Every entry's modification date is `exportedAt`.
- **No archive size limit, one file cap.** The importer caps `manifest.json` (1 MiB; the exporter writes a few hundred bytes) and a single file (512 MiB). Parts and `files.jsonl` are read a line at a time, so no part, row or file index has a size cap, and a backup or a chat of any total size imports if the device has room for it. A file is read into one Blob, which WebKit can't hold past 2 GiB, so a file over 512 MiB is not restored and counts as missing; the app never creates one that big (attachments stop at 25 MiB, office outputs at 64 MiB). This is the archive's rule: a v1 JSON file is read whole, and keeps its 200 MB cap (see [v1](#v1-legacy-json)).

<!-- prettier-ignore -->
```jsonc
{
  "format": "thunderbolt-export",
  "schemaVersion": 2,
  "exportedAt": "2026-11-28T12:34:56.789Z",
  "user": { "id": "<userId>", "email": "<email-or-null>" },
  "kind": "chat",           // only on a single-chat archive
  "attachments": "excluded" // only when the export left attachments out
}
```

An export that left attachments out writes no `files/` entries and an empty `files.jsonl`. The importer then says the backup was made without attachments, in place of listing the referenced files as missing. An archive without the field included them, so a file it lacks is genuinely missing; older readers ignore the field.

The manifest holds no counts, sizes or part lists. The archive's own central directory lists the entries, zip.js enforces each entry's declared size while inflating, and the importer counts the rows itself.

**What's in it.** Rows are read page by page (1,000 at a time, keyed by primary key, with no read transaction, so sync isn't blocked). Then come the attachments the messages refer to, one at a time: `data-attachment` parts and the files `run_office_script` made ([`src/office/file-refs.ts`](../../../src/office/file-refs.ts)). Attachments no message refers to are left out, and so are all of them when the user unchecks **Include attachments**. A referenced attachment that isn't on this device is counted, and the export says so.

**Where it's saved** ([`src/lib/save-sink.ts`](../../../src/lib/save-sink.ts)), chosen by platform:

- **Chromium desktop:** the save picker, streaming into the picked file. Chromium writes to a `.crswap` and commits on close, so Cancel leaves nothing. Playwright can't drive the picker, so e2e takes the staged path below and the picker has unit coverage only.
- **Safari, Firefox, Android Chrome:** a worker ([`src/lib/opfs-stage.worker.ts`](../../../src/lib/opfs-stage.worker.ts)) writes `exports/<uuid>.zip` in the origin private file system, then the finished file goes to the browser's Downloads. This needs free origin storage equal to the archive. The staged copy stays until the next export, import or app start clears it, once it is a minute old.
- **No staging** (no origin private file system, as in private windows, or staging that fails to start): the file is built in memory, then downloaded, and the dialog's last step says so.
- **Desktop** (macOS, Windows, Linux): `begin_save`, `append_save`, `finish_save` and `abort_save` in [`platform_utils.rs`](../../../src-tauri/src/platform_utils.rs). `begin_save` creates the file in Downloads under the next free name and sets the downloaded-from-the-internet mark while it's still empty, as `save_to_downloads` does. Chunks of 8 MiB go as raw IPC bodies, with the save's id in an `X-Save-Id` header. The platform decides this before any picker check, so Windows' webview, which has the picker, still gets the mark. A crash leaves a truncated `.zip`, which the importer reports as incomplete; a webview reload in the middle aborts the save: the page-load hook in `platform_utils.rs` closes and deletes every open save that webview began.
- **Android:** the same four commands in the Kotlin `PlatformUtilsPlugin`, through a pending MediaStore item (`IS_PENDING`) that only appears in Downloads once finished. Chunks of 1 MiB go as base64, because Android IPC is JSON. Android 7 to 9 can't save files. A killed app or a webview reload in the middle leaves a pending item (the Kotlin plugin has no page-load hook), which Android removes on its own after about a week.
- **iOS:** plugin-fs creates the file, empty, in `Documents` under the next free name, then appends 4 MiB chunks to it; a cancel removes it, but a webview reload in the middle leaves the partial `.zip` in `Documents`.

## v1: legacy JSON

Plain JSON named `thunderbolt-export-YYYY-MM-DD.json` (a chat: `thunderbolt-chat-<title>-YYYY-MM-DD.json`), written by earlier versions. Nothing is compressed. Tests and e2e fixtures still build it with `exportUserData`. Inspect with `jq . thunderbolt-export-….json`.

The importer refuses a JSON file over 200 MB by checking `File.size` before reading anything ([`src/lib/import-upload.ts`](../../../src/lib/import-upload.ts)): the `file.text()` allocation would freeze or OOM the WebView on Tauri iOS. An archive has no such cap, because it's never read whole.

### Envelope

<!-- prettier-ignore -->
```jsonc
{
  "format": "thunderbolt-export",
  "schemaVersion": 1,
  "exportedAt": "2026-06-16T12:34:56.789Z",
  "user": { "id": "<userId>", "email": "<email-or-null>" },
  "tables": {
    "settings":        [ /* full rows */ ],
    "chat_threads":    [ /* full rows */ ],
    "chat_messages":   [ /* full rows */ ],
    "tasks":           [ /* full rows */ ],
    "models":          [ /* full rows */ ],
    "model_profiles":  [ /* full rows */ ],
    "projects":        [ /* full rows */ ],
    "prompts":         [ /* full rows */ ],
    "skills":          [ /* full rows */ ],
    "triggers":        [ /* full rows */ ],
    "agents":          [ /* full rows */ ],
    "models_secrets":  [ /* full rows */ ],
    "mcp_servers":     [ /* full rows */ ],
    "mcp_secrets":     [ /* full rows */ ],
    "agents_secrets":  [ /* full rows */ ]
  }
}
```

Rows are whatever Drizzle's `select()` returns: no renaming, no nesting. JSON-mode columns (`chat_messages.parts`, `.metadata`, `.cache`, `model_profiles.providerOptions`) are parsed objects, not strings.

## Schema versions

| `schemaVersion` | Format         | Notes                                                           |
| --------------- | -------------- | --------------------------------------------------------------- |
| `1`             | JSON envelope  | Pre-Workspaces. Rows have no `workspaceId`. No attachments.     |
| `2`             | Backup archive | Pre-Workspaces. The same rows as v1, plus the attachment files. |

`schemaVersion: 3` lands with Workspaces v1: `workspaceId` on each row plus a workspace section in the manifest. An app given an archive with a higher version than it reads asks the user to update.

## Scoping (why there's no per-user filter)

The local SQLite file is already single-user: PowerSync syncs down only rows the JWT allows, anonymous and standalone DBs never see anyone else's data, and sign-out wipes the file. The exporter selects user rows without a `userId` predicate. Provider credentials are filtered to API-key connections with a matching local binding; OAuth tokens are never exported. The envelope's `user` field is informational.

## How the included table list is derived

The exporter walks the same name → Drizzle table map PowerSync uses (`syncedTables` + `localOnlyTables` in [`shared/sync/powersync-schema.ts`](../../../shared/sync/powersync-schema.ts)) minus the `excludedFromExport` set in [`src/dal/table-specs.ts`](../../../src/dal/table-specs.ts). A new schema table is opted in automatically, so the export test pins an explicit allowlist: the next PR must confirm it belongs in the backup or add it to `excludedFromExport` (and this doc).

## Included tables

**Synced (PowerSync) tables.** Soft-deleted rows are included; the importer decides how to restore them.

- `settings`, `chat_threads`, `chat_messages`, `tasks`, `models`, `model_profiles`, `prompts`, `skills`, `triggers`, `agents`, `projects`, `provider_connections`.

**Local-only tables.** User-typed credentials and config that don't sync.

- `models_secrets`: API keys for custom model providers.
- `mcp_servers`: MCP server configurations.
- `mcp_secrets`: bearer tokens / API keys / OAuth tokens for MCP servers.
- `agents_secrets`: API keys for user-created ACP agents.

## Excluded tables

- `devices`: per-device trust state. Trust is between specific device keys, so the rows would be misleading on another device.
- `integrations_secrets`: Microsoft OAuth tokens (and Google's, from before it moved to MCP). The importing user re-authenticates; tokens are usually expired or revoked anyway.
- The Google connection's rows in `mcp_servers` and `mcp_secrets` (ids `google-gmail`, `google-calendar`, …), for the same reason. Other MCP servers and their credentials are exported.
- `agents_system`: system-provided agents (Haystack's ACP agents, the hosted agent) hydrated from the backend `/agents` discovery endpoint, not user content.
- `org_policies`, `org_mcp_servers`, `org_skills` and `org_agents`: the org's policies, MCP servers, skills and agents, copied from the backend on each start. They belong to the org, not the user.

## Encryption

Encrypted synced columns arrive in local SQLite **already decrypted** by the sync middleware ([`powersync-sync-middleware.md`](powersync-sync-middleware.md)). The export reads the local DB, so `chat_messages.content`, `chat_messages.parts` and other encrypted columns are plaintext in the file, and so are the attachments. The export description says so.

## Import behavior

[`src/dal/import.ts`](../../../src/dal/import.ts) (v1) and [`src/dal/archive-import.ts`](../../../src/dal/archive-import.ts) (v2), surfaced as **Settings → Preferences → Data → Import Data** ([`src/settings/data-transfer/`](../../../src/settings/data-transfer/)). Both write rows through the same `importRowBatch`, so the rules below hold for both.

- **Validation.** A v1 file with `format !== "thunderbolt-export"` or `schemaVersion !== 1` is rejected with an `ImportFormatError`, before any DB write. An archive is checked in full before the dialog opens (see [Untrusted archives](#untrusted-archives)).
- **Upsert semantics, imported file wins.** Each row is a PK lookup then `UPDATE` or `INSERT`; local rows whose PK is _not_ in the file are untouched. `INSERT ... ON CONFLICT DO UPDATE` is deliberately avoided: PowerSync exposes synced tables as SQLite _views_, and SQLite forbids upserts against a view ("cannot UPSERT a view").
- **Cross-device propagation (synced tables only).** Rows are queued in PowerSync's CRUD log and fanned out to every other signed-in device, so restoring an old backup overwrites newer rows everywhere they share an ID. **Local-only tables stay local**: `models_secrets`, `mcp_secrets`, and `agents_secrets` never upload, so a different device gets the configs that need keys but not the keys. The confirm dialog states the overwrite and the fan-out.
- **`userId` re-stamped from the session.** On synced tables the row's `userId` is overwritten with the signed-in user's id; the file's value is never trusted. Local-only secret tables have no `user_id` column. The backend's upload route enforces the same invariant from the JWT (`backend/src/dal/powersync.ts`).
- **Soft-deleted rows preserved.** `deletedAt` rides through verbatim.
- **Credentials keep their destination.** Each model key and MCP credential is bound to the endpoint it was saved for (`models_secrets.provider`/`url`, `approvedUrl` in the `mcp_secrets` blob), and reads return it only while the parent row still points there. A file that gives an existing model or server a new URL but omits its secret therefore leaves the local credential unused. A secret row in the file replaces the local row outright rather than merging into it, so a partial row can't keep a local key under a destination the file picked. Secret rows from an older backup are bound to the URL their parent has after the restore, and a file that only re-spells a URL keeps the local key.
- **Atomic for v1 files.** A v1 file, a full backup or a single chat, is written in one `db.transaction`; any row-level failure rolls back every preceding write.
- **Batched for v2 archives, full backups and single chats alike.** Rows are written in batches of at most 1,000 rows and about 16 MiB of text, each in its own transaction. A full backup goes in `importTableOrder`: `provider_connections` first, then every other table, then the credential tables. A single chat writes its thread first, then its messages. A batch uploads as it commits, so a failed import keeps what it wrote, and that is already on other devices. So an archive import is not atomic, but every step can be repeated: importing the same file again converges on the same rows (a copied chat, or a backup from another account, derives the same ids again) and finishes it. An import can't be stopped; closing its dialog leaves it running. Credentials are re-bound around the rows even when a batch fails, and the original error is reported.
- **Files first, never overwritten.** An archive's attachments are restored before its rows, one at a time. A file whose id is already stored is kept as it is. A restored file is stored under a safe name, and under its own type only when the composer accepts that type: any other text type (`text/html` included) becomes `text/plain`, anything else `application/octet-stream`.
- **Unknown columns are dropped.** A row's keys that aren't columns of its table (from a newer app, or a hand-edited file) are stripped before the write, for v1 and v2 alike. Unrecognized table keys land in `ignoredTableNames` and are skipped.
- **No foreign-key check.** The synced schema has no real FK constraints (per `multi-device-sync.md`), so a `chat_messages` row referencing a missing `chat_threads.id` is inserted as an orphan.

### Untrusted archives

An archive may be anything, so `inspectArchive` checks it all before the confirm dialog opens, and writes nothing:

- **Entries.** Only the names above, no directories, duplicates or encrypted entries, and only store or deflate. `files/<uuid>` entries must be stored, with equal compressed and uncompressed sizes. The manifest must be within 1 MiB. A ZIP without `manifest.json` is "not an export"; anything else unexpected is refused as something an export never contains.
- **Manifest.** Another `format` is not an export. A higher `schemaVersion`, or a `kind` other than `chat`, asks the user to update.
- **Scope.** The manifest's `kind` decides it. A chat archive reads only its `chat_threads` and `chat_messages` parts, which must be one thread and only its messages; any other table is listed and never read. The check keeps only the thread's id and title, the message count and the thread the first message names, never the rows, and stops collecting once the rows rule the file out.
- **Rows.** Every row is read once and checked as the write would check it: an object with a string primary key, and provider connections against the routing policy. Provider secrets are checked when they're written (see [Provider connections](#provider-connections)).
- **Files.** `files.jsonl` and the `files/` entries must match one to one, by id and size. A record's `filename` and `mimeType` are at most 1,024 characters each, a bound by format rather than size: every name the app stores is well under it, at most a few hundred characters. Each record keeps only the safe name it's restored under, cut to 255 code points, and one of the app's own MIME types, so a small crafted index can't fill memory with long names. Only files the messages refer to are restored; referenced files the archive lacks are counted as missing.
- **What the check holds.** No row, and nothing that grows with a crafted string's length. The summary keeps each distinct origin per kind (the dialog names the first five and counts the rest), and the referenced file ids in a set; a reference the index doesn't list and this device doesn't store is counted as missing, from one query for the stored ids.
- **Size.** Beyond the manifest limit under Entries, nothing but free space, checked once before anything is written (files and rows together). Entries whose bytes overlap are refused when read (zip.js), so declared sizes can't add up to more than the file holds.
- **Space.** The files to write plus the row bytes must fit in `navigator.storage.estimate()`'s free quota, or the dialog never opens and the error says how much to free. Row bytes count twice, for a full backup and a chat alike: the SQLite row and its PowerSync upload-queue copy. The rows alone are checked first, before any is read.

The dialog then says what the file holds: the rows, the attachments (how many, their size, how many are already here and how many are missing), and, for a full backup, what it changes about how the app connects to services (MCP servers and models with their own address, with their origins; provider connections; agents; saved keys and tokens). A v1 full backup gets the same summary.

### Account-mismatch guard

No DB write happens until the user confirms, and the dialog is built from a read-only preview. `summarizeExportEnvelope` ([`src/dal/import.ts`](../../../src/dal/import.ts)) re-checks a v1 envelope and returns the total row count, the formatted `exportedAt`, the exporting user's email and the sensitive-table summary; `inspectArchive` returns the same summary for an archive. Both run as soon as the file is picked. When both emails exist and differ (case-insensitively), it sets `accountMismatch`. For a full backup the dialog adds a destructive-styled warning; for a single-chat file it notes which account the chat came from (see [Single-chat files](#single-chat-files)).

Email rather than `user.id`, because Better Auth issues a new id when an account is deleted and recreated while the email stays stable. It stays `false` when either side is missing, so a legacy export without an email raises no false alarm. For a full backup the mistake is unrecoverable: the `userId` re-stamp makes foreign rows indistinguishable from the user's own.

### Post-Workspaces follow-up

Once every user-content table carries a `workspaceId`, workspace handling stays deterministic and UI-free (no picker).

- **v1 files (no `workspaceId`):** rows are stamped with the default workspace's id on insert.
- **v2+ files (rows carry `workspaceId`):** preserved verbatim. If the workspace is missing locally, the importer creates it (or skips the row, TBD when v2 ships).

## Single-chat files

The chat menu's **Export** item (in the sidebar, on desktop and mobile) opens the same options step (**Include attachments**, expected size) and then saves one chat. It is an archive, `thunderbolt-chat-<title>-YYYY-MM-DD.zip`, with `"kind": "chat"`, the two chat tables and the files the chat's messages refer to, read through the same rows as a full backup ([`src/dal/export-rows.ts`](../../../src/dal/export-rows.ts)). Older v1 chat files (`.json`, `"kind": "chat"`, no files) still import. The title is cut to 40 characters of letters (with their combining marks), digits, spaces, dots, dashes and underscores. The rows are the `chat_threads` row and every message the thread holds, edited-away branches included. Soft-deleted messages are left out, as the chat itself shows them. **Settings → Preferences → Data → Import Data** reads it back.

The archive export runs as the tab's one transfer job ([`src/lib/transfer-job.ts`](../../../src/lib/transfer-job.ts)), so its progress and Cancel button show in the sidebar while a full export or import shows in Settings, and neither starts while the other runs.

**In Settings**, an export or import runs in a dialog ([`src/settings/data-transfer/`](../../../src/settings/data-transfer/)).

- **Import Data** shows "Checking file…" while the picked file is checked. The dialog then asks for confirmation, shows the progress with **Close** (the import keeps running; reopening Settings → Preferences shows the dialog again), and ends on the result: a headline (imported or "Import failed"), the counts (chats, messages, files restored), and only what went wrong or was left out.
- **Export My Data** first opens an options step ([`src/components/export-options/`](../../../src/components/export-options/), shared with the sidebar's chat export): an **Include attachments** switch, on by default, and the file's size as "Up to X", "Calculating size…" until known. The estimate ([`src/dal/archive-estimate.ts`](../../../src/dal/archive-estimate.ts)) sums the lines the part writer would write, before compression, room for every entry's zip headers and the file index, and the sizes of the referenced attachments, so the saved file is never larger, read from the attachment store's `[id, size]` index without loading any bytes or visiting unrelated files. The export never waits for it, and closing the step stops it. The step's **Export** button opens the save picker straight from the click. It then shows "Exporting…" for as long as the export runs. The dialog opens once the file is being written, past the save picker, so a dismissed picker opens nothing. It shows the progress with Stop until the file is handed over (Stop returns to idle) and **Close**, and ends on "Export saved" with the file's name and any attachments left out, or on "Export failed".
- **Esc** follows the step: it cancels the confirmation, closes a running transfer's dialog (the job keeps running), and closes a result like Done.
- **On mobile** the dialog is a bottom sheet, where a swipe down or a tap on the backdrop acts like Esc. On both, the title and the actions stay in view and the rest scrolls.
- While the dialog is closed, the section shows one row with the bar and **Show**, or the result in one line with **View details**. Done clears the result.

The file is meant to be shared, so it leaves out what a full backup keeps:

- the `userId` of every row (the importer stamps its own anyway);
- each MCP server URL in `metadata.mcpTools`, cut to its origin (a hosted server's path or query can hold a token; the origin still picks the tool icon), and the older `metadata.mcpServers` record;
- `metadata.debugTranscript`, the link to a debug capture.

It still names its exporter in `user` (id and email), because the importer needs them to tell its own chat from someone else's. Message content, tool calls and results, reasoning and cited sources are the conversation, so they stay.

**Detection.** For a v1 file, `detectChatImport` ([`src/dal/chat-import.ts`](../../../src/dal/chat-import.ts)) needs exactly one thread, with every message belonging to it. An unmarked file (older, or hand-made) must hold nothing else. An archive is a chat only when its manifest says `kind: "chat"`; an unmarked one imports as a full backup, under the full backup's dialog. A full backup always has settings and model rows, so it is never taken for a chat. A file marked `kind: "chat"` may carry other tables, so a later format can add some.

**Only the chat is written.** Once a file is recognized as a chat, the import writes `chat_threads` and `chat_messages` and lists any other table in `ignoredTableNames`. The dialog says "one chat", so a file can't use it to change settings, models or servers on the side.

**Whose file it is.** `isSameAccount` ([`src/dal/import.ts`](../../../src/dal/import.ts)) ties the file to the importing account only on a positive match:

- **Emails, when both sides have one**, as in the account-mismatch guard above. A deleted and recreated account has a new id, but its old rows went with the deletion, so the original ids are free.
- **Otherwise equal, non-empty user ids.**
- **A signed-out side never matches.** Rows made while signed out are uploaded by whichever account signs in first, and their ids may already be owned.

The file states its own exporter, so this is a claim, not proof. A file that claims the importer's email keeps its own ids and shows no different-account note. It still writes only that chat, under ids it carries, so it can only overwrite messages whose ids its author already knows.

The preview and the import use the same answer, and the dialog shows one sentence: "updated" for the same account, "adds a copy" otherwise.

**Same account: ids kept.** The import writes the file's thread and messages over the local ones, and restores the chat if it was deleted. It is a merge: local messages the file lacks stay.

**Otherwise: ids re-keyed.** The backend resolves `chat_threads` and `chat_messages` uploads on `id` alone and only lets the owner update a row (`backend/src/dal/powersync.ts`). A chat that kept another account's ids would be stored locally and acknowledged on upload, but never stored on the server, so it would never reach the importing account's other devices.

- `rekeyChat` derives each new id from an owner key and the original id. Each row's new ids depend on that row alone, so an archive copy is re-keyed one row at a time as it streams (`createChatRekey`), with the same ids. The owner key is the importing user's id, or `device:<device id>` when signed out; the prefix keeps the two from ever colliding.
- Messages are listed in id order, and the app's ids are uuid v7, whose first half is the time. A new id keeps its 48-bit timestamp and keeps the generator's 32-bit same-millisecond counter (30 bits whole, 2 in a shared hex digit) and takes the other 42 bits from a UUID v5 of the owner key and the original id, so the copy keeps the original's order, also within one millisecond, before any message written later. An id that isn't a uuid v7 is replaced by the UUID v5 whole.
- `chatThreadId` and `parentId` follow, so the message tree survives.
- Importing the same file (or a newer export of the chat) again under the same owner key gives the same ids, so it updates the copy's messages and finishes one an earlier import left half written. A stored message under a derived id is updated only if it is in the copy's thread, and a stored thread is never updated (it has no copy marker), so a crafted source id can't be steered onto another row. The cost is that a re-import doesn't refresh the copy's title. A different key makes another copy: importing while signed out and again after signing in, or again after signing out (which gives the device a new id).
- The thread drops `projectId` and `acpSessionId`, which point at the other account's data.
- In a chat archive copied from another account, attachment references move too: each `localFileId` and office file id of a file the archive holds becomes `ownedFileId` (a UUID v5 of the owner key, `:file:` and the original id, so it never equals a message id derived from the same source), and the importer stores the archive's files under those ids, so references and bytes agree, and a forged archive can't plant bytes under a file id the importer's other messages use. Importing again finds them stored and keeps them. A same-account chat archive keeps its original ids, references and files alike, like a full backup, so the files other devices hold still match; a file already stored is never overwritten. A reference to a file the archive lacks keeps its id, so it still opens a file this device has. A v1 JSON copy carries no files, so its references keep their ids, and they still open on a device that has the files.
- A signed-out user importing their own export gets a copy too, for the reason above.

**Not carried.**

- A v1 chat file holds no attachments. The message still shows the file's name, as on any other device, but the file can't be opened.
- A quote part's `sourceMessageId` and a message's `metadata.debugTranscript.threadId` are not re-keyed.
- A legacy `chat-reasoning-effort:<threadId>:<modelId>` setting still names the original thread id, so it no longer matches the copy.
- `agentId`, `triggeredBy` and message `modelId` are kept as they are. A chat whose agent this account doesn't have opens with the agent it would otherwise pick.

### Full backups from another account

A full backup hits the same backend rule as a single chat, so it is re-keyed when `isOtherAccount` ([`src/dal/import.ts`](../../../src/dal/import.ts)) says the file names an account other than the signed-in importer's. It is stricter than the chat rule: a backup that names no exporter, or an importer with no user id, keeps its ids, so restoring one's own backup normally doesn't duplicate it (a backup with the same user id but a different email counts as another account's). `chat_threads`, `chat_messages`, `projects` and `triggers` (the tables the backend matches on `id` alone) get new ids from `createBackupRekey`, in v1 files and archives alike; a thread's `projectId` follows its project's new id, and other tables upsert as before. On a re-import a stored thread, project or trigger is never updated, and a stored message only inside its own copied thread, as for a chat copy. The id derivation, the dropped `acpSessionId` and the file references work as in the single-chat bullets above, and its "Not carried" list applies too.

## Known limitations

- **A backup that names no exporter, or is imported while signed out, keeps its ids.** Only a signed-in import of a backup naming another account is re-keyed (see [Full backups from another account](#full-backups-from-another-account)). An older or hand-made file, or an export made with no session, names no exporter. The backend resolves `chat_threads`, `chat_messages`, `projects` and `triggers` on `id` alone (`backend/src/db/powersync-schema.ts`), so if another account owns those ids, the rows stay on this device: their uploads are acknowledged and dropped.
- **Browser storage quota.** Inside the app on macOS and iOS it's about 15% of the disk. The import checks it first and says how much space is missing.
- **Staging space.** Safari and Firefox need free origin storage equal to the archive while staging an export. The staged copy stays until the next export, import or app start clears it. Clearing skips a copy written in the last minute, which a download may still be reading, and one another tab is still writing.
- **The sync queue.** A large import queues every row for upload, and sync waits until the queue drains. A failed full import is already partly on other devices.
- **A crash mid-export** leaves no file in Chromium (the picker commits on close) and a partial staged copy elsewhere, which the next export clears. An archive cut short is reported as incomplete.
- **iOS suspends a backgrounded app** after about 30 seconds. An import can be finished by importing again; an export starts over.
- **Linux IPC.** The desktop chunks rely on Tauri's custom-protocol IPC carrying raw bytes. A WebKitGTK that falls back to `postMessage` serializes each 8 MiB chunk as a number array, which is slow.
- **Older apps can't read an archive.** Given a `.zip`, they report that it couldn't be parsed as JSON.
- **Rows can be slightly inconsistent.** There's no read transaction, so an export taken while sync writes can hold rows from just before and just after a change.
- **iOS copies a picked file first.** The file input copies it to a temporary folder, so a multi-GB import needs that much free disk on top of the quota.
- **Memory.** No archive import holds its rows: each part is read a line at a time, so a batch and one row are in memory at once. A v1 JSON file is still read whole, so it keeps its 200 MB cap. A restored file streams into a Blob, but the attachment store saves it as bytes, so it takes about twice its size while it's written. Where staging isn't available, the whole export is built in memory before it's downloaded.
- **Plaintext at rest.** No encryption-at-rest on the file; users should treat it like their account password.
- **No backup of E2E key material.** The Content Key lives in the device's keyring (see [`e2e-encryption.md`](e2e-encryption.md)). Importing on a different device requires the standard device-approval flow.

### Provider connections

`provider_connections` includes metadata for every connection. `provider_connection_secrets` exports only the user-entered `apiKey` and its routing binding for API-key connections. OAuth access/refresh tokens and authorization generations are excluded. Import restores provider metadata before the keys, then checks each key, as it's written, against its connection as the import just wrote it or as this device stores it. A key whose connection is missing or doesn't match its binding, or whose credentials can't be read, is skipped, and the import goes on; the result counts it ("1 saved key didn't match its connection and wasn't imported."). This holds for a v1 JSON file too, which shares the write. Each restored key gets a fresh local credential generation, and OAuth secret rows are ignored even when a file supplies them. OAuth connections must be signed in again on the importing device.
