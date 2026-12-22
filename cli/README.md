# ⚡ thunderbolt

A single-binary terminal coding agent. It operates directly in your working
directory with five tools — **bash**, **read**, **write**, **edit**, **webfetch**
— plus provider-native web search where supported. A served agent gets a
different set (see [Tools](#tools)). Built on the
[Pi harness](https://www.npmjs.com/package/@earendil-works/pi-agent-core) and
talking to models from Anthropic, OpenAI, Google, xAI, and other providers.
Give it a task as one prompt or drop into an interactive REPL; there's no daemon,
and nothing to install but the binary.

## Install

**Recommended — remote installer** (macOS arm64 and Linux):

```sh
# curl
curl -fsSL https://raw.githubusercontent.com/thunderbird/thunderbolt/main/install.sh | sh
# wget
wget -qO- https://raw.githubusercontent.com/thunderbird/thunderbolt/main/install.sh | sh
```

The installer selects the correct binary, resolves the newest stable release,
verifies its SHA-256 checksum, and installs it to `~/.local/bin/thunderbolt`.
Set `THUNDERBOLT_VERSION` to install a specific release, for example:

```sh
curl -fsSL https://raw.githubusercontent.com/thunderbird/thunderbolt/main/install.sh | THUNDERBOLT_VERSION=v0.1.107 sh
```

### Updating

A release binary updates itself with `thunderbolt update`. It downloads the newest stable
release for your platform, checks it against the release's `SHA256SUMS`, and atomically
replaces the binary it is running from. Nothing is installed if the checksum does not match.

When a Thunderbolt server requires a newer CLI (it answers `426 Upgrade Required`), the CLI
names the version it needs. In a terminal, when a published release meets that version, it also
asks whether to update now. If you say yes, it updates and re-runs your command, unless the
session had already run a tool or finished a turn: then it updates without restarting, so that
work is not repeated or lost, and asks you to run the command again. When no release is new
enough yet, it says so and asks you to contact the server's administrator. Builds from source
cannot replace themselves; update them by pulling and rebuilding, or switch to the installer
above.

### From source

Requires [Bun](https://bun.sh):

```sh
bun install         # installs dependencies for the shared model builder
cd cli
bun install
bun run build      # compiles dist/thunderbolt
./install.sh       # copies it to ~/.local/bin
```

On macOS, run `scripts/build-sqlite.sh` once before building or running the
tests: it builds `vendor/libsqlite3.dylib`, a SQLite that allows loading the
database extension (Apple's does not). Linux needs no extra step.

### Manual prebuilt binary

Prebuilt binaries are self-contained and require no Bun. Each release attaches
one binary per target plus a `SHA256SUMS` manifest. Pick your target
(`darwin-arm64`, `linux-x64`, or `linux-arm64` — Intel macs aren't built yet,
see below) and verify the checksum before running:

```sh
TARGET=darwin-arm64
BASE=https://github.com/thunderbird/thunderbolt/releases/latest/download

curl -fsSLO "$BASE/thunderbolt-cli-$TARGET"
curl -fsSLO "$BASE/SHA256SUMS"
grep " thunderbolt-cli-$TARGET\$" SHA256SUMS | shasum -a 256 -c -

chmod +x "thunderbolt-cli-$TARGET"
# macOS only: clear the download quarantine so Gatekeeper allows the unsigned binary
xattr -d com.apple.quarantine "thunderbolt-cli-$TARGET" 2>/dev/null || true
mv "thunderbolt-cli-$TARGET" ~/.local/bin/thunderbolt
```

> **What the checksum covers.** `SHA256SUMS` and the binary come from the same
> release over the same TLS connection, so the checksum catches a corrupted or
> truncated download but _not_ a compromised release host — whoever could swap the
> binary could swap its digest too. The binaries are unsigned and the quarantine
> strip bypasses macOS Gatekeeper. Signature verification (minisign) over the
> manifest against a pinned key is the planned follow-up hardening.

> Intel macOS (`darwin-x64`) has no binary: the CLI's `@number0/iroh` P2P addon
> ships no `x86_64-apple-darwin` build, so an Intel-mac binary can't load it.
> Windows also has no prebuilt CLI binary. Build from source above on either
> unsupported platform.

## First run

Run `thunderbolt` in a terminal. First-run setup offers two connection paths:
Interactive REPL setup stays inside the TUI; one-shot and `--no-tui` runs use the plain prompts.

- **Thunderbolt account (recommended):** opens a verification link (and prints a
  QR code) so you can approve this CLI in the web app. The resulting web session
  is bound to this CLI installation before managed inference starts.
- **Provider API key:** creates a named BYOK profile for a built-in provider or
  an OpenAI-compatible endpoint. API key input is not echoed.

Setup then continues into the requested REPL or one-shot task. Use the same
Thunderbolt account as the web app when you want managed models; no provider API
key is required for that path.

Run setup again anytime:

```sh
thunderbolt config
```

You can also manage the account session directly:

```sh
thunderbolt login
thunderbolt logout
```

When a stored web session exists, `thunderbolt logout` revokes the bound CLI
device and its web session before clearing local authentication. Removing or
revoking this CLI from the web app also invalidates its session; run
`thunderbolt login` to bind it again.

Logout asks what to do with the data on this computer. Either way the
encryption key file and the stored sign-in are removed, and a failed remote
logout removes nothing. Sync stops before the device is removed from your
account. While another Thunderbolt process on this computer is syncing, logout
refuses and names it: quit that session first. **Leave data on device** keeps your chats, settings,
providers and saved sessions for next time, and whether sync was on. **Delete data from device**
removes the whole `THUNDERBOLT_HOME` directory (chats, settings, provider API
keys, paired devices and the extracted libraries) and exits; a second
Thunderbolt process that is still running can write files there again.

Run `/sync` to open a menu of on, off and status, or type `/sync on`,
`/sync off` or `/sync status`. `/sync on` approves this CLI as an encrypted
device (it shows a code to check in the Thunderbolt app under Settings →
Devices) and then keeps your chats in step with your account. Sync starts by
itself when the interactive CLI launches, until you turn it off (one-shot runs do not sync); `/sync off` stops it and keeps
your chats and keys (it refuses while another Thunderbolt process on this computer is syncing; quit that session first). `/sync status` shows where approval stands, whether the CLI
is connected, when it last synced and how much is waiting to upload. A local
copy belongs to one account: switching accounts means `/logout` with **Delete
data from device** first. After approval the keys are kept in
`<THUNDERBOLT_HOME>/e2ee-keys.json` (mode `0600`). They are wiped when you log
out, when the device is revoked, and when the CLI moves to a new device id.
A login keeps them when the CLI proves to the server that it still holds them. If the key file is lost, the next login adds
a new device, so revoke the old one under Settings → Devices.
The agent's file tools refuse the key file, the sign-in file and the local database; its shell tool does not.

Provider configuration lives at `~/.thunderbolt/config.json`, and account
authentication has a separate file under the same directory. Set
`THUNDERBOLT_HOME` to move that state root; it must be an absolute path to a
directory only Thunderbolt uses, because deleting local data removes all of it.
Provider config, account authentication, the encryption key file, and the iroh
identity and allowlist are written with mode `0600` because they hold secrets.
The local database lives at `<THUNDERBOLT_HOME>/db/thunderbolt.db` (directory
mode `0700`). The binary extracts its native database libraries to
`<THUNDERBOLT_HOME>/lib/<version>-<hash>/`, which the process loads as code, so `THUNDERBOLT_HOME` must be writable by you alone; each update leaves one such folder behind.
Persisted ACP session logs under `<THUNDERBOLT_HOME>/acp/sessions/` are the
exception: the Pi session repo passes no mode, so they land at whatever the
process umask allows (typically `0644` files in `0755` directories) — treat them
as readable by other users on a shared host. The Thunderbolt model and its
reasoning effort follow your account while `/sync` is on. BYOK profiles, keys,
the active provider, and account authentication are local to this CLI
installation and are not synced to other devices. The chat database is a local PowerSync database; it connects to
your account's sync service only while `/sync` is on. When the CLI is removed
from your account (Settings → Devices), it deletes `db/` and `sync.json` and
exits; `config.json` stays.

Each BYOK profile has its own stable ID, label, provider, default model, and
credential scope. Saved keys apply only to the matching provider and, for
OpenAI-compatible profiles, matching base URL. Missing or rejected credentials
can be repaired without changing another profile.

For BYOK profiles, credential resolution is explicit `--api-key`, the selected
provider's dedicated environment variable, then that profile's saved key.
Provider, model, key, and URL flags affect only the current process and are never
persisted.

## Usage

Run a single task and exit:

```sh
thunderbolt "fix the failing test in utils.ts"
```

Start an interactive session (type a task, or `exit` to quit):

```sh
thunderbolt
```

### Subcommands

| Command                                                                      | Purpose                                                        |
| ---------------------------------------------------------------------------- | -------------------------------------------------------------- |
| `thunderbolt agent [options] [prompt]`                                       | Run coding agent; `agent` is optional/default.                 |
| `thunderbolt config`                                                         | Manage the Thunderbolt account and local BYOK profiles.        |
| `thunderbolt login`                                                          | Bind this CLI to a Thunderbolt account through web login.      |
| `thunderbolt logout`                                                         | Revoke the web session; keep or delete local data.             |
| `thunderbolt acp serve [options]`                                            | Expose built-in coding agent as stdio ACP server.              |
| `thunderbolt acp --transport <wss\|iroh> [--port N] -- <agent-cmd...>`       | Bridge stdio ACP agent.                                        |
| `thunderbolt mcp --transport <wss\|iroh> [--port N] -- <server-cmd...>`      | Bridge stdio MCP server.                                       |
| `thunderbolt <acp\|mcp> connect <ticket\|nodeid> [-- <local-client-cmd...>]` | Dial iroh bridge.                                              |
| `thunderbolt iroh id` / `pair` / `allow <nodeid>`                            | Inspect ACP identity, print pairing ticket, or authorize peer. |

### Interactive commands

The TUI and plain REPL share these commands:

| Command                   | Purpose                                                    |
| ------------------------- | ---------------------------------------------------------- |
| `/providers`              | Manage the account connection and local BYOK profiles.     |
| `/models`                 | Select a model for the active provider; on Thunderbolt it is saved to your account. |
| `/login`                  | Bind this CLI to a Thunderbolt account through web login.  |
| `/logout`                 | Revoke the web session; keep or delete local data.         |
| `/permissions`            | Choose any tool permission mode.                           |
| `/compact [instructions]` | Summarize earlier conversation to free up context.         |
| `/resume [--all]`         | Continue an earlier chat from this folder, or any chat.    |
| `/sync [on\|off\|status]` | Sync chats with your account, stop syncing, or show state. |

While a TUI turn is running, Enter queues another message. Press ↑ to select a
queued message, then Enter to send it immediately, Backspace/Delete to remove
it, or Esc to return to the editor; interrupting a turn keeps the queue for later.

The picker always offers `ask`, `accept-edits`, `read-only`, and `yolo`. In the
TUI, Shift+Tab cycles through those modes in that order. `--yolo` only selects
the initial mode; it does not limit later switching.

In `ask` mode, `bash`, `write`, `edit`, and `webfetch` ask before each call unless
allowed for the session. When stdin is closed, the prompt counts as a denial, so
unattended runs that use those tools need `--yolo`.

### Skills

Your enabled skills from the account appear in the `/` menu as `/name`, and
`/name` anywhere in a message loads that skill for the reply. They follow the
app live: create, edit or disable one there and the menu updates without a
restart. The skills come from this device's synced copy, so the list is empty
until you have signed in and synced. The menu is part of the TUI; the plain REPL
expands `/name` but has no menu. Only skills you created are offered, not the
built-in app skills. If a skill shares a name with a built-in command, the
built-in runs and its menu entry says the skill was skipped; the model can still
load the skill itself. One-shot runs (a positional prompt such as
`thunderbolt "/name ..."`) do not load skills, and text you steer into a running
turn is not expanded. Text you queue is sent as a new prompt after the turn, and
`/name` in it is expanded.

### Sessions

Interactive sessions (the TUI and the plain REPL) are saved to a local database
under `<THUNDERBOLT_HOME>/db/`, one chat per session, tagged with the folder you
started it in. One-shot runs and `acp serve` are not saved. `/resume` lists this
folder's chats, newest first, with their title and time; `/resume --all` lists
every chat in the database. Picking one gives the
model the full conversation again and saves new turns into that chat. The screen
does not redraw the old messages: a one-line notice confirms the resume. A chat
picked from another folder continues in the current folder and keeps its
original folder on record. `/resume` is refused while a turn is running. If the
database cannot be opened, the CLI warns when it starts, keeps chatting without saving,
and `/resume` reports the error.

### Context compaction

Long sessions are compacted automatically. Before each model request, including
each tool step of a long turn, the CLI checks the context against the model's
window; at about 80% it summarizes the earlier conversation and keeps the recent
messages verbatim. Windows under about 100K tokens compact sooner, so the reply
still has room: the model's output is limited to what the conversation leaves
free. Before summarizing, it clears tool output older than the newest 10% of the
window (at most 20,000 tokens), leaving a note that the model can run the tool
again; the saved session keeps the full output. When that frees enough room, no
summary is needed. A summary waits until at least 2,000 tokens of older
conversation can go into it, and after one the next waits for another 2,000
tokens, unless the model's reply would otherwise get fewer than 256 tokens. If a
summary request fails, the CLI says so and the turn carries on with the full
context while it still fits. `/compact` does the same on demand, and any text
after it tells the summary what to focus on (`/compact keep the API decisions`).
With under about 2,000 tokens of conversation it answers "Nothing to compact
yet": the summary would be longer than what it replaces. In the TUI, Esc cancels
a compaction in progress and leaves the conversation unchanged; messages queued
while it runs are sent once it ends. The plain REPL has no Esc handling: Ctrl+C
cancels the compaction but also ends the session.

Built-in BYOK models come with a known window, and managed models use the size
their catalog lists, or 128K tokens when it lists none. An `openai-compat`
endpoint reports none, so the CLI assumes 128K tokens unless you say otherwise.
Setting up or repairing an OpenAI-compatible profile asks for the window of its
model and saves it with the profile in `config.json`. A repair offers the saved
base URL and window as defaults, so Enter keeps them; a local endpoint
(`localhost` or `127.0.0.1`) needs no API key, while a remote one always takes a
new key. `--context-window <tokens>` overrides an OpenAI-compatible profile's
window for one process (other providers reject it, and so does a first run with
no profile yet), until a `/providers` repair saves a new one; pass it with
`--model` too, since a different model falls back to 128K. Set it for small local models: with a 32K
model left at 128K, the conversation overflows before compaction starts. The
smallest window the CLI accepts is 16,384 tokens. Below that, the system prompt
and tools nearly fill the space before compaction starts, so a summary can't
bring the context back under it. For any model, once the conversation needs a
summary, a request fails with an error naming the window it needs if the system
prompt and tools leave no room for a summary and the recent messages. Shorter
conversations still work. After a summary request fails, automatic
compaction tries again once the context grows by another 5% of the window.

A saved window is a new key in the profile. CLI releases from before context
compaction reject a `config.json` that has one ("config at … is invalid"). So
going back to an older CLI, or running one alongside this one on the same
`~/.thunderbolt`, fails until you remove `contextWindow` from the profile. This
release keeps keys it doesn't know, so later additions won't break it.

`acp serve` advertises the same `compact` command to its client and compacts
automatically too, so long sessions from the Thunderbolt app keep working. A
client that advertises `clientCapabilities.session.compaction` gets a
`compaction_update` when a compaction starts and again when it completes, is
cancelled or fails, with the summary on completion and the reason on failure.
Other clients get a completed `/compact` as message text and a failed one as an
error. A `/compact` with nothing to summarize yet is a short text reply for every
client. Every client gets a `usage_update` with the estimated context size after
each turn and each completed compaction. The implementation
is shared with the app (`shared/agent-core/compaction.ts`).

### Tools

The local agent runs with five tools — `bash`, `read`, `write`, `edit`, and
`webfetch` — plus provider-native web search where the provider supports it.
Provider-native web search runs on the provider's side and never prompts in
any mode.

A served agent (`thunderbolt acp serve`, directly or behind a bridge) runs a
different set: `read`, `write`, and `edit` confined to the workspace root, plus
`webfetch` and the same provider-native web search. There is no `bash`, because
arbitrary shell commands cannot be confined to a workspace root, so the jailed
harness omits the tool rather than pretending to contain it. The system prompt
is built from the live toolset, so the model is told bash is unavailable instead
of discovering it mid-task.

`acp serve` also advertises a skills capability in its `initialize` response. A
client that sends skill definitions on `_meta` with `session/new` or
`session/resume` gets one more tool, `skill`, which returns the full instruction
text for any skill listed in the system prompt. `skill` never prompts because it
only returns client-supplied text. `webfetch` asks the client for approval unless
the server was started with `--yolo` or the client has already allowed it for the
session.

`webfetch` refuses private, internal, and loopback addresses. It classifies both
literal IPs and the DNS answer, then pins the request to the resolved address,
so a `localhost` dev server is unreachable by design: this is an SSRF control,
not a bug. Every redirect hop is re-validated the same way, at most five are
followed, the request times out after 15s, and oversized responses are truncated
(about 1.5 MB of raw body, 100,000 characters of extracted text).

### Served agent workspace

When you run `thunderbolt acp serve` directly or through a bridge, the served
agent's workspace is the directory where the bridge/serve process was launched
(`process.cwd()`). Its read, write, and edit tools can access that directory and
everything under it, but nothing outside it. Any `cwd` sent by the connecting
app is ignored.

Launch the bridge from the project you want the agent to work on:

```sh
cd ~/dev/my-project && thunderbolt acp --transport iroh -- thunderbolt acp serve
```

To span several projects, launch it from a common parent:

```sh
cd ~/dev && thunderbolt acp --transport iroh -- thunderbolt acp serve
```

The agent can then reach everything under `~/dev`, but nothing above it. Files
elsewhere on the machine are outside its workspace and unavailable.

### Bridge security

The `wss` bridge listens on loopback only and gates every WebSocket upgrade on
three independent checks. The request path must be exactly `/` (anything else is
a 404), the `Origin` header must be an allowed app origin (403), and the `token`
query parameter must match the bridge's per-run secret (401, compared in
constant time). WebSocket upgrades bypass CORS and each connection spawns a
coding agent on the host, so without these checks any page the user happens to
be visiting could drive that agent — and the ACP permission gate is no defence
against a client that approves itself.

The allowed origins are `http://localhost:1420`, `tauri://localhost`, and
`http://tauri.localhost` — the Vite dev server plus the native Tauri webview
origins. `THUNDERBOLT_APP_ORIGIN` adds comma-separated origins to that set; it
does not replace it.

The token is 256 bits of CSPRNG entropy minted at startup and printed as part of
the advertised URL (`ws://127.0.0.1:<port>/?token=<token>`), so pasting that URL
into the app is all the client needs. It is regenerated on every start: a bridge
URL saved in the app stops working once the bridge restarts, and the new one has
to be copied again.

Both transports cap concurrently live bridged subprocesses at 16. The upgrade
gates authorize a connection, not a session, so an authorized client holding
many connections open would otherwise spawn unbounded agents. Over the cap a new
`wss` socket is closed with code `1013` ("bridge at capacity") and a new iroh
connection is refused, in both cases without spawning.

### iroh bridge trust

An iroh bridge admits a peer on either of two layers.

The manual allowlist is what `thunderbolt iroh allow <nodeid>` writes. It is the
only gate when the CLI has no account credential, and it stays the path for
cross-account and CI peers.

Same-account auto-trust activates when the CLI has a stored web session or a
`THUNDERBOLT_TOKEN`. The bridge registers its own NodeId with the backend as an
account device named after the host, primes an allowlist from
`GET /devices/allowlist` before accepting any connection, and admits the account's
app devices with no `iroh allow` step. Another CLI's bridge identity is listed but
never auto-admitted, so it needs `thunderbolt iroh allow <nodeid>`. A 45s heartbeat
refreshes that list and closes any live session whose peer has since been revoked,
so revoking a device in the app takes effect within one interval. If the refreshed
list no longer contains the bridge's own NodeId, the account has revoked this
device: auto-trust turns off and same-account sessions are torn down, while
manually allowed peers survive. Pairing that bridge again means removing it in
Settings → Devices first.

Auto-trust is best-effort. A missing credential, a cloud URL that is not a
secure transport, or a failed registration or allowlist fetch disables it for
that run rather than failing startup, leaving the manual allowlist in force.
The startup banner reports which mode is live:
`same-account auto-trust: on (backend allowlist, 45s heartbeat)` or
`same-account auto-trust: off (manual allowlist only)`.

### Agent and `acp serve` flags

| Flag                        | Description                                                                  |
| --------------------------- | ---------------------------------------------------------------------------- |
| `-m`, `--model <id>`        | Provider model id (provider-specific default).                               |
| `--provider <id>`           | Profile ID or unique provider/label shorthand for this process.              |
| `--base-url <url>`          | Custom endpoint URL (required for `openai-compat`).                          |
| `--context-window <tokens>` | `openai-compat` context window for this process (default: saved, else 128K). |
| `--api-key <key>`           | Compatibility-only provider key override; may leak via shell history.        |
| `--thinking <level>`        | `off`, `minimal`, `low`, `medium`, `high`, or `xhigh` (default: the account's effort in interactive Thunderbolt sessions, else `medium`). |
| `-y`, `--yolo`              | Start in yolo permission mode (alias: `--dangerously-skip-permissions`).     |
| `--no-tui`                  | Force plain readline REPL (`agent` only).                                    |
| `--fullscreen`              | Use the alternate screen; native scrollback is unavailable (`agent` only).   |
| `-h`, `--help`              | Show help and exit.                                                          |
| `-v`, `--version`           | Print version and exit.                                                      |

ACP/MCP bridge commands accept `--transport wss|iroh` (default `wss`) and
`--port <0-65535>` for WSS (defaults: ACP `8839`, MCP `8840`). Arguments after
`--` form the spawned stdio command. `wss` is the selector name for the loopback
WebSocket transport, and its advertised URL uses `ws://` on `127.0.0.1`.

Supported BYOK providers:

`anthropic`, `openai`, `google`, `xai`, `deepseek`, `zai`, `mistral`, `groq`,
`openrouter`, `moonshotai`, `minimax`, `cerebras`, `together`, `fireworks`.

Each BYOK provider uses Pi's generated model catalog and dedicated API-key
environment variable. Managed Thunderbolt models instead come from the public
backend catalog and never expose private upstream endpoints, provider
credentials, or pricing data.

`openai-compat` remains the custom-endpoint escape hatch:

```sh
THUNDERBOLT_OPENAI_COMPAT_KEY=sk-... thunderbolt \
  --provider openai-compat \
  --base-url http://localhost:11434/v1 \
  --model llama3.3 \
  "review this repository"
```

For security, `openai-compat` never reads `OPENAI_API_KEY` or another generic
provider key. Use `--api-key` or `THUNDERBOLT_OPENAI_COMPAT_KEY` explicitly so a
credential cannot be forwarded automatically to an arbitrary custom URL.

### Provider defaults

| Provider     | Default model                              |
| ------------ | ------------------------------------------ |
| `anthropic`  | `claude-opus-4-8`                          |
| `openai`     | `gpt-5.6-sol`                              |
| `google`     | `gemini-3.1-pro-preview`                   |
| `xai`        | `grok-build-0.1`                           |
| `deepseek`   | `deepseek-v4-pro`                          |
| `zai`        | `glm-5.2`                                  |
| `mistral`    | `devstral-medium-latest`                   |
| `groq`       | `openai/gpt-oss-120b`                      |
| `openrouter` | `anthropic/claude-opus-4.8`                |
| `moonshotai` | `kimi-k2.7-code`                           |
| `minimax`    | `MiniMax-M3`                               |
| `cerebras`   | `gpt-oss-120b`                             |
| `together`   | `moonshotai/Kimi-K2.7-Code`                |
| `fireworks`  | `accounts/fireworks/models/kimi-k2p7-code` |

### Environment

| Variable                                     | Description                                                                                                                                                                                                                                                                                                |
| -------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ANTHROPIC_OAUTH_TOKEN`, `ANTHROPIC_API_KEY` | Anthropic credentials, checked in that order.                                                                                                                                                                                                                                                              |
| `OPENAI_API_KEY`                             | OpenAI API key.                                                                                                                                                                                                                                                                                            |
| `GEMINI_API_KEY`                             | Google Gemini API key.                                                                                                                                                                                                                                                                                     |
| `XAI_API_KEY`                                | xAI API key.                                                                                                                                                                                                                                                                                               |
| `DEEPSEEK_API_KEY`                           | DeepSeek API key.                                                                                                                                                                                                                                                                                          |
| `ZAI_API_KEY`                                | Z.AI API key.                                                                                                                                                                                                                                                                                              |
| `MISTRAL_API_KEY`                            | Mistral API key.                                                                                                                                                                                                                                                                                           |
| `GROQ_API_KEY`                               | Groq API key.                                                                                                                                                                                                                                                                                              |
| `OPENROUTER_API_KEY`                         | OpenRouter API key.                                                                                                                                                                                                                                                                                        |
| `MOONSHOT_API_KEY`                           | Moonshot AI API key.                                                                                                                                                                                                                                                                                       |
| `MINIMAX_API_KEY`                            | MiniMax API key.                                                                                                                                                                                                                                                                                           |
| `CEREBRAS_API_KEY`                           | Cerebras API key.                                                                                                                                                                                                                                                                                          |
| `TOGETHER_API_KEY`                           | Together API key.                                                                                                                                                                                                                                                                                          |
| `FIREWORKS_API_KEY`                          | Fireworks API key.                                                                                                                                                                                                                                                                                         |
| `THUNDERBOLT_OPENAI_COMPAT_KEY`              | Dedicated fallback key for arbitrary `openai-compat` URLs.                                                                                                                                                                                                                                                 |
| `THUNDERBOLT_HOME`                           | CLI state root containing provider config, account auth, iroh identity/allowlist, and ACP sessions (default: `~/.thunderbolt`).                                                                                                                                                                            |
| `THUNDERBOLT_CLOUD_URL`                      | Thunderbolt backend the CLI talks to (local-build default: `http://localhost:8000/v1`). Point it at your cloud or self-hosted `…/v1` base before `thunderbolt login`; the URL is persisted alongside the credential, so later commands need no env.                                                        |
| `THUNDERBOLT_APP_URL`                        | Thunderbolt app base used in bridge pairing instructions (local-build default: `http://localhost:1420`).                                                                                                                                                                                                   |
| `THUNDERBOLT_TOKEN`                          | Personal access token for headless direct managed inference and bridges only. It cannot use confidential models, bind a CLI device, or be cleared by `thunderbolt logout`; remove it from the environment or revoke it in the web account. Resolves the backend from `THUNDERBOLT_CLOUD_URL` on every run. |
| `THUNDERBOLT_IROH_RELAY_URL`                 | Self-hosted iroh-relay WSS URL; unset uses n0 public relays.                                                                                                                                                                                                                                               |
| `THUNDERBOLT_APP_ORIGIN`                     | Extra comma-separated allowed browser origins for WSS bridges.                                                                                                                                                                                                                                             |
| `THUNDERBOLT_NO_TUI`                         | Force plain readline REPL when set.                                                                                                                                                                                                                                                                        |
| `NO_COLOR`                                   | Disable terminal color when set; color is also off when stdout is not a TTY.                                                                                                                                                                                                                               |
| `COLORTERM`                                  | `truecolor` or `24bit` selects 24-bit color; any other value falls back to 256-color output.                                                                                                                                                                                                               |

Official release binaries bake their production cloud and app defaults at build
time: `.github/workflows/cli-release.yml` `--define`s `THUNDERBOLT_BUILD_CLOUD_URL`
and `THUNDERBOLT_BUILD_APP_URL` into the binary, so those two are build inputs
rather than runtime settings — setting either in the environment of a release
binary has no effect, because the substitution already happened at compile time.
Runtime `THUNDERBOLT_CLOUD_URL` and `THUNDERBOLT_APP_URL` overrides still win
over the baked defaults.

`THUNDERBOLT_TOKEN` takes precedence over a stored web session for the current
process. PATs support direct managed models only. Confidential models require
`thunderbolt login`, because the CLI keeps its prompt-cache secret alongside the
web-session credential and a PAT carries none; the CLI returns
`WEB_LOGIN_REQUIRED` instead of falling back to direct inference or a BYOK
provider. A self-hosted backend can allow PATs on the confidential routes for
other service callers via `CONFIDENTIAL_API_KEYS_ENABLED`, but that flag does not
change the CLI's own behaviour.

## Demo

```sh
export ANTHROPIC_API_KEY=sk-ant-...

thunderbolt "summarize what this repo does in three bullets"
thunderbolt --thinking high "find and fix the off-by-one bug in src/range.ts"
thunderbolt --yolo "run the test suite and fix whatever breaks"

# Or select another built-in provider; omitted --model uses provider default.
OPENAI_API_KEY=sk-... thunderbolt --provider openai "fix the failing tests"
thunderbolt --provider google --api-key AIza... "review this repository"
```
