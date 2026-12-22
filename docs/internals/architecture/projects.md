# Projects

A **project** groups chats and supplies durable instructions every chat inside it
inherits, plus optional default agent, model and effort for new chats. It has no document set ([why](#knowledge-and-why-it-isnt-here)).

## Mental model

```
projects
    ^
    └──< chat_threads.project_id   (membership, nullable)
```

| Flows into each chat            | What it is                                                                         |
| ------------------------------- | ---------------------------------------------------------------------------------- |
| Instructions                    | Injected into the system prompt on every send                                      |
| `search_project_chats`          | Tool for searching the project's _other_ conversations                             |
| Default agent, model and effort | Applied only when a new chat opens from the project; existing chats keep their own |

Chats are otherwise isolated: one never sees another's transcript unless the
model searches for it. Saved memory is account-wide, not per project: while it
is on with the Built-in provider, every built-in-agent chat, in a project or not,
gets the same memory document. With Reference earlier chats on, a tool-capable
model gets `search_sessions` in place of `search_project_chats`, reaching every
other chat ([memory and session recall](memory-and-session-recall.md)).

## Knowledge, and why it isn't here

An earlier version synced a knowledge set: files attached in a project's chats,
run through the file transformers and stored as extracted **text** (not bytes,
since `src/lib/file-blob-storage.ts` keeps attachment blobs device-local). It is
removed completely: no `project_files` table, uploader, aggregate view,
assistant-written notes, or prompt budget. Rebuilding it means rebuilding:

- a one-door file model (the composer was the only file picker, and a chat's
  attachments were absorbed into its project);
- a ~12k-token budget with whole-document inclusion, evicting assistant-written
  notes before anything the user added;
- `<document>` sandboxing, so a knowledge document carrying third-party text
  cannot close its own delimiter.

Chats in a project stay **searchable** (never dependent on knowledge). Artifacts
remain in their source chats.

## Prompt injection

`buildProjectPromptSection` renders a `# Project` block. Placement is deliberate:

- **STABLE half of the prompt.** `createPromptParts` splits the system prompt
  into a cacheable prefix and a per-send suffix (the timestamp), and
  `harnessSignature` fingerprints the stable half. Caching works across turns,
  and editing instructions mid-thread rebuilds the harness by itself with no
  invalidation code.
- **Under `# Context`, never trailing.** `src/ai/prompt.ts` requires that
  user-controlled text not sit last, where it reads as the most-recent
  instruction.

## Cross-chat search is keyword-only

`search_project_chats` queries the FTS5 index (`search_index`,
`unicode61 remove_diacritics 2`, BM25 with titles weighted 10×), scoped to
`entity_type = 'message'` and the project's sibling threads. The current chat is
excluded; its history is already in context. The tool is registered only while
Reference earlier chats (`session_history_enabled`) is off: with it on,
`search_sessions` and `read_session` already reach the project's chats. Scripts unicode61 cannot tokenize
(Japanese, Thai) fall back to substring matching (`src/search/query-plan.ts`).

**There are no embeddings anywhere in the app**, so a differently-phrased
question misses. Two mitigations, both wording:

- the tool description says this is keyword search, and to retry with synonyms;
- an empty result _explains why it might be empty_, since the likeliest failure
  of a lexical index is the model reporting "you never discussed that" when only
  the vocabulary differed.

The prompt must also **advertise the tool** (`hasSearchableChats`). Without that
line the model answers "I can't see your other chats" without ever calling it.

## Reactivity: compile queries, don't invalidate them

`powersyncTableToQueryKeys` (`shared/powersync-tables.ts`) looks like the
invalidation map for synced data but **has no consumer**.
Updates come from PowerSync's own reactivity, so a query refreshes only if it is
compiled through `toCompilableQuery`.

Project reads in React use `useProjects` and the shared chat-activity query. Plain TanStack
queries with manual `refetch()` went stale on changes from another device, and
adding map entries would have looked like a fix while doing nothing. A single
project is read with the non-reactive `getProject`, which with the other
`getProject*` functions serves callers outside React (the prompt path).

## Membership lives on the session

`chat_threads.project_id` is the source of truth, but the row isn't written until
the **first message save** (`getOrCreateChatThread`). Until then a chat carries
`ChatSession.projectId`, resolved at hydration from the persisted row or, for a
new chat, the `?projectId=` search param. `selectedAgent` works the same way.

A new chat started from a project resolves its agent and model from the project's
defaults (`default_agent_id`, `default_model_id`), ahead of the account-wide last
used. A default that no longer resolves (agent missing or disabled, model deleted,
disabled or not ready) falls through to the global choice. The default effort rides
on `ChatSession.reasoningEffortOverride`, keyed to the default model: send time and
the composer effort control use it only while that model is selected, and nothing
is written to `selected_agent`, `selected_model` or the model's saved effort.
Picking an effort in the composer writes the model row as before and clears the
override.

Dragging a chat into a project updates both the row and the live session;
`updateSession` **throws** on a chat with no open session.

Deleting a project **orphans** its chats (`project_id` → null). Deleting a
workspace must never take conversations with it; removing them is a separate,
explicit action.

## UI surfaces

| Surface              | Notes                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Sidebar**          | Projects and Recents are collapsible sections in one scroll area. Project folders expand to their chats. Each list starts at five items; Show more reveals five more. The active item remains visible.                                                                                                                                                                                                                                                                                                                                                        |
| **Project actions**  | Desktop hover reveals a new-chat button and the vertical menu; right-click offers the same actions. Mobile uses long-press. New chat, Pin/Unpin, Edit, and Delete are available from the project menu.                                                                                                                                                                                                                                                                                                                                                        |
| **Create/edit form** | `ProjectCreateDialog` asks for name and emoji. `ProjectEditorDialog` exposes description, shared instructions and the defaults for new chats (agent, model, reasoning effort) through `ProjectForm`. "No default" in the agent picker clears all three; an external agent hides and clears model and effort, and changing the model clears the effort. Once an effort is set, the only way back to unset is to change the model, pick an external agent or set the agent to "No default". The chat-header badge opens these settings without navigating away. |
| **Existing links**   | `/projects` redirects to chat home; `/projects/:projectId` starts a chat with that project selected. The old project list, detail page, and comparison routes are removed.                                                                                                                                                                                                                                                                                                                                                                                    |
| **Emoji icons**      | The Unicode catalog is loaded dynamically and virtualized. Emoji use the operating system’s native glyphs, without bundled artwork or image requests.                                                                                                                                                                                                                                                                                                                                                                                                         |

Projects and chats sort by their latest live message, with creation as the floor;
explicit project pin order remains first. Metadata edits do not bump recency.

Starting a drag does not expand folders or remove the five-item cap. The
"Remove from project" drop target appears only for a chat that belongs to a
project. **Move** remains searchable for reaching any folder.

The burn action and its search command delete **only chats outside projects**.
They soft-delete and scrub the matching threads and messages in one transaction;
project chats and their artifacts remain intact. Deleting a project itself keeps
its chats and makes them standalone, as the confirmation explains.

## Deployment

One synced table (`projects`). Its bucket rule shipped with the feature in #1215
(2026-08-17) and is present in all three sync-rule configs:
`powersync-service/config/config.yaml`, `deploy/config/powersync-config.yaml` and
`deploy/k8s/templates/configmaps.yaml`.

Rules and frontend shipped in one PR: safe, but not instant. The backend's upload
validator derives from `shared/powersync-tables.ts`, so writes persisted in
Postgres from merge and no data could be lost. But sync rules are baked into
`ghcr.io/thunderbird/thunderbolt/thunderbolt-powersync` (built by
`images-publish.yml` on merge) and the Render `powersync` service does **not**
auto-deploy, so until that roll the table had no buckets and a second device saw
nothing. Once the image is live PowerSync re-processes and the gap self-heals,
with no migration or manual repair. Procedure, including the manual Render roll (beta first):
[powersync-account-devices.md](powersync-account-devices.md#pr-flow-for-adding-tables).

`chat_threads.project_id` and the `default_agent_id`, `default_model_id` and
`default_reasoning_effort` columns need no sync-rule change; those rules are `SELECT *`.
The columns are nullable, so a previous-release device ignores them. All three are in
`encryptedColumnsMap` with `name`, `description` and `instructions`, so the server cannot choose a
project's default agent or model.
Account deletion needs no code: the table cascades on `user_id`. Export derives
from the PowerSync schema, whose allowlist test forces a conscious
include/exclude on any future table.

## Source map

| Concern                                              | File                                                                                                       |
| ---------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| Tables (frontend / backend)                          | `src/db/tables.ts`, `backend/src/db/powersync-schema.ts`                                                   |
| Encrypted columns                                    | `src/db/encryption/config.ts`                                                                              |
| Data access + live hooks                             | `src/dal/projects.ts`                                                                                      |
| Prompt section                                       | `src/projects/project-prompt.ts`                                                                           |
| Loading a send's project context                     | `src/projects/load-project-context.ts`                                                                     |
| Cross-chat search tool                               | `src/projects/project-search-tool.ts`                                                                      |
| Sidebar tree                                         | `src/layout/sidebar/project-tree.tsx`, `project-tree-row.tsx`                                              |
| Project actions and editor                           | `src/projects/project-actions.tsx`, `project-editor-dialog.tsx`                                            |
| Create/edit form (shared)                            | `src/projects/project-form.tsx`                                                                            |
| Emoji icon picker                                    | `src/projects/emoji-picker.tsx`, `src/projects/use-emoji-picker-state.ts`, `src/projects/emoji-catalog.ts` |
| Project glyph (chosen emoji, or the folder fallback) | `src/projects/project-icon.tsx`                                                                            |
| Drag-to-project                                      | `src/projects/chat-drop.ts`, `src/layout/sidebar/project-drop-row.tsx`                                     |
| Moving a chat (shared by drop + menu)                | `src/projects/use-move-chat-to-project.ts`                                                                 |
| Project picker (menu path, all platforms)            | `src/projects/move-chat-to-project-dialog.tsx`                                                             |
| Chat header badge                                    | `src/projects/project-badge.tsx`                                                                           |

## Known gaps

- **Search is lexical, not semantic.** Vector search needs an embedding model, a
  vector store, and a privacy decision about sending message text to a provider.
- **Touch drag is unverified.** Both mobile and desktop show project folders.
  Every platform reaches membership through **Move** in a chat's
  action menu (long-press on mobile, right-click or `⋯` on desktop), which opens
  `MoveChatToProjectDialog`. The sidebar owns one dialog instance rather than one
  per row, since the list is virtualized and hundreds of rows long.
- **E2EE has not been exercised.** The FTS index assumes message JSON is plaintext locally.
- **The pinned emoji category label is an overlay, not `position: sticky`.**
  `virtua` unmounts offscreen rows, so a sticky in-flow heading disappears
  exactly when it should stick. The label derives from the scroll offset
  (`findItemIndex`), driven by a scroll handler rather than by layout.
- **Remote and managed ACP agents get project instructions, not the project
  tool.** ACP has no system channel, so `chat-instance.ts` renders the section
  and the adapter folds it into the prompt text (`composeAcpPrompt`).
  `search_project_chats` is an AI-SDK tool and an ACP agent runs its own toolset,
  so advertising it would invite calls to something that does not exist. The
  lookup is gated on the session's `projectId`, so a chat outside a project
  never pays for it. The hosted agent gets the same section, sent in the
  request's `instructions` field and appended to its system prompt.
