/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import tailwindcss from '@tailwindcss/vite'
import react from '@vitejs/plugin-react'
import { resolve } from 'node:path'
import { defineConfig, type Plugin } from 'vite'
import rootPackage from '../package.json' with { type: 'json' }
import { type Browser, createManifest } from './src/manifest'

/** Writes the browser's manifest.json into the build output. */
const manifestPlugin = (browser: Browser): Plugin => ({
  name: 'extension-manifest',
  generateBundle() {
    this.emitFile({
      type: 'asset',
      fileName: 'manifest.json',
      source: `${JSON.stringify(createManifest(browser), null, 2)}\n`,
    })
  },
})

const browsers: readonly Browser[] = ['chrome', 'firefox', 'safari']

// `vite build` targets Chrome; `--mode firefox` and `--mode safari` target the others.
export default defineConfig(({ mode }) => {
  const browser = browsers.find((name) => name === mode) ?? 'chrome'
  return {
    plugins: [react(), tailwindcss(), manifestPlugin(browser)],
    define: {
      // The backend's version gate compares X-App-Version against the app's release line,
      // so the extension reports the version of the app it was built alongside.
      __APP_VERSION__: JSON.stringify(rootPackage.version),
      __BROWSER__: JSON.stringify(browser),
    },
    build: {
      outDir: `dist-${browser}`,
      emptyOutDir: true,
      // The bundle loads from disk inside the extension, so its size costs nothing at startup.
      chunkSizeWarningLimit: 2000,
      rolldownOptions: {
        input: {
          sidepanel: resolve(import.meta.dirname, 'sidepanel.html'),
          // Safari's popover opens without help, so its build has no background script.
          ...(browser !== 'safari' && { background: resolve(import.meta.dirname, 'src/background.ts') }),
        },
        output: {
          // The manifest points at a fixed background.js, so entry names carry no hash.
          entryFileNames: '[name].js',
        },
      },
    },
  }
})
