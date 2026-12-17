# Memory

Memory lets the assistant carry what you tell it from one chat to the next. Two switches under **Settings → Memory** control it, and you can turn each on or off on its own:

| Switch                      | What it allows                                                                            |
| --------------------------- | ----------------------------------------------------------------------------------------- |
| **Saved memories**          | The assistant keeps lasting facts and preferences you state, and uses them in any chat    |
| **Reference earlier chats** | The assistant can search and read your other chats when an answer is likely to be in them |

The onboarding wizard shows both switched on and saves your choice when you continue. If an account never went through that step, for example because it was created before memory existed, **Saved memories** is on and **Reference earlier chats** is off until you turn it on. If you turned **Saved memories** off yourself, it stays off. Accounts that get it switched on this way see a one-time notice saying so, with a button that opens **Settings → Memory**. With [sync](./apps-and-sync.md) on, both settings follow your account to every device, and a new device does not use saved memories until it finishes its first sync, so your choice reaches it first. With sync off, each device keeps its own: a new device starts with **Saved memories** on, so turn it off there too if you want it off. A new device also uses its own setting until it is approved to sync. On app version 0.1.177, **Saved memories** stays off until you turn it on or update the app.

Memory works with the built-in Thunderbolt agent. An external agent runs its own tools and cannot read your saved memory or your other chats. If you move a chat to one, it does receive that chat's earlier messages, including anything the assistant repeated from memory or from another chat.

Whatever memory and earlier chats the assistant uses go to the model you picked for the chat, along with the rest of the message. A [Private](./chat.md) model receives them encrypted for its enclave, like everything else you send it. An ordinary model receives them like any other request.

## Saved memories

Saved memory is one short text document shared by all your chats. A fact saved in one chat is available in every other chat, including chats inside projects. There is no per-chat or per-project memory. An [external provider](#memory-providers) can take the place of this built-in document.

The assistant saves a fact when you state something lasting about yourself, such as "I prefer metric units" or "call me Sam". You can also ask directly: "remember that I'm vegetarian". It is told not to save passing tasks, guesses, or secrets such as passwords and card numbers. To change or remove something, say so in any chat ("forget where I work") or edit the document yourself.

The assistant is told to say it saved or forgot something only after the change went through.

### Editing the document

**Settings → Memory** shows the start of the document under **Built-in**. Click it, or **View full memory**, to read all of it, then use **Edit** to change it and **Save** to keep the change. Copy exports the whole document as Markdown. Clearing the text and saving empties memory.

The document holds up to 6 KiB of text. The editor counts bytes, so accented letters, non-Latin scripts and emoji fill it faster than plain English. Line breaks, quotes and angle brackets also take extra room when the document is sent to the model, so a save can be refused before the counter reaches 6 KiB. Every message in a chat sends the whole document to the model, which is why it stays this small. An older document that has grown past that limit is cut short for the model, which is told it is seeing only part of it; Settings still shows all of it.

### When the document is full

If a new fact does not fit, the assistant first tries to make room. It removes repeated facts and needless words, adds the new fact, and saves the rewritten document. You don't get to review this rewrite before it is saved; the assistant tells you afterwards that it compacted memory. If that cannot free enough room, it saves nothing and tells you memory is full.

The assistant can lose details when it summarizes a full document. To review a shorter version before saving, open **Settings → Memory** and choose **Compact**. Compact asks your selected model to shorten the document. If that model is not available, it uses the default model, or else the first available one. It aims for about three quarters of the limit, so you have room to add new memories. For a document that is already that short, Compact asks the model to remove only repeated facts and needless words and to keep every fact. For a longer one, it also allows the model to drop small details you are unlikely to miss, such as one-off past events. Compact asks the model to keep health and safety facts, names and relationships, birthdays, standing preferences, upcoming dates and deadlines, and anything you asked it to remember, and not to translate the document or add facts. A model can still get this wrong. Compact shows the shorter version next to the current one. Check that the facts you want to keep are still there and that nothing was added or changed. Nothing changes until you choose **Apply**. Compact works on documents up to 24 KiB, such as an oversized one from an import. If the result still does not fit, memory stays as it was and you can shorten it with **Edit**.

### Models without tools

Some models cannot use tools. They still receive your saved memory with each message, but they cannot save, change or forget anything, and they cannot search earlier chats.

## Reference earlier chats

With **Reference earlier chats** on, the assistant can search all your other chats and read the relevant parts. It does this when you ask about a past conversation, such as "what did we decide about the venue?", and when a personal detail it needs is likely to be in an earlier chat. It links to the chat it found the answer in.

The search runs on your device against the same index as [Search](./search.md). It matches words, not meaning, so a question phrased differently from the original chat can miss. Deleted chats are never searched. The assistant reads the text of messages only, without attachments or tool results.

When this switch is off, a chat inside a project can still search the project's other chats, as described in [Projects](./projects.md#searching-across-a-projects-chats).

## Memory providers

Instead of the built-in document, you can keep memory in an external memory service. Pick one provider under **Settings → Memory**. The assistant then uses only that provider's memory tools, and the built-in document is neither sent nor changed. Switching back to **Built-in** finds your document as you left it.

| Provider        | What you need to connect                                                                                               |
| --------------- | ---------------------------------------------------------------------------------------------------------------------- |
| Supermemory     | A Supermemory account. You sign in in the browser                                                                      |
| Mem0            | A Mem0 Platform account. You sign in in the browser                                                                    |
| Hindsight Cloud | A Hindsight Cloud account and the memory bank ID from its Connect page                                                 |
| Zep             | A Zep organization whose administrator has turned on MCP access and given you a seat                                   |
| solstone        | A solstone journal with `solstone.me` enabled, your journal address, and a pairing code from your journal's agents app |

Add a provider with **+**. The choice of provider follows your account, but the connection to it stays on the device where you made it. Each device needs its own connection. Until you add it there, that device shows "The selected provider is not connected on this device" and its chats have no saved memory. They do not fall back to the built-in document. Reference earlier chats is separate and keeps working there.

In the web app, memory providers only work while you are signed in to a Thunderbolt account. When you are signed out, the providers and **+** are turned off, and the page tells you to sign in or use the desktop or mobile app, where providers work either way. Built-in memory keeps working. If another device picked a provider, chats in the browser have no saved memory until you sign in and connect that provider in the browser, or switch to **Built-in**.

The provider receives everything the assistant saves there and the searches it runs. That data stays with the provider under its own terms. Disconnecting the provider, or deleting your Thunderbolt account, does not delete it; remove it in the provider's own account.

A memory service can take a moment to process a new save. A question asked right after a save can come back without the new fact, even though the save worked.
