# Apps and Sync

Each install keeps its own copy of your data and works on its own. Sync is optional, and you control it per device.

> **Preview.** Cross-device sync is in preview, and the end-to-end encryption that protects synced data has not yet had a cryptography audit.

## Where Thunderbolt runs

| Platform              | How you get it                                                                         | Notes                                                                                                   |
| --------------------- | -------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| Web                   | Open the app URL in Chrome, Edge, Firefox, or Safari                                   | Current browser versions (Safari 18 or later), served over HTTPS                                        |
| macOS, Windows, Linux | Installers on the [releases page](https://github.com/thunderbird/thunderbolt/releases) | macOS 13 or later with Safari 18 installed. Checks for updates and prompts to restart when one is ready |
| iOS, Android          | Apple TestFlight and Google Play internal testing                                      | iOS 18 or later, Android 8 or later. Not yet listed publicly in the app stores                          |
| Terminal              | `thunderbolt` command line client                                                      | Apple Silicon Macs and Linux. Installable from the desktop app, or from source                          |

PDF previews need a recent system WebKit, which sets the Safari, macOS and iOS minimums above. The web, desktop and mobile apps share one codebase, so features carry across except where a platform blocks them: the in-app browser works only in the macOS and Windows apps, and the cloud-proxy switch is desktop-only. The terminal client is a separate coding agent rather than this app.

The web app requires HTTPS. It keeps a database inside the browser and uses browser cryptography, both of which browsers only allow on a secure origin. Automatic desktop updates reach only the official builds, which ship with an update feed and a signing key. A desktop app you build yourself has neither, so you distribute new installers to your users the same way you distributed the first one.

### Pointing the apps at your own backend

The server address is fixed when a client is built, and there is no field inside the app for it.

- **Self-hosted web**: build the web client with `VITE_THUNDERBOLT_CLOUD_URL` set to your backend, then serve it. See the [configuration reference](../self-hosting/configuration.md).
- **Desktop and mobile**: the published builds point at the public service. To hand your team desktop or mobile apps that talk to your own backend, build and distribute them yourself.

## Data lives on the device first

Every install holds a full local database. Reads and writes go there first, so the interface does not wait on the network. If sync is off, that local copy is the only copy, and chat content leaves the device only when it is sent to a model or to a tool you have connected.

## Turning sync on and off

Sync is a per-device switch under **Settings → Preferences → Data**, labeled **Sync This Device With Cloud**. The sidebar account menu shows sync status and a retry action. A device that has never been signed in has sync off, and anonymous sessions cannot sync at all. Signing in with an email code, magic link or passkey starts encrypted sync setup on that device. Sync turns on when setup finishes. An already trusted device starts syncing immediately. No separate toggle is needed.

You can turn sync off in **Settings → Preferences → Data** at any time. That leaves the local database intact and stops the device exchanging changes. Signing out returns to the local app in standalone mode. A web app that requires an account returns to email sign-in. Single sign-on deployments show a signed-out page.

Synced data is always end-to-end encrypted. Save the current 24 word recovery phrase shown during setup. A later device unlocks through fingerprint approval from a trusted device, the current recovery phrase, or an available passkey enrolled for sync.

Encryption covers the columns that hold your content, including the names, addresses and descriptions of the external agents you add. Structural fields and device names are stored readable.

## What syncs and what does not

These sync across your devices:

- Chats and messages
- Tasks and skills
- Projects and their instructions
- Model entries and per-model tuning
- External agent entries
- Settings and preferences
- The list of devices on the account

These stay on the one device:

- Model API keys
- Tokens for connected accounts such as Google and Microsoft
- MCP server addresses and their credentials
- External agent credentials
- Attached file contents
- The local search index and sign-in token

Credentials never sync. A model or an external agent you add on one device appears on the others, but each device needs its own key or token entered locally. MCP servers do not appear at all on the other devices, because an address without its credential is one they could not connect to anyway.

File attachments do not follow a chat. The message carries the file's name but not its bytes, so on another device the message shows the filename and the model does not receive the file.

> A data export includes the attached files your chats refer to, so it is the way to move them to another device. The export carries your chats, attachments, API keys and tool server credentials in the clear, so treat the file as a secret.

## Adding a device

Install or open Thunderbolt on the new device and sign in with the same account. It registers as pending and shows an "Approve this device" screen until you either:

- Approve it from an already trusted device under **Settings → Devices**. Tap **Approve**, then tap the code that matches the 2-digit code on the new device's screen. If none match, choose **None of these match** and do not approve. **Use fingerprint instead** lets you type the full fingerprint, which is also the way when one of the two devices runs an older version.
- Enter the current 24 word recovery phrase. Use the new phrase if it was replaced during migration or a phrase change. If the account still uses the original encryption, the original phrase works too (the way back when no device that had sync turned on is left): Thunderbolt asks for a code sent to the account email, upgrades the account from this device and shows a new phrase to save. Other devices then need to be approved again.
- Choose **Unlock with passkey** if the account has an available passkey enrolled for sync.

The pending device checks for approval on its own, so nothing needs re-entering once you approve.

Device names are generated, for example "Thunderbolt on macOS" or "Chrome on Windows", and they cannot be renamed. Every tab of the same browser profile counts as one device; a different browser, or a different profile in the same browser, is separate. An account can have **10 active devices**. Devices still waiting for approval do not count toward the limit, and revoked ones do not either, so more devices can queue for approval than there are free slots; another device cannot approve one past the limit. Recovering with your recovery phrase or a passkey is never blocked by the limit, because devices you lost still hold their slots. Bridges count only when another bridge is added, so they never stop you from approving a device. Headless bridges appear in the device list labeled **Bridge**. Command line installs appear labeled **CLI**, but only where the operator has set `CLI_DEVICE_REGISTRATION_ENABLED=true`; it is off by default, and until it is on `thunderbolt login` fails outright. A command line client authenticated with an API token never registers a device and has no entry in the list.

## Approving, denying, and revoking

**Settings → Devices** lists pending and trusted devices, with the time each was last seen.

| Action      | Where it applies          | What happens                                                                         |
| ----------- | ------------------------- | ------------------------------------------------------------------------------------ |
| **Approve** | A device pending approval | The device gains access to the account's encrypted data and starts syncing           |
| **Deny**    | A device pending approval | The request is dismissed. That device can ask again                                  |
| **Revoke**  | Any other trusted device  | Sessions on it are ended, it stops syncing, and it can no longer decrypt synced data |
| **Remove**  | A revoked bridge only     | Deletes the record so the same bridge can be paired again                            |

The device signs out and clears everything stored on it the next time it connects. A device that never comes back online keeps what is already on it.

Revoked entries stay visible in the list for 24 hours so the change is easy to confirm, then disappear.

> Revoking is not reversible. To bring a device back, sign in again and approve it as new.

Deleting the account is separate and wider, but it does not reach every device on its own. A device with sync on that reconnects soon after clears its local data and shows an account-deleted screen. A device with sync off, or one that comes back after too long a gap, is signed out instead and keeps its local copy, so wipe those by hand.

Full detail on approval, recovery keys, and revocation is in [Devices and Accounts](../admin/devices.md).

## Working offline

With no network you can read and search existing chats, write messages, edit tasks, and change settings. Web search and other connected tools need the network, as do signing in, sync itself, and approving a device. So do model responses, unless the model runs on the same machine or network.

Changes made offline are saved locally and queued. On reconnect the device uploads them and pulls down what it missed. A record changed on two devices is merged column by column, and for any column both changed, the value from whichever device uploads last is kept. That is not necessarily the one edited most recently: a device that was offline for a day overwrites the newer edit when it reconnects.

The web app has to be fetched from the server before it can run, so a browser with no connection cannot open it cold. The desktop and mobile apps start offline.

Under **Settings → Devices**, a last seen time that has stopped moving means that device has not reconnected yet, and its queued changes are still on it.
