# Import ChatGPT conversations

In **Settings → Preferences → Import Your Data**, choose **Import Data**.
Select your ChatGPT ZIP export directly, or select an extracted `conversations.json`.
For split JSON exports, select all `conversations-NNN.json` files together.
ZIPs may contain those files at the root or inside a folder. Other entries,
including attachments and `chat.html`, are not decompressed or imported.

Conversation JSON has a combined 200 MB limit, measured after decompression for
ZIPs. If the conversation data exceeds that limit, extract the archive and import
smaller batches of JSON files. Large attachments do not count against this limit
because they stay unread. Choose one ZIP at a time; encrypted, damaged, or empty
archives are rejected.

Review the conversation/message counts and skipped content, then choose
**Import**. Canceling the preview writes nothing. Importing creates new chats in
your current account; importing the same files again creates additional copies.
Existing chats are not replaced. Imported chats sync through the same mechanism
as other Thunderbolt chats.

The importer preserves conversation titles, readable user/assistant text, and
timestamps. ChatGPT's selected message branch is imported; if the export has no
selection, the newest leaf is used. Alternate branches, system/tool messages,
hidden reasoning, and attachments are omitted. Text accompanying an image is
retained, and skipped messages/content are reported in the preview. Empty chats
are skipped. Malformed exports are rejected before any database writes.

Native Thunderbolt ZIP and JSON backups continue to use the same import button and
retain their existing restore behavior.

## Adding another provider

`src/lib/conversation-import/types.ts` defines `ConversationImportAdapter`:

- `id` and `label` identify the provider.
- Optional `acceptsArchiveEntry(path)` identifies conversation JSON in ZIPs; the shared
  reader enforces decompression limits and leaves other entries unread.
- `accepts(payload)` recognizes its JSON container without trusting its contents.
- `parse(payloads)` validates every selected file and returns `ParsedConversations`:
  ordered text messages, millisecond timestamps (or `null`), and omission counts.

Implement an adapter for Claude or Gemini and register it in
`conversationImportAdapters`. Keep provider fields and branch selection inside
the adapter. `createConversationImport` owns Thunderbolt UUIDs, message parent
links, and the database envelope. The shared file picker, preview, and
`importUserData` transaction handle reading, confirmation, account ownership, and
persistence. Adapters must not perform database writes or network requests.

Add fixtures for that provider, malformed input tests, and a database round-trip
test. The example adapter test demonstrates the contract without ChatGPT fields.
