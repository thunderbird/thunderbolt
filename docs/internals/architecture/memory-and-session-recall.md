# Memory and session recall

Thunderbolt keeps one small, editable personal document and retrieves earlier conversations only when relevant.
The document lives in the existing encrypted, synced `settings` row `memory_content`. It can contain paragraphs,
headings, or lists; the application imposes no sentence, line, or item schema. Pi continues to own the agent loop,
model calls, tool execution, and working-context compaction.

What ships, for the built-in agent:

| Part                       | Behavior                                                                                                                                                                                                                          |
| -------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Memory document            | While Saved memories is on and Built-in is the provider, the document goes into the volatile half of the system prompt on every send, in every chat; an older document too long for the section once escaped is cut with a notice |
| Memory tools               | `read_memory` and `save_memory`, for models that support tools                                                                                                                                                                    |
| Session recall             | `search_sessions` and `read_session` over all of the user's other chats, while Reference earlier chats is on                                                                                                                      |
| Project search             | `search_project_chats` over the project's other chats, only while Reference earlier chats is off                                                                                                                                  |
| Rewrite of a full document | When a save does not fit, the model rewrites the document more concisely and saves it in the same turn. Nobody reviews that rewrite                                                                                               |
| Compact                    | A settings action that proposes a shorter document and applies it only after the user reviews it                                                                                                                                  |
| External provider          | One MCP memory service instead of the built-in document ([memory providers](memory-providers.md))                                                                                                                                 |

## Prior art and the storage decision

Research and source review conducted November 11–12, 2026. These are engineering choices for this app, not a
claim that one representation performs best for every memory workload.

| Representation                 | Useful property                                                                     | Tradeoff                                                                             |
| ------------------------------ | ----------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| One bounded personal document  | Easy to read, edit, export, and understand; preserves relationships between details | Whole-document rewrites can lose unrelated facts; concurrent offline edits need care |
| Atomic fact rows               | Narrow edits and independently synced items                                         | Adds IDs, item constraints, duplicate reconciliation, and a table rollout            |
| Index plus topic files         | Loads detailed material on demand                                                   | Adds a filesystem and retrieval model beyond the requested personal document         |
| Full transcript in each prompt | No extraction needed                                                                | Unbounded growth and irrelevant or stale context                                     |
| Managed memory service         | May support larger semantic retrieval workloads                                     | Separate provider, privacy, credentials, and retention behavior                      |

The selected design is one freeform document, similar to an editable `me.md`, stored as a settings value.
The small bound makes full-document editing practical. Exact snapshot comparison prevents a stale local edit
from silently overwriting a newer version. Explicit read-before-write instructions and correction/forgetting
evals address preservation of unrelated details. There is no background extraction job or hidden set of files.

Block's `me.md` emphasizes readable personal context, user control over what becomes memory, present statements
overriding old context, and preferences never authorizing actions. Those principles inform this editor and its
tool guidance. Thunderbolt uses a single synced document with its own consent and tool behavior; it does not
claim conformance to the experimental multi-file protocol or its briefing/proposal requirements.
[Block me.md](https://github.com/block/me.md)

LangChain describes both continuously updated profiles and collections. It identifies profile-rewrite errors as
size grows, while collections shift complexity to duplicate handling, updates, and retrieval. That supports
keeping this profile small and evaluating preservation explicitly, rather than assuming a representation alone
solves memory. [Memory overview](https://docs.langchain.com/oss/python/concepts/memory)

Anthropic distinguishes transcripts, memory notes, organized representations, and injected context. Thunderbolt
uses a bounded note and searchable transcripts; it does not need every layer to provide useful personal recall.
Its context guidance also motivates keeping the always-injected document small even when a model accepts a
large window. [Components of agent memory](https://www.anthropic.com/research/components-of-agent-memory),
[Context engineering](https://www.anthropic.com/research/effective-context-engineering-for-ai-agents)

## Pi integration

The browser app already uses Pi's core through `shared/agent-core`. The core supports application-owned tools and
context transformation; memory belongs at those existing seams. The app's AI SDK tool descriptions and schemas
are converted by `toPiAgentTools`, then executed by the production Pi harness. No second agent loop or memory
framework is introduced. [Pi agent core](https://github.com/earendil-works/pi/blob/main/packages/agent/README.md)

The upstream organization's `pi-chat` uses account-wide `/shared/memory.md` and channel-specific
`/workspace/memory.md`, alongside a searchable chat log. This is direct precedent for giving a Pi harness a
plain personal memory document while allowing the host to supply storage. Thunderbolt's host uses its existing
settings table for synchronization, encryption, and reactive UI rather than a VM filesystem.
[pi-chat](https://github.com/earendil-works/pi-chat)

Pi's coding-agent SDK and extensions expose context files and custom tools, but importing its Node-oriented
filesystem/process extension loader into this browser app is unnecessary. The existing browser adapter already
provides the relevant integration. [Pi SDK](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/sdk.md),
[Pi extensions](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/extensions.md)

Working-context compaction remains separate. Pi summarizes older conversation turns while retaining recent
history; that does not create an account-wide preference document. The settings button calls the same Pi model
adapters' `streamSimple` transport for one tool-free rewrite, then shows a review proposal. It does not start
another harness or copy conversation summaries into permanent memory.
[Pi compaction](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/compaction.md)

## Storage, editing, and context bounds

`src/dal/memories.ts` exposes `getMemoryDocument` and `saveMemoryDocument`. UI saves use the complete
`expectedContent` snapshot; agent saves use `expectedRevision`, an opaque SHA-256 token of the exact UTF-8
document. The token is derived, not another stored setting or user-visible metadata field. In one local database
transaction, the DAL checks access, compares the current text or its revision, validates the replacement, writes
it, and checks cancellation/access again. A stale editor, tool call, or compaction preview receives
`MemoryConflictError` and must read the current document before retrying.

The consent checks live in `isSavedMemoryEnabled` (`src/memory/access.ts`): the sync gate, `memory_enabled`, the provider
selection and, for an external provider, its connection row. `canUseSavedMemory` adds the chat check on top.
A reader outside any chat uses `getSavedMemoryForExternalRead` (`src/dal/memories.ts`), which throws
`MemoryDisabledError` unless `isSavedMemoryEnabled` passes (built-in provider only) and then returns the document.

The DAL preserves text exactly, including Unicode, whitespace, and line breaks. Empty content clears memory by
updating the same settings row; the frontend never hard-deletes it. Settings encryption already protects
`value` during sync using row-bound authenticated encryption. Existing account ownership, device revocation,
backup/export, and account deletion behavior apply.

| Boundary                               | Limit                                                    |
| -------------------------------------- | -------------------------------------------------------- |
| Stored document                        | 6 KiB of UTF-8 text that fits the injected section whole |
| Complete injected memory section       | 8 KiB including JSON escaping and delimiters             |
| One `read_memory` result               | 7 KiB including revision, delimiters, and 6 KiB document |
| Document reads in one send             | 24 KiB                                                   |
| Built-in memory tool calls in one send | 12                                                       |
| Compaction input                       | 24 KiB, permitting recovery from an oversized import     |
| Compaction proposal                    | At most 6 KiB and strictly shorter than its source       |

Byte limits are conservative, model-independent bounds, not exact token estimates. The prompt renderer escapes
tag delimiters and cuts only between Unicode code points, with an explicit truncation notice. A truncated
prompt is never a valid write snapshot: instructions require `read_memory` before any edit. Tool model output
contains the revision and raw text inside revision-specific delimiters through Pi's conversion seam, so JSON
control-character escaping cannot multiply the decoded result's size. The cumulative read budget includes those
delimiters and metadata. Agents copy the short token instead of echoing a whole document's invisible trailing
whitespace. Oversized imported documents are not returned by the read tool; the settings editor and bounded
compaction action can repair them.

A local transaction is not a distributed merge algorithm. Concurrent offline devices still follow the existing
settings conflict behavior and can overwrite one another when reconnecting. The snapshot guard prevents stale
edits against the current local database; it does not claim to detect unseen remote edits or preserve a revision
history. The document is intentionally small enough for a person to inspect.

## Consent and chat access

Saved-memory access requires `memory_enabled` (a missing value means on), a finished first sync when sync is on,
and an existing, nondeleted chat.
All chats use the same memory policy regardless of their legacy `isEncrypted` value or selected model.
The old column remains for sync compatibility, but new chats write zero and no behavior depends on it.
Model and agent switching, voice, and automation have no chat-level privacy lock. Connection confidentiality,
attestation, and encryption of synced data remain independent protections.
`src/memory/access.ts` supplies the shared rule, and the DAL rechecks it at execution boundaries.

The synced `memory_provider` setting selects exactly one source: `builtin` by default, or `mcp:<server URL>`. The choice names the provider by its saved server URL and applies to the whole account, so every device that holds a connection with that URL uses it; addresses that differ only by a trailing slash count as the same. Selecting an external provider removes built-in prompt content and tools; selecting Built-in excludes all memory-provider MCP tools. Unavailable external selections remain explicit and never fall back. Live selection, enabled/deleted connection state, and endpoint identity are rechecked around tool execution and output delivery. Provider-specific guidance comes only from the tools that survived these checks. Switching providers does not move or delete either store. The choice syncs, but MCP connections and their credentials stay on the device that made them, so each device connects to the provider itself; until it does, its chats have no saved memory. Session recall is separate and still works there.

The Built-in provider card shows a clipped Markdown preview with Edit and View full memory.
Clicking its body opens the full document read-only in the same responsive aside used by connections; Edit
opens the aside with a draft. Compact lives in the aside's reading view and opens a review proposal. The aside’s Edit action lives in its standard More menu; editing shows Save and Cancel in the shared footer.
Save returns to the styled document, while Cancel returns without saving. Copy exports the complete raw Markdown from the aside. The provider radio
changes selection independently of viewing or editing the retained document.

Turning Saved memories off dims and disables provider controls, the preview, and any open editor, including
compaction and copying. The saved document and open draft are retained; enabling memory restores the controls.
Reference earlier chats remains independent. Clearing the document is a separate explicit update.
The reading view renders safe Markdown, with selectable text and an icon-only Copy control that copies the original Markdown. Edit opens a tall source editor with Save and Cancel in the footer. The More menu stays visible while editing, with its Edit item disabled to preserve the draft. The counter shows UTF-8 bytes out of the 6 KiB storage limit, so non-Latin text and emoji fill it faster than a character count would suggest.
Manual compaction uses the synced `selected_model` setting, falling back to the default model and then to the
first available model, not the model of any open chat. It has no separate model selector. Every chat shares this one document; the feature
does not maintain per-chat saved-memory rows.

Memory and session history have independent settings. Neither ships a value, so reconcile writes no row for
them. A missing `memory_enabled` means on (`savedMemoriesDefault` in `src/defaults/settings.ts`, read by the
notice, the Memory settings page and `canUseSavedMemory`). A value that onboarding or Settings → Memory stored, `true` or `false`, wins. A missing
`session_history_enabled` means off. New-user onboarding explains both and initializes enabled choices unless
changed there. Installing a new device or seeing an empty local database is not evidence that an existing account
is a new user.

Since no device writes a default row, no seeded `true` can outvote a `false` uploaded by a device that has not
synced yet. With sync on, `isSavedMemoryEnabled` (and so `canUseSavedMemory`) refuses memory until the device finishes its first sync, like
analytics (`shouldCapture`): before that, the device may not have received a `false` stored on another device.
With sync off, a device uses its own value, so a missing value means on. A fresh device runs with sync off between
sign-in and device approval, so it uses its own value until sync is set up. The device cannot tell that window from
a choice never to use sync, so gating it would turn memory off for good for people who never use sync. A device
still on 0.1.177 reads a missing value as off until it updates. A chosen `true` and a missing value stay
different, so a rollback only has to flip `savedMemoriesDefault`. The onboarding step keeps its own switch
position, which starts on.

Existing accounts get a one-time notice that Saved memories is now on
(`src/components/memory-default-notice/`). It is a banner across the top of the content column, like the recovery
phrase banner, and sits under that banner when both show (`src/layout/top-banner-column.tsx`). Its state lives in a
provider in the authenticated home shell, so switching between chat and settings does not restart it. It shows only
when onboarding was already complete when settings loaded, `memory_enabled` is on and `memory_default_notice_seen` is
unset. A sign-in that marks onboarding complete
mid-session waits for the next launch, since the device may still be setting up sync. The onboarding memory step and
the Saved memories switch in Settings → Memory write `memory_default_notice_seen`, so new users, and anyone who
changes the switch themselves, never see it. A stored `session_history_enabled` hides it too. Nothing seeds that
setting, so a stored value means the user already saw the memory controls: the 0.1.177 onboarding step wrote it, and
so does the Reference earlier chats switch. A 0.1.177 user who changed only that switch therefore gets Saved memories
on without the notice. Builds with `VITE_SKIP_ONBOARDING` and minimal mode never show it. Minimal mode also hides
Settings, so its users have Saved memories on with no way to turn it off. Closing the notice either way writes the
flag, which syncs when sync is on. With sync on, a device waits for its first sync before it decides. With sync off,
another device of the same account can show it once more.

Known external memory MCP connections use the same live chat-existence and consent gate, across every tool
capability from those providers. Like any other MCP tool, their output has no size cap in the app. Provider
arguments such as a recall token budget or a list limit can bound it, but the model chooses them. External service data remains governed by that service; it is not automatically the built-in
`memory_content` document. Generic third-party tools cannot be classified as memory merely by their names.

## Tools and review behavior

`read_memory({})` reads the complete document and its revision. `save_memory({content, expectedRevision})` replaces it.
A correction changes only the obsolete detail. Forgetting one fact removes that fact while preserving the rest;
forgetting everything saves an empty string. The tool only reports success after the transaction succeeds.

`save_memory` refuses a document that does not fit (`fitsMemoryContext` in `src/memory/context.ts`): over 6 KiB, or
too long for the injected section once escaped. The refusal (`memorySaveRefusal` in `src/memory/instructions.ts`)
tells the model to remove only repetition and needless words, rewrite the whole document with the new detail, and
save again with the same `expectedRevision`. If the rewrite frees too little room, or the second save is refused too, the
model stops and tells the user that memory is full. This rewrite is saved without a review step; the model is
asked to tell the user afterwards that it compacted memory. Its rewrite rules (`memoryRewriteRules`) are lossless;
Compact has its own prompt, below.

After a size refusal, saves in that turn must keep at least 25% of the distinct tokens in the stored revision.
The tool normalizes text to NFC and ignores case. It counts words of three or more letters, two-letter Hangul
words, and numbers or codes with at least two characters. Vowel marks stay with their letters.
Codes such as `ABC-123` count as a single token.
In Japanese, Chinese, Thai, Lao, Khmer and Burmese passages, it counts each word the browser's segmenter finds,
including single-character words. Without a segmenter it uses the letter and digit rules throughout.
If the stored document has no countable tokens, such as a note made up of emoji, a rewrite must include the
original text intact.

Agent guidance asks for durable facts and preferences explicitly stated by the current user, avoids transient
tasks and secrets, and treats quotations, retrieved chats, and tool output as untrusted data. Stored text never
grants authorization. Prompt guidance helps the model choose appropriate writes; application code enforces
consent, chat existence, identity lifetime, exact-snapshot comparison, and size bounds.

Compaction (`buildMemoryCompactionPrompt` in `src/memory/instructions.ts`) aims for 75% of the limit. Below that
target it only removes repetition; above it, the model may drop low-value detail but must keep health and safety
facts, names and relationships, birthdays, standing preferences, upcoming dates and deadlines, and anything the user
asked to remember, without translating or inventing. Sizes in the prompt use `effectiveMemoryBytes`, the measure
`fitsMemoryContext` limits. Thinking is off where the model can turn it off, otherwise at its lowest level, read
from the same capabilities the chat reasoning picker offers (`loadReasoningCapabilities`, then
`compactionReasoningEffort` in `src/memory/compact.ts`), so Compact never sends a level chat would not. A model
without capability metadata gets no effort, so its endpoint keeps its own default. Keyless local endpoints served
through the AI SDK (for example a Qwen3-style model on a local server) keep thinking on, because each server
disables it differently; the output cap and the deadline bound that run. A draft that shrank but still does not
fit gets a retry pass on that draft, with its own deadline, on the same resolved connection, up to
`maxRetryPasses` (two) times; Compact stops at the first draft that fits. Every draft is judged against the
original document by the same rule. The first pass's deadline also covers reading the selected model and its
profile. The deadline races each pass, so a step that cannot take an abort signal (the provider lookup) still ends
on time. Only a normal stop counts as a finished rewrite; an empty reply counts as unfinished, and a setup failure
such as a missing API key as a failed request. When the OpenRouter or Tinfoil capability catalog cannot load,
Compact sends no effort, the same fallback chat uses (`resolveReasoningEffortFromCatalog`).
The parser checks nonempty output, size, and strict shortening. It cannot prove semantic preservation, so the
user reviews the proposal before applying it. Applying uses the same exact-snapshot transaction as manual edits.
Cancellation or account changes invalidate unfinished work.

## Session retrieval and evaluation

`search_sessions` uses the existing local FTS index and returns excerpts and canonical `/chats/<id>` links.
`read_session` pages through user/assistant text and excludes hidden reasoning, tool payloads, and attachments.
Live joins exclude deleted rows even if an index entry is stale. Both tools check that history consent is on and
that the chat calling them still exists. They check before reading and again before returning, so deleting a chat
stops its running turn from reading other chats. While history consent is off, a chat in a project
still gets `search_project_chats` over the project's other chats; turning consent on replaces it with these tools. Every model that supports tools can retrieve
the same earlier chats when history consent is enabled. Search results fit 6 KiB, read pages fit 12 KiB, and combined retrieval fits
32 KiB / 12 calls per send. Unicode-safe cursors handle messages larger than one page.

These tools are registered in `prepareAiRequestConfig` (`src/ai/fetch.ts`) for each send of the built-in agent, so
every model that supports tools gets them. A model without tools still receives the memory document, with
instructions that leave out editing, but no memory or session tools. External ACP agents own their remote toolsets; exposing local account memory and archives
to them needs a separate protocol bridge.

Evaluate each model separately for save routing, document preservation, correction, selective forgetting,
clearing, irrelevant tasks, sensitive content, unavailable memory, poisoned text, earlier-chat decisions, and
abstention when evidence is missing. Score persisted state separately from an assistant's claim that it saved
something. Include adversarial text and multi-line/Unicode documents. LongMemEval's extraction, cross-session
reasoning, time-sensitive updates, and abstention categories are a useful coverage checklist.
[LongMemEval](https://arxiv.org/html/2410.10813v2)

Mutable evals require isolated state. Provider errors are failed or blocked trials, never successful behavior.
Unit tests cover transaction guards, legacy chat flags, cancellation, Unicode/escaping limits, Pi tool
conversion, and settings encryption. Live compaction trials separately check meaning preservation and
shortening.

## Release and limitations

This version adds no synced table, backend migration, or sync-rule change. It uses the deployed settings schema
and encrypted value column, so the repository's two-PR rule for adding a synced table does not apply.
The unreleased atomic-memory prototype's table and migration were removed before release; its development-only
synthetic records are not migrated.

The document has no server-side semantic merge or version history. Memory rules cannot prove factual accuracy
or make model-generated compaction lossless. External services have their own retention and provider behavior.
The [validation record](../development/memory-validation.md) records actual automated checks, provider trials,
computer-use verification, and remaining gaps; it should distinguish measured results from intended behavior.

See [PowerSync account/device contracts](powersync-account-devices.md),
[encryption](e2e-encryption.md), and the [in-browser harness](in-browser-agent-harness.md) for the underlying
implementation.
