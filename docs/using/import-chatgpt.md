# Import ChatGPT conversations

In **Settings → Preferences → Import Your Data**, choose **Import Data**.
Select your ChatGPT ZIP export directly, or select an extracted `conversations.json`.
For split JSON exports, select all `conversations-NNN.json` files together.
ZIPs may contain those files at the root or inside a folder. Images and documents
the conversations refer to are imported from the same ZIP; other entries, such as
`chat.html` and voice recordings, are not decompressed or imported.

Conversation JSON has a combined 200 MB limit, measured after decompression for
ZIPs. If the conversation data exceeds that limit, extract the archive and import
smaller batches of JSON files. Images and documents don't count against this limit:
the preview only matches them by name, and they're read one at a time when you
confirm. The import is refused if this device doesn't have room for them. Choose one
ZIP at a time; encrypted, damaged, or empty archives are rejected.

Review the conversation/message counts and skipped content, then choose
**Import**. Canceling the preview writes nothing. Importing creates new chats in
your current account; importing the same files again creates additional copies.
Existing chats are not replaced. Imported chats sync through the same mechanism
as other Thunderbolt chats.

The importer preserves conversation titles, readable user/assistant text, and
timestamps. ChatGPT's selected message branch is imported; if the export has no
selection, the newest leaf is used. Alternate branches, system/tool messages,
hidden reasoning, and voice recordings are omitted (voice transcripts are kept).
Skipped messages and content are reported in the preview. Empty chats are skipped.
Malformed exports are rejected before any database writes.

## Images and documents

From a ZIP, the importer brings in the images and documents your messages show:
photos and files you uploaded, and images ChatGPT generated (DALL·E and later image
generation), which appear on the reply that followed them. Supported types are the
ones you can attach in a chat: PNG, JPEG, WebP, GIF, PDF, Word, Excel, PowerPoint,
Markdown, plain text, CSV and JSON, up to 512 MB each. The preview counts the files
it will import and the ones it skips. ChatGPT exports often leave some files out,
and a skipped file isn't shown on its message.

Selecting `conversations.json` on its own imports the text only, because the files
live in the ZIP. Imported files are stored on this device like any attachment: they
aren't synced, so other devices show the chat without them. If the import fails
after storing files, it removes them again. Each import stores its own copy.

Native Thunderbolt ZIP and JSON backups continue to use the same import button and
retain their existing restore behavior.

## Adding another provider

`src/lib/conversation-import/types.ts` defines `ConversationImportAdapter`:

- `id` and `label` identify the provider.
- Optional `acceptsArchiveEntry(path)` identifies conversation JSON in ZIPs; the shared
  reader enforces decompression limits and leaves other entries unread.
- `accepts(payload)` recognizes its JSON container without trusting its contents.
- Optional `archiveFileId(path)` names the provider file id a ZIP entry holds, so the
  shared reader can match each message's attachments to a file.
- `parse(payloads)` validates every selected file and returns `ParsedConversations`:
  ordered messages with their text and attachment references (provider id, plus a
  name and type when the export records them), millisecond timestamps (or `null`),
  and omission counts.

Implement an adapter for Claude or Gemini and register it in
`conversationImportAdapters`. Keep provider fields and branch selection inside
the adapter. `createConversationImport` owns Thunderbolt UUIDs, message parent
links, attachment parts and the database envelope; `createZipFileSource` matches
attachments to ZIP entries and checks their type and size; and
`importConversations` stores the files before the rows. The shared file picker, preview, and
`importUserData` transaction handle reading, confirmation, account ownership, and
persistence. Adapters must not perform database writes or network requests.

Add fixtures for that provider, malformed input tests, and a database round-trip
test. The example adapter test demonstrates the contract without ChatGPT fields.
