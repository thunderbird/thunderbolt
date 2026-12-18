# Skills

A skill is a named, reusable block of instructions. Instead of pasting the same brief into chat every time, you save it once and pull it in with `/name`. Skills live in **Settings → Skills**, stored in your account and synced to your other devices that have sync on.

## Two ways a skill runs

Type `/name` in the composer and those instructions are attached to that one message. The assistant can also load a skill on its own when a request matches what the skill is for, pulling the instructions in mid-answer and carrying on with the reply.

Up front it normally sees only a short list of skill names and descriptions. Full instructions are pulled in when a skill is used, so a large library does not slow down or inflate every message.

That holds only on a model with tool support. Without it the assistant is given the built-in display contracts and nothing else, so your own skills are never offered to it. Typing a skill's token still works, except for the three Office skills: they teach a tool such a model does not get.

## Using a skill in chat

Pinned skills appear as chips above the composer, and typing `/` or `@` opens a picker that also lists any commands offered by a connected external agent. A token such as `/daily-brief` works anywhere in a message, as long as it follows a space or starts the line and is followed by a space or the end of the message. A trailing period stops it resolving. One message can carry several of them.

Click a greyed-out token to enable the skill it names, or to create a skill under that name if none exists. A token that matches nothing is sent as ordinary text.

## Pinning

Pinning controls the chips above the composer and has no other effect. An unpinned skill still works when you type its token, and the assistant can still load it. You can pin up to 10 skills, and disabling a skill unpins it.

Weather ships pinned, but as a display contract (see below) it cannot be pinned again once you unpin it.

## Creating a skill

**Settings → Skills → New Skill** (on an empty list, **Create your first skill**). All four fields are required.

| Field        | What it is                                                                                                |
| ------------ | --------------------------------------------------------------------------------------------------------- |
| Name         | The display name, free text, for example `Daily Brief`                                                    |
| Slug         | The token you type in chat, for example `daily-brief`. Auto-filled from the name                          |
| Description  | When to use this skill. This is what the assistant reads when deciding whether to load it, so be specific |
| Instructions | What the assistant should do once the skill is loaded                                                     |

Slug rules follow the [AgentSkills specification](https://agentskills.io/specification#name-field): 1 to 64 characters, lowercase letters, digits and hyphens only, no leading, trailing or doubled hyphen. Slugs must be unique within your account.

Skills can refer to each other by token, so a longer workflow can call out to `/search` or `/weather`.

## Editing, disabling and deleting

Toggling a skill off keeps it in your library but hides it from `/` tokens and stops the assistant using it. The assistant can still see it when asked to list or edit your skills. An edit applies to your next message; past chats keep the answers they already produced. Deleting a skill removes it from your library on every device that syncs.

Changing a slug does not rewrite tokens you have already typed into a draft, so update those by hand. If another skill mentions the one you are about to disable or delete, Thunderbolt names the skills that reference it before you confirm.

## Letting the assistant manage your skills

Ask the assistant to save a workflow as a skill or to change one, and it saves the change straight away, then opens the skill beside the chat so you can review it. The panel is the one Settings → Skills shows: read-only, with **Edit** and **Delete** in the ⋯ menu and the X to close it. Use **Edit** to fix the name, slug or wording, or **Delete** to remove it; these are your own edits, and the assistant is not told about them.

The assistant can also rename a skill's slug without recreating it. It tells you which skills still mention the old slug; they are not rewritten.

Ask the assistant to delete a skill and it asks first, with the same warning Settings shows, including any skills that still mention it. Nothing is deleted until you confirm. **Cancel**, or two minutes without an answer, keeps the skill.

Ask the assistant to show you a skill and it opens in the same panel. You can also click the step where it read, saved or showed a skill to open it again.

The assistant's edits are ordinary skill edits: they sync, follow the slug rules above, and a deletion removes the skill on every device. The assistant cannot touch the built-in display contracts and Office skills. This needs a model with tool support, and the built-in assistant; external agents manage skills in Settings.

## What ships by default

Every account starts with fourteen skills.

| Skill                    | On by default | Pinned | You can edit it |
| ------------------------ | ------------- | ------ | --------------- |
| Search                   | Yes           | 1st    | Yes             |
| Research                 | Yes           | 2nd    | Yes             |
| Weather                  | Yes           | 3rd    | No              |
| Daily Brief              | Yes           | No     | Yes             |
| Important Emails         | No            | No     | Yes             |
| Manage Skills            | Yes           | No     | No              |
| Link Preview             | Yes           | No     | No              |
| Map                      | Yes           | No     | No              |
| Ask                      | Yes           | No     | No              |
| Connect Integration      | Yes           | No     | No              |
| Word documents           | Yes           | No     | No              |
| Excel workbooks          | Yes           | No     | No              |
| PowerPoint presentations | Yes           | No     | No              |
| About Thunderbolt        | Yes           | No     | No              |

- **Search** returns web results as a list of link previews rather than a written answer.
- **Research** runs a multi-source investigation and reports findings with citations.
- **Daily Brief** assembles forecast, headlines, inbox and calendar, skipping any section it has no data or connection for.
- **Manage Skills** teaches the assistant how to add, change and delete your skills (see below).
- **Important Emails** ships turned off. Turn it on in Settings → Skills; it needs a connected mail account to return anything.

Search and Research also raise the number of web lookups allowed for the message that uses them.

Editable defaults behave like your own skills once you change them: your edit is kept, and we don't overwrite it in a later release.

Manage Skills is also built in, because the assistant's own rules for editing skills should not be editable by it. The other five, Weather, Link Preview, Map, Ask and Connect Integration, are display contracts: wording that tells the assistant how to render a particular kind of answer such as a weather card or a map. You can turn them off, but not rename, edit or delete them, because that wording is what makes the matching card render correctly.

The three Office skills, Word documents, Excel workbooks and PowerPoint presentations, teach the built-in agent how to make and edit those files. You can turn them off, but not edit or delete them. With one turned off the assistant can still make that kind of file, but without the instructions it makes more mistakes. They are offered only to the built-in agent on a model with tool support.

About Thunderbolt holds the [FAQ](../faq.md), as shipped with your version of the app. The assistant reads it when you ask about Thunderbolt itself, so its answers come from the documentation rather than from what the model remembers. You can turn it off, but not edit or delete it. On a deployment your organization runs under its own name, it does not appear at all.

## Skills and external agents

When you connect an external agent, Thunderbolt hands it the full text of every enabled skill at session setup rather than a catalog it fetches from. An agent that does not support that is given the instructions directly in the session instead. The three Office skills are left out, because they teach a tool only the built-in agent has. About Thunderbolt reaches an external agent as a short summary with a link to the online FAQ, rather than the FAQ itself.

## Skills from your organization

If your organization's admin adds skills, they appear in Settings → Skills under **Organization**, and in the `/` menu with an **Organization** badge. You can read them and use them, but not edit, turn off, pin or delete them. Only the built-in agent gets them; external agents don't.

If one of your own skills has the same slug or name, yours wins and the organization's is hidden for you. An admin's change reaches you the next time the app loads your organization's resources: at start, when the window regains focus, or within a few minutes. Organization skills aren't part of your account: your admin writes them on your organization's server, so they aren't end-to-end encrypted and aren't in your data export.

## Privacy and portability

The name, slug, description and instructions of your own skills are end-to-end encrypted before leaving the device. Skill events sent to usage analytics carry an anonymized identifier, never the name or the text. **Settings → Preferences → Export My Data** includes every skill of your own.

Skills belong to one account. Sharing a skill directly with another user is not supported.

## Finding a skill fast

`Cmd/Ctrl+K` matches a skill's description and instructions as well as its name, so you can find one by what it does rather than what it is called.
