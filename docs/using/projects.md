# Projects

A project is a folder for related chats plus a set of instructions every chat in it follows. Use one when the same context applies to many conversations, so you stop repeating it.

## Project or skill?

A project's instructions are always on for every chat inside it. Guidance you want available on demand belongs in a [skill](./skills.md), which the model loads only when the request calls for it.

## Create a project

Open **⋮ → New project** beside **Projects** in the sidebar, or long-press the **Projects** heading on mobile. Choose a name and an optional emoji. Description, shared instructions and the defaults for new chats can be added later through the project’s **Edit** action.

| Field        | Required | Limit             | What it does                                                       |
| ------------ | -------- | ----------------- | ------------------------------------------------------------------ |
| Icon         | No       | Any emoji         | Marks the project in the sidebar and chat headers                  |
| Name         | Yes      | 100 characters    | How the project is labelled everywhere                             |
| Description  | No       | Any length        | A note for you. It is not sent to the model                        |
| Instructions | No       | 20,000 characters | Applied to every chat in the project                               |
| Agent        | No       | Any enabled agent | The agent new chats in the project start with                      |
| Model        | No       | Any ready model   | The model new chats start with (Thunderbolt agent only)            |
| Effort       | No       | Per the model     | The reasoning effort new chats start with (Thunderbolt agent only) |

Instructions are plain prose, for example: `Reply in British English. Prefer bullet points over prose.` Edits take effect on the next message, including in chats already open. The agent, model and effort are defaults for new chats only: chats that already exist keep their own, and you can still change them in any chat. A project's default effort applies to a new chat until you reload; picking an effort in the chat saves it for that model on your account instead. If the default agent or model is later removed or disabled, new chats fall back to your usual choice.

## What a chat gets from its project

Every message in a chat carries the project's name and instructions, alongside the rest of the chat's context, once there are instructions to carry. On a tool-capable model the assistant can also keyword-search the project's other chats when you refer back to an earlier conversation. Beyond those two things the chats stay separate: nothing from one chat is pasted into another automatically, and the model sees another conversation only if it searches for it. [Saved memory](./memory.md) is the exception. It belongs to your account rather than to a project, so while it is on, every chat with the Thunderbolt agent, in a project or not, can use the same saved facts.

## Add chats to a project

**Move** in a chat's action menu both files a chat and removes it from a project, and on desktop you can drag a chat onto a project row instead. A chat belongs to at most one project.

Expand a project folder to see its chats. **⋯ → New chat**, or the new-chat button that appears when you hover the project row, creates a chat inside that project. Projects, their chats, and Recents show five entries initially; **Show more** adds five at a time. The sidebar uses one scroll area. Chats and projects rise with recent conversation activity.

## Artifacts

Artifacts remain in the chats that produced them. See [Chat](./chat.md#artifacts).

## Searching across a project's chats

When a chat is in a project, ask something like "what did we decide about pricing?" and the model can look through the project's other conversations for the answer. It is a keyword search: Thunderbolt does not use embeddings or semantic search anywhere, so wording that differs from the original conversation can miss. The model is instructed to retry with synonyms, but we recommend rephrasing the question with the words you originally used.

- The current chat is excluded, since its history is already in view.
- Chats outside the project are never searched.
- Results are excerpts with the source chat named, not whole transcripts.

This project search is used only while **Reference earlier chats** is off. With it on, the assistant searches all your chats instead, including this project's. See [Memory](./memory.md#reference-earlier-chats).

## Files and documents

A project has no document library. Attachments belong to the chat you add them to and are not shared with the project's other chats. Attachment files stay on the device that added them and do not sync.

## Deleting a project

Deleting a project removes its instructions and the grouping. **Its chats are kept** and become ordinary chats.

The **Recents → Delete chats** action deletes only chats outside projects. Open the heading’s **⋮** menu on desktop, or long-press the heading on mobile. Its confirmation explicitly says that chats inside projects are kept. After deleting a project, its former chats are standalone and are included in this action.

## Privacy and sync

Projects sync across devices with the rest of your data, if sync is enabled for the deployment. With end-to-end encryption turned on, a project's name, description, and instructions are encrypted on the device before sync, so the server stores only ciphertext. Projects are included in the account export, and are deleted with the account.

## Limits

Projects are personal to an account, and there is no team or shared project. A project carries default agent, model and effort for new chats, but not a tool choice: tools come from your settings.

- **No per-project knowledge base.** See [Files and documents](#files-and-documents) above.
- **Keyword search only.** See above.
- **External agents receive the project's instructions but cannot search the project's other chats.** An external agent (see [Connections](./connections.md#external-agents)) runs its own tools, and cross-chat search is not among them.
