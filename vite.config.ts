/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/// <reference types="vitest/config" />
import { lingui, linguiTransformerBabelPreset } from '@lingui/vite-plugin'
import babelPlugin from '@rolldown/plugin-babel'
import { storybookTest } from '@storybook/addon-vitest/vitest-plugin'
import tailwindcss from '@tailwindcss/vite'
import react from '@vitejs/plugin-react'
import { readdirSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { realpathSync } from 'node:fs'
import path from 'path'
import { type Connect, defineConfig } from 'vite'
import { analyzer } from 'vite-bundle-analyzer'
import pkg from './package.json' with { type: 'json' }
import { exaRelayPlugin, exaRelayProxies } from './scripts/exa-relay'
import { tinfoilSearchRelayPlugin, tinfoilSearchProxy } from './scripts/tinfoil-search-relay'
import { copyPowerSyncAssets } from './scripts/copy-powersync-assets'
import {
  e2eSourceEntries,
  e2eSourceModulesPlugin,
  findE2eSourceModules,
  isE2eSourceEntry,
} from './scripts/e2e-source-modules'
import { officeSandboxScriptPlugin } from './scripts/office-sandbox-script'
import { stripDanglingSourceMapsPlugin } from './scripts/strip-dangling-source-maps'
import {
  addWebKitCompatToAsset,
  resolvePreloadDependencies,
  webkitCompatAssetFileNames,
  webkitCompatPlugin,
  webkitCompatScript,
} from './scripts/webkit-compat'
const dirname = path.dirname(fileURLToPath(import.meta.url))

// More info at: https://storybook.js.org/docs/next/writing-tests/integrations/vitest-addon
const host = process.env.TAURI_DEV_HOST

// Import will happen eagerly, but the plugin is only activated when requested.

// Detect whether we should run the bundle analyzer. We look for either:
// 1. The ANALYZE environment variable explicitly set to "true" (e.g. `ANALYZE=true bun run build`)
// 2. The `analyze` npm/bun script being executed (process arguments include the word "analyze")
const shouldAnalyze = process.env.ANALYZE?.toLowerCase() === 'true' || process.argv.includes('analyze')

// Source maps are disabled by default so forks don't accidentally expose proprietary code.
// Enable with ENABLE_SOURCEMAP=true (e.g. in CI) to upload maps to PostHog for error tracking.
const sourcemap = process.env.ENABLE_SOURCEMAP?.toLowerCase() === 'true' ? 'hidden' : false

// Set by playwright.config.ts for its prebuilt app servers, so specs that import app modules by dev-server URL
// still reach the running app's instances.
const e2eSourceModules = process.env.E2E_SOURCE_MODULES === 'true' ? findE2eSourceModules(dirname) : []

const pdfjsDist = path.resolve(dirname, 'node_modules/pdfjs-dist')

/**
 * pdfjs's support files, which the app serves at /pdfjs/ (see `pdfDocumentOptions` in src/files/pdf-limits.ts):
 * standard fonts, character maps, image decoders and a colour profile. Left out are the script engine, for scripts in
 * PDF forms, which the app never runs, and the decoders' fallbacks for browsers without WebAssembly, which the app
 * needs anyway.
 */
const pdfjsAssets = ['cmaps', 'standard_fonts', 'wasm', 'iccs'].flatMap((folder) =>
  readdirSync(path.join(pdfjsDist, folder))
    .filter((file) => !/quickjs|nowasm/i.test(file))
    .map((file) => `${folder}/${file}`),
)

/** Response headers for the dev and preview servers, matching deploy/config/security-headers.conf. */
const setResponseHeaders: Connect.NextHandleFunction = (req, res, next) => {
  res.setHeader('Cross-Origin-Embedder-Policy', 'credentialless')
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin')

  // Set correct Content-Type for .well-known files (required for Universal Links / App Links)
  // Parse pathname to ignore query parameters
  const pathname = req.url?.split('?')[0]
  if (pathname === '/.well-known/apple-app-site-association') {
    res.setHeader('Content-Type', 'application/json')
  } else if (pathname === '/.well-known/assetlinks.json') {
    res.setHeader('Content-Type', 'application/json')
  }

  next()
}

// https://vitejs.dev/config/
export default defineConfig({
  // Isolate caches when development worktrees share installed dependencies.
  cacheDir: process.env.VITE_CACHE_DIR,
  define: {
    // Inject the package.json version so the client can send it as X-App-Version
    // and compare against the server-enforced minAppVersion.
    'import.meta.env.VITE_APP_VERSION': JSON.stringify(pkg.version),
    // `tauri build --debug` builds production frontend assets for a development app.
    'import.meta.env.TAURI_ENV_DEBUG': JSON.stringify(process.env.TAURI_ENV_DEBUG === 'true'),
  },
  build: {
    sourcemap,
    modulePreload: { resolveDependencies: resolvePreloadDependencies },
    rolldownOptions: {
      input: {
        app: path.resolve(dirname, 'index.html'),
        recovery: path.resolve(dirname, 'webview-recovery.html'),
        ...e2eSourceEntries(dirname, e2eSourceModules),
      },
      // Vite drops entry exports nothing else imports; the e2e source entries need theirs under their own names.
      preserveEntrySignatures: e2eSourceModules.length > 0 ? 'allow-extension' : undefined,
      external: ['bun:sqlite'],
      treeshake: {
        moduleSideEffects: [
          // @powersync/common and @powersync/shared-internals don't declare "sideEffects" in
          // their package.json, so every module re-exported by their lib/index.js barrels is
          // treated as potentially side-effectful and eagerly retained in the entry chunk via the
          // static imports in @powersync/react (common) and @powersync/tanstack-react-query
          // (shared-internals). The modules are pure declarations (classes/consts
          // only), so mark them side-effect-free to let the unused sync-client machinery
          // tree-shake out of the entry and live only in the lazy PowerSync chunk.
          { test: /@powersync[\\/]common[\\/]lib/, sideEffects: false },
          { test: /@powersync[\\/]shared-internals[\\/]lib/, sideEffects: false },
        ],
      },
      output: {
        assetFileNames: webkitCompatAssetFileNames,
        // Distinct prefix for the entry chunk so size-limit can track the
        // FCP-blocking bytes separately from on-demand route chunks.
        entryFileNames: (chunk) => {
          if (isE2eSourceEntry(chunk.name)) return '[name].js'
          return chunk.name === 'recovery' ? 'assets/recovery-[hash].js' : 'assets/entry-[hash].js'
        },
      },
    },
  },
  plugins: [
    webkitCompatPlugin(),
    // The dev server runs the app's plugins on Worker modules too; a build uses `worker.plugins` below.
    officeSandboxScriptPlugin(),
    tinfoilSearchRelayPlugin(),
    exaRelayPlugin(),
    e2eSourceModulesPlugin(e2eSourceModules),
    {
      name: 'copy-powersync-assets',
      // `vite preview` serves the built dist/, so it has no reason to touch public/.
      apply: (_config, { isPreview }) => !isPreview,
      // Vite lists public/ once, right after this hook; a copy in buildStart lands after that list.
      configResolved({ publicDir, cacheDir }) {
        copyPowerSyncAssets(
          path.resolve(__dirname, 'node_modules/@powersync/web/dist/worker'),
          path.join(publicDir, '@powersync'),
          cacheDir,
          addWebKitCompatToAsset,
        )
      },
    },
    tailwindcss(),
    react(),
    // The Lingui macro is a build-time Babel transform: <Trans> from
    // @lingui/react/macro compiles into runtime <Trans id=... message=...>
    // calls here. @vitejs/plugin-react v6 is oxc-based and DROPPED its
    // `babel` option (passing one is silently ignored — the exact
    // bail-out symptom: literal <Trans> at runtime with a green build), so
    // the macro runs through @rolldown/plugin-babel instead. The Lingui
    // preset carries a code filter, so Babel only processes files that
    // actually import a macro package. CI's `localization` job greps the
    // bundle for the untransformed-macro runtime stub as a tripwire.
    babelPlugin({ presets: [linguiTransformerBabelPreset()] }),
    // Compiles src/locales/*/messages.po into JS message catalogs on import
    // (the en-XA pseudo-locale is generated from the English source here).
    // `failOnCompileError` is not the default: without it the plugin only warns
    // on a malformed catalog, so the build stays green and ships the broken
    // locale — which is what CI's `localization` job claims to prevent.
    lingui({ failOnCompileError: true }),
    // Include the bundle analyzer plugin only when explicitly requested.
    ...(shouldAnalyze
      ? [
          analyzer({
            analyzerMode: 'static',
            openAnalyzer: false,
          }),
        ]
      : []),
    {
      name: 'configure-response-headers',
      configureServer: (server) => {
        server.middlewares.use(setResponseHeaders)
      },
      // `vite preview` serves the production build, so it needs the same cross-origin isolation as production.
      configurePreviewServer: (server) => {
        server.middlewares.use(setResponseHeaders)
      },
    },
    {
      // The files stay in node_modules and are never committed: a build emits them, the dev server reads them there.
      name: 'pdfjs-assets',
      configureServer: (server) => {
        server.middlewares.use('/pdfjs/', (req, res, next) => {
          const file = req.url?.split('?')[0].slice(1)
          if (!file || !pdfjsAssets.includes(file)) {
            return next()
          }
          if (file.endsWith('.wasm')) {
            res.setHeader('Content-Type', 'application/wasm')
          }
          res.end(readFileSync(path.join(pdfjsDist, file)))
        })
      },
      generateBundle() {
        for (const file of pdfjsAssets) {
          this.emitFile({ type: 'asset', fileName: `pdfjs/${file}`, source: readFileSync(path.join(pdfjsDist, file)) })
        }
      },
    },
    {
      // `server.host` sets both the bind and the printed URL. Keep the bind on
      // 127.0.0.1 (see server.host below) but advertise localhost:1420 — the
      // canonical dev origin, and the only one Tauri's devUrl, the Playwright
      // baseURLs and the backend's CORS/APP_URL defaults know about.
      name: 'advertise-canonical-dev-origin',
      configureServer: (server) => {
        if (host) return

        const printUrls = server.printUrls.bind(server)
        server.printUrls = () => {
          if (server.resolvedUrls) {
            server.resolvedUrls.local = server.resolvedUrls.local.map((url) => url.replace('127.0.0.1', 'localhost'))
          }
          printUrls()
        }
      },
    },
  ],
  resolve: {
    // react-dismissable-layer must be a single module instance: it tracks
    // open layers in module-scope state to know when to restore the body's
    // pointer-events. Bun nests a second copy under @radix-ui/react-menu;
    // with two instances, closing a dialog opened from a dropdown menu item
    // restores `pointer-events: none` and the whole app stops being
    // clickable. The package.json direct dependency on
    // @radix-ui/react-dismissable-layer exists solely to hoist one copy for
    // this dedupe — it is load-bearing even though nothing imports it.
    // react-dialog is deduped for the same reason: bun nests a stale copy
    // under `cmdk`, and two dialog module instances would split the same
    // module-scope layer bookkeeping.
    dedupe: [
      '@powersync/common',
      '@powersync/shared-internals',
      '@powersync/react',
      'react',
      '@radix-ui/react-dismissable-layer',
      '@radix-ui/react-dialog',
    ],
    alias: [
      // react-pdf imports pdfjs from these two entry points, as the app does from the first. Both resolve to pdfjs's
      // legacy build, which supports the oldest Safari and WebKit the app runs on, so only that build ships. They match
      // exactly, which an entry below cannot: `pdfjs-dist/legacy/...` still resolves to the package.
      { find: /^pdfjs-dist$/, replacement: path.resolve(__dirname, 'src/files/pdfjs.ts') },
      {
        find: /^pdfjs-dist\/web\/pdf_viewer\.mjs$/,
        replacement: path.resolve(__dirname, 'node_modules/pdfjs-dist/legacy/web/pdf_viewer.mjs'),
      },
      // pdf-lib's tslib 1.x resolves to an ES module wrapper around its UMD build, which fails to load in the bundle.
      // The tslib override removes that copy from a fresh install, but an install updated in place from an older
      // lockfile keeps it, as CI's restored caches and existing checkouts do, so every tslib import goes to tslib's
      // top-level ES module build. It can go once pdf-lib no longer depends on tslib 1.x and the PDF compression e2e
      // passes without it on a build installed in place over an older checkout.
      { find: /^tslib$/, replacement: path.resolve(__dirname, 'node_modules/tslib/tslib.es6.mjs') },
      ...Object.entries({
        '@': path.resolve(__dirname, './src'),
        '@shared': path.resolve(__dirname, './shared'),
        // Exposes PowerSync's internal lib/ so our sync worker can extend SharedSyncImplementation and
        // import WorkerClient and SharedWorkerConnectionRequest (none is in the public exports map).
        'powersync-web-internal': path.resolve(__dirname, 'node_modules/@powersync/web/lib'),
        // The Office sandbox (`src/office/office-script.worker.ts`) evaluates each library's own browser build,
        // which sets one global. The packages' `exports` maps don't list those files, so these aliases reach them.
        'office-sandbox-docx': path.resolve(__dirname, 'node_modules/docx/dist'),
        'office-sandbox-pptxgenjs': path.resolve(__dirname, 'node_modules/pptxgenjs/dist'),
        // ---- In-browser Pi harness (lazy `@shared/agent-core` chunk) Node shims ----
        // The harness runs `@earendil-works/pi-agent-core` + `pi-ai` + `just-bash` +
        // ZenFS in the browser. The four coding tools are now plain `AgentTool`s over
        // BrowserExecutionEnv (see `shared/agent-core/coding-tools`), so the
        // `@earendil-works/pi-coding-agent` CLI — and its cross-spawn / which / undici /
        // graceful-fs / pi-tui cascade — is no longer imported. Only a small residual of
        // Node-builtin shims remains, for code still on the app path:
        //
        // `just-bash`'s browser bundle evaluates `createRequire(import.meta.url)` at
        // module scope, so `module` must resolve to a shim that exposes `createRequire`.
        module: path.resolve(__dirname, './shared/agent-core/browser-stubs/node-module.ts'),
        'node:module': path.resolve(__dirname, './shared/agent-core/browser-stubs/node-module.ts'),
        // `path` runs at browser runtime; use the battle-tested polyfill.
        path: 'path-browserify',
        'node:path': 'path-browserify',
        // `crypto` delegates to the browser's native Web Crypto (real `randomUUID` /
        // `randomBytes`); `fs`/`fs/promises` present an empty filesystem (the harness's
        // real I/O goes through ZenFS). All are reached only lazily — via the
        // `createRequire` shim above, pi-ai's `process.versions.bun`-guarded
        // `require("node:fs")` fallback, or optional SDK code paths — never at module
        // scope. NOTE: `fs/promises` MUST precede `fs` — a string alias also matches the
        // `fs/promises` subpath, so `fs` would otherwise swallow it.
        'fs/promises': path.resolve(__dirname, './shared/agent-core/browser-stubs/node-fs-promises.ts'),
        'node:fs/promises': path.resolve(__dirname, './shared/agent-core/browser-stubs/node-fs-promises.ts'),
        fs: path.resolve(__dirname, './shared/agent-core/browser-stubs/node-fs.cjs'),
        'node:fs': path.resolve(__dirname, './shared/agent-core/browser-stubs/node-fs.cjs'),
        crypto: path.resolve(__dirname, './shared/agent-core/browser-stubs/node-crypto.ts'),
        'node:crypto': path.resolve(__dirname, './shared/agent-core/browser-stubs/node-crypto.ts'),
      }).map(([find, replacement]) => ({ find, replacement })),
    ],
    conditions: ['browser'],
  },
  // Vite options tailored for Tauri development and only applied in `tauri dev` or `tauri build`
  //
  // 1. prevent vite from obscuring rust errors
  clearScreen: false,
  // 2. tauri expects a fixed port, fail if that port is not available
  preview: { proxy: { ...exaRelayProxies, '^/_tinfoil/search(?:\\?|$)': tinfoilSearchProxy } },
  server: {
    proxy: { ...exaRelayProxies, '^/_tinfoil/search(?:\\?|$)': tinfoilSearchProxy },
    port: Number(process.env.VITE_DEV_PORT ?? 1420),
    strictPort: true,
    // The public CI diagnostic uploads only fixed labels from its Playwright case.
    forwardConsole: process.env.VITE_DB_DIAGNOSTIC !== 'true',
    // Bind an explicit loopback address rather than `false`. Vite maps `false`
    // to the hostname string "localhost", which Node resolves to a SINGLE,
    // nondeterministic address family (127.0.0.1 or ::1) per listen() call. A
    // `.env` change restarts the dev server, which re-resolves "localhost" and
    // can FLIP families — leaving nothing bound on the address the browser (or
    // an OrbStack/VM port-forward) is actually connecting to, so localhost:1420
    // goes dead until the process is killed. Pinning 127.0.0.1 keeps the bind
    // deterministic and loopback-only across restarts.
    host: host || '127.0.0.1',
    hmr: host
      ? {
          protocol: 'ws',
          host,
          port: Number(process.env.VITE_HMR_PORT ?? 1421),
        }
      : undefined,
    watch: {
      // 3. tell vite to ignore watching `src-tauri`, the e2e builds, and the QA agent's output (Playwright traces would reload the page)
      ignored: ['**/src-tauri/**', '**/qa-out*/**', '**/dist-e2e/**'],
    },
    fs: {
      strict: true,
      allow: [
        path.resolve(__dirname, 'src'),
        path.resolve(__dirname, 'admin'),
        path.resolve(__dirname, 'shared'),
        path.resolve(__dirname, 'public'),
        path.resolve(__dirname, 'node_modules'),
        realpathSync(path.resolve(__dirname, 'node_modules')),
        path.resolve(__dirname, 'dist-isolation'),
        path.resolve(__dirname, '.storybook'),
        // Vite's HTML middleware checks checkLoadingAccess() for index.html
        path.resolve(__dirname, 'index.html'),
        path.resolve(__dirname, 'webview-recovery.html'),
      ],
    },
  },
  optimizeDeps: {
    // Only the PDF compression worker imports pdf-lib, when a large PDF is attached. Found then, pre-bundling would
    // reload the page and lose the upload, so it is pre-bundled at startup.
    include: ['pdf-lib'],
    // The Office sandbox Worker loads these on first use. Pre-bundling found them only then and reloaded the
    // page mid-run, and it also wrapped the library files' `?url` imports as modules. The PPTX preview's
    // renderer is the same case: its browser build is one self-contained module, loaded when a deck opens.
    exclude: [
      '@journeyapps/wa-sqlite',
      '@powersync/web',
      'quickjs-wasi',
      'office-sandbox-docx',
      'office-sandbox-pptxgenjs',
      'excelize-wasm',
      '@ironcalc/wasm',
      '@aiden0z/pptx-renderer',
    ],
  },
  worker: {
    format: 'es',
    // The worker's `?url` import of pptxgenjs copies a script naming a map the build never emits, and PostHog's
    // source map upload fails on it.
    plugins: () => [officeSandboxScriptPlugin(), stripDanglingSourceMapsPlugin()],
    // Workers have their own intrinsics; a page polyfill does not protect them.
    rolldownOptions: { output: { banner: webkitCompatScript } },
  },
  test: {
    projects: [
      {
        extends: true,
        plugins: [
          // The plugin will run tests for the stories defined in your Storybook config
          // See options at: https://storybook.js.org/docs/next/writing-tests/integrations/vitest-addon#storybooktest
          storybookTest({
            configDir: path.join(dirname, '.storybook'),
          }),
        ],
        test: {
          name: 'storybook',
          browser: {
            enabled: true,
            headless: true,
            provider: 'playwright',
            instances: [
              {
                browser: 'chromium',
              },
            ],
          },
          setupFiles: ['.storybook/vitest.setup.ts'],
        },
      },
    ],
  },
})
