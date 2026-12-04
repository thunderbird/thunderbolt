# Thunderbolt Quick Ask (browser extension prototype)

An experiment, not a shipped product. An MV3 extension for Chrome (and Chromium browsers such as Brave), Firefox and Safari that opens a small Thunderbolt chat from the toolbar button or `Alt+Shift+T`: in Chrome's side panel, Firefox's sidebar, or, since Safari has neither, the toolbar button's popover, which closes when the page is clicked.

One codebase builds all three. `src/manifest.ts` writes each browser's manifest, and `__BROWSER__` (set at build time) picks `chrome.sidePanel` or `browser.sidebarAction` in `src/background.ts`. Safari's build has no background script.

What it does:

- Signs in with the emailed 8-digit code (the same `/v1/waitlist/join` then `/sign-in/email-otp` flow as the app) and keeps the Better Auth bearer token in `chrome.storage.local`.
- Streams replies from DeepSeek V4.1 Flash (`deepseek-v4-1-flash`), the app's first managed model. Like the app's system Tinfoil client, it verifies the Tinfoil enclave with the `tinfoil` SDK and sends encrypted request bodies through the backend's `/v1/tinfoil` relay, which adds the Tinfoil key. Page text sent with a question is encrypted the same way.
- Can include the page beside the panel. Clicking the toolbar button grants `activeTab` on that tab, and the composer then shows a chip with the page title. While the chip is on, each question carries the page's visible text (up to 30,000 characters) or, if text is selected, just the selection. Clicking the chip leaves the page out. The grant ends when the tab navigates, so the chip disappears until the button is clicked again. `activeTab` and `scripting` add no install warning.
- Stores nothing else. There is no local database, no PowerSync and no E2EE, so the extension is not a sync device and needs no device approval. Closing the panel or clicking "New chat" drops the conversation.
- Shares its sign-in between normal and private windows when allowed in incognito (Chrome's default "spanning" mode keeps one `chrome.storage.local`). Kept on purpose for the prototype; a separate private-window sign-in is the likely choice before shipping.
- Follows the app's palette and type (tokens copied into `src/styles.css`), in light or dark to match the browser.

Not done: chat history, i18n, a model picker, an article extractor (the page text is `innerText`, so menus and footers come along).

## Before you start

The extension talks to a local Thunderbolt backend, so get that running first:

1. Set `TINFOIL_API_KEY` in `backend/.env`. Replies go through the backend's `/v1/tinfoil` relay, which adds this key; without it, sign-in works but every reply fails.
2. Start the backend on `localhost:8000` with `make run` from the repo root (or `/thunder-up all`). That also starts the app on `:1420`, which the extension doesn't use.
3. Sign-in codes come from the backend's console, not your inbox. With `RESEND_API_KEY` unset (the usual dev setup) no email is sent; after you enter your email in the panel, the backend prints `[DEV] OTP code: 12345678`. Use that code.

Each browser's origin also has to be listed in `backend/.env` before sign-in and replies work; the per-browser steps below say which origin to add.

## Build

```sh
cd extension
bun install
bun run build            # all three, into dist-chrome/, dist-firefox/ and dist-safari/
bun run dev              # Chrome, rebuilding on save (dev:firefox for Firefox)
```

The backend URL defaults to `http://localhost:8000/v1`. Override it with `VITE_THUNDERBOLT_CLOUD_URL`. The manifests' `host_permissions` cover any `localhost` port; a non-local backend needs its host added in `src/manifest.ts`.

## Run it in Chrome

1. Allow the extension's origin on your local backend. The manifest pins the extension ID with a public `key`, so the origin is the same on every machine: `chrome-extension://jffndijkkgfcfdmpcbfhalbedokkgoec`. Append it to both lists in `backend/.env` and restart the backend:

   ```
   CORS_ORIGINS=...,chrome-extension://jffndijkkgfcfdmpcbfhalbedokkgoec
   TRUSTED_ORIGINS=...,chrome-extension://jffndijkkgfcfdmpcbfhalbedokkgoec
   ```

   Without it, inference returns `403 ORIGIN_NOT_ALLOWED`: Chrome sends the extension `Origin` even with host permissions.

2. Open `chrome://extensions`, turn on Developer mode, choose "Load unpacked" and pick `extension/dist-chrome`. Click the toolbar button on a page to open the panel.

## Run it in Firefox

Firefox gives every install a random `moz-extension://<uuid>` origin, and the backend only accepts origins it lists exactly. For local work, pin the UUID first:

1. In `about:config`, edit `extensions.webextensions.uuids` (a JSON object) and add `"quick-ask@thunderbolt.io": "aa55de50-1e53-4678-b7b7-146552ccfd9f"` alongside the existing entries. Do this before loading the add-on; Firefox reads it at install time.
2. Open `about:debugging#/runtime/this-firefox`, choose "Load Temporary Add-on…" and pick `extension/dist-firefox/manifest.json`. Temporary add-ons are removed when Firefox quits. After a rebuild, use the add-on's **Reload** button there: removing it also deletes its `extensions.webextensions.uuids` entry, so the next load gets a random UUID. The add-on's "Internal UUID" on that page shows which one it has.
3. If Firefox has not granted the `localhost` host permission, grant it in `about:addons` → Thunderbolt Quick Ask → Permissions.
4. Click the toolbar button on a page to open the sidebar. The manifest asks Firefox to put it on the toolbar, but Firefox only does that the first time it sees the add-on ID; otherwise pin it from the Extensions (puzzle piece) menu → gear → Pin to Toolbar. Firefox's own sidebar button only shows or hides the panel and does not let it read the page.

Then add the add-on's origin, `moz-extension://<Internal UUID>`, to `CORS_ORIGINS` and `TRUSTED_ORIGINS` and restart the backend, as for Chrome. Firefox sends the extension's `Origin`: without the entry, replies fail with `Forbidden` and a repeat sign-in fails with "Invalid origin". A shipped Firefox build cannot be listed this way, so it would need the backend to accept `moz-extension://` origins by pattern.

## Run it in Safari (macOS)

Safari extensions ship inside a Mac app. `bun run safari:project` generates that app's Xcode project in `safari/` (gitignored) with Apple's `safari-web-extension-converter`, pointing at `dist-safari` rather than copying it. `bun run safari:app` rebuilds `dist-safari` and compiles the app with local-only signing. Run the first once and the second after every change.

1. In Safari, open Settings → Advanced and turn on "Show features for web developers", then Settings → Developer → "Allow unsigned extensions". Safari asks for your password, and turns this off again when it quits.
2. Open `safari/build/Build/Products/Debug/Thunderbolt Quick Ask.app` once so Safari registers the extension, then turn it on in Safari Settings → Extensions.
3. Click the toolbar button on a page. Safari asks before an extension reads a site; allow it to include the page.

Safari's origin is `safari-web-extension://<UUID>`, and for an unsigned extension Safari assigns a new UUID and clears the extension's storage on every launch: each restart means turning "Allow unsigned extensions" back on, signing in again, and listing the new origin. When the backend rejects it, the panel's error names the origin to add to `CORS_ORIGINS` and `TRUSTED_ORIGINS`. Accepting `moz-extension://` and `safari-web-extension://` origins by pattern on the backend would end this for both browsers; it is deliberately not done while this is a prototype.

## Checks

```sh
cd extension
bun run test
bun run typecheck
```

These are not wired into CI.
