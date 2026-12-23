# Experimental local computer use with NVIDIA NOCA

Thunderbolt's built-in agent can use the standalone [NOCA computer controller](https://docs.nvidia.com/noca/docs/how-it-works/controllers/computer) on the same desktop. NOCA's runtime/planner, Docker sandbox, browser controller and terminal controller are not required, bundled or invoked by this prototype. Thunderbolt chooses the actions using its selected model. The feature is off by default, desktop-only, and available during a live, non-minimal built-in agent chat. Text-only models can use accessibility tools; visual tools require a model already known to accept images.

## Quick setup on an Apple Silicon Mac

From the worktree, run `bash scripts/setup-local-noca.sh install`. The opt-in
helper fetches the v0.0.1 controller archive from NVIDIA Releases, checks its
pinned SHA-256, checks the executable code signature, and creates a separate
local CA, server certificate and scoped bearer token. It does not start any
controller or grant OS permissions. It does not use or install Docker. The
archive integrity check is pinned to a reviewed public digest; unlike NVIDIA's
CLI provisioning flow, the helper does not separately verify the signed manifest.

Add the executable printed by `bash scripts/setup-local-noca.sh path` to System
Settings → Privacy & Security → Accessibility and Screen & System Audio
Recording if macOS requires them. Then run `bash scripts/setup-local-noca.sh start`. This starts only the computer
controller as a user-scoped launchd job in the current Aqua session, directly
launching the controller binary so macOS does not attribute screen/input
permissions to Ghostty or Terminal. It binds only 127.0.0.1:8000, does not add
an automatic login item, and does not start the browser or terminal controllers.
Use `bash scripts/setup-local-noca.sh status` to inspect the job and
`bash scripts/setup-local-noca.sh stop` to unload it. If you were previously
using the foreground `run` command, stop it with Ctrl-C before using `start`.
Restart the service after changing OS permissions. Do not grant your entire
terminal application screen recording/accessibility solely for this controller. In another terminal use `bash scripts/setup-local-noca.sh copy-token`
and paste into the token field; then `bash scripts/setup-local-noca.sh copy-ca`
and paste into the CA field. Use `https://localhost:8000` as the controller URL.
The clipboard commands are explicit and never print the token. The setup lives
outside the checkout in `~/.local/share/thunderbolt-noca/v0.0.1`.

## Pairing a development controller manually

1. Follow NVIDIA's [installation](https://docs.nvidia.com/noca/docs/quickstart/installation) and [controller deployment/authentication](https://docs.nvidia.com/noca/docs/how-it-works/controllers/deployment) instructions for the current signed controller package. Run only the computer service, in your own logged-in desktop session. Grant screen recording/accessibility permission to the controller executable yourself if needed. Set `COMPUTER_INTERACTION_HOST=127.0.0.1` and the port (default 8000). Do not expose it on the network.
2. Configure the server TLS certificate and key, trusted CA certificate, and scoped bearer-token file as documented by NOCA. A certificate must cover the loopback host you use. The client needs the CA certificate, never the server private key. Prefer a dedicated token restricted to `computer.observe.semantic`, `computer.act.semantic`, `computer.observe.visual`, and `computer.act.visual`.
3. Launch the Thunderbolt desktop dev app, open **Settings → Preferences → Local computer use (experimental)**, enter your controller HTTPS origin, token, and CA PEM, then select **Connect computer use**. A readiness check must succeed. Credentials are kept in the native process for this session, not in the account database, synced settings, or model request. Disconnect, sign out, or quit to revoke new operations.
4. Open a harmless test document in a separate application window and ask the built-in agent to inspect it or type a specific string. The agent first discovers windows, then takes a retained accessibility snapshot or a screenshot of a selected window. Approve the requested observation and each individual action in chat. The controller may refuse a visual operation if focus or occlusion changed while you were approving; prefer accessibility actions, or arrange windows side by side. Take a new observation after each action; never repeat an uncertain mutation. Stop ends pending approval; disconnect blocks new requests, but neither undoes a dispatched operation.

## Trust and privacy

Only the main privileged Tauri webview has the new commands. The native transport accepts HTTPS loopback origins only, trusts the supplied CA, rejects redirects and proxies, and exposes a fixed set of computer operations; the controller exposes no arbitrary HTTP, filesystem, or shell tool. The separately opted-in local file tools below do not use NOCA. A connection is local and unsynced, but **screen images and accessibility data are model inputs and may be stored in and synced with chat history** depending on your settings. Use a local model if you want inference to stay local, and do not grant observation of a window with secrets. Native action reports are not success claims: inspect the resulting application state. NOCA performs its own root generation, expiry, focus and capability preflight. Thunderbolt additionally rejects stale/wrong-lane state and requires a current observed, non-protected semantic node for semantic actions. There is no automatic retry of actions. No always-allow mode is offered.

## Verification

- `bun test --cwd=src computer-use components/chat/permission-dialog.test.tsx --timeout 5000`
- `bunx tsc --noEmit`
- `cd src-tauri && cargo test --locked --lib noca::tests`
- Live acceptance: connect to a real local controller, inspect a harmless test window; deny a click and check no change; approve a click or text edit and independently verify it in the target; stop during approval and disconnect before another call. Check a text-only model gets no screenshots, web/mobile don't get the settings or tools, and the separate desktop window cannot invoke the bridge. Use the repository's `thunder-validate` workflow for runtime QA.

### Latency and expiring observations

Computer tool rows distinguish time waiting for approval from time spent in the controller bridge. For a semantic press or text action delayed by at least 20 seconds, its one-shot approval also covers a local-only refresh of the same window. The native bridge permits rebinding only a uniquely named target in an identical, complete accessibility outline with the same controller/resource identity and generation. A changed or ambiguous target requires a fresh inspection and approval. Visual actions are never rebound automatically, and no failed or uncertain mutation is replayed.

On macOS, **Connect to installed NOCA** reads the pinned setup helper’s existing permission-restricted service token and CA certificate directly in the native process. It connects only to the helper’s HTTPS loopback address and does not start NOCA or reconnect automatically. The manual connection option remains available. Disconnect or sign out clears session authority; the setup helper owns the credential files, which remain available after an app restart.

The preferred first tool for a named app is computer_find_and_inspect. One approval covers local window discovery and a semantic snapshot only if there is exactly one exact app-name match; no unrelated window content is returned. Ambiguous matches require a separate inspection approval. computer_press includes a read-only post-action snapshot of the same window in its one-shot approval. The model verifies the result against that fresh observation, or requests a new observation if unavailable. It never automatically chains mutations.

For generic app-level requests only, the find-and-inspect tool can opt into selecting a uniquely focused or active root, or a representative among non-transient roots in the same process with identical known bounds. This is not a proof that roots are tabs or a single physical window. Content-specific requests retain strict ambiguity handling, and the subsequent action still requires its own approval naming the chosen window.

## Local files (experimental, macOS)

This is independent of NOCA and is disabled by default. In a built-in agent chat with a tool-capable model and minimal mode off, open the composer's **+ → Share local folder** action. The native macOS folder picker lets you select a specific folder inside your home directory or create a dedicated project folder. The shared folder appears as a removable chip in that chat. Choosing another folder replaces the previous grant; cancelling the picker leaves the previous one unchanged. No files are uploaded by the folder selection itself.

The five tools list a folder, read a UTF-8 file, create a directory, create a UTF-8 file, and overwrite an existing UTF-8 file in place. Each operation asks for approval once and names the exact target. An overwrite requires the SHA-256 revision returned by a previous read and refuses stale content; the original file identity and permissions are preserved. No files can be deleted. Paths must be relative to the selected directory, and dotfiles, symlinks, hard-linked files and mounted descendant filesystems cannot be accessed through the tools. Individual text files are limited to 128 KiB and directory listings are bounded. Create missing parent directories before creating files. There is no shell or process execution API. File contents and names may be sent to the selected AI model and stored in chat history, so prefer a local model and a project directory without private files.

The grant is an in-memory native directory descriptor bound to one chat ID and generation, not a synced setting or a general filesystem permission. Remove the chip, sign out, or restart Thunderbolt to end the frontend grant. Other chats cannot use this grant. Once revoked, the native generation rejects stale requests; an operation already dispatched may finish. The local-files IPC commands are restricted to the main privileged webview, not mini-app frames. Folder selection does not require NOCA credentials or computer-control permissions.
