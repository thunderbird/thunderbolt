/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { Page } from '@playwright/test'
import { fileURLToPath } from 'node:url'
import { build } from 'vite'

let bundle: Promise<string> | undefined

/** What the host connection observed from one artifact document, in arrival order. */
export type ArtifactEvent =
  | { type: 'ready' }
  | { type: 'height'; height: number }
  | { type: 'error'; reason: string; message: string }
  | { type: 'link'; url: string }

/**
 * Runs in the page: mounts a sandboxed iframe and opens the production host connection to it,
 * recording what it observes as {@link ArtifactEvent}s. Installed as `window.openArtifact`.
 */
const openArtifactInPage = ({
  srcdoc,
  nonce,
  sessionId,
  style,
}: {
  srcdoc: string
  nonce: string
  sessionId: string
  style?: string
}) => {
  const { createArtifactConnection } = Reflect.get(
    window,
    'artifactConnection',
  ) as typeof import('../src/artifacts/connection')
  const frame = document.createElement('iframe')
  frame.setAttribute('sandbox', 'allow-scripts') // must never include allow-same-origin
  if (style) {
    frame.style.cssText = style
  }
  const events: ArtifactEvent[] = []
  const { promise: loaded, resolve: markLoaded } = Promise.withResolvers<void>()
  const connection = createArtifactConnection({
    getFrameWindow: () => frame.contentWindow,
    nonce,
    sessionId,
    hostContext: { theme: 'light', locale: 'en', platform: 'web' },
    onRuntimeError: ({ reason, message }) => events.push({ type: 'error', reason, message }),
    onOpenLink: (url) => events.push({ type: 'link', url }),
    onSizeChanged: (height) => {
      events.push({ type: 'height', height })
      // The first size report follows the page's `load`: from here the page can be observed.
      markLoaded()
    },
  })
  void connection.ready.then((outcome) => {
    if (outcome.status === 'ready') {
      events.push({ type: 'ready' })
    }
  })
  /** One host request, resolving with its outcome untouched: the guest's result is not validated here. */
  const request = async (method: string, params: unknown = {}) => {
    await loaded
    // Force layout so the page driver sees rendered boxes, as it does once the app lays the frame out.
    frame.getBoundingClientRect()
    return connection.request(method, params, {
      deadlineMs: 2000,
      resultSchema: { safeParse: (data: unknown) => ({ success: true as const, data }) } as never,
    })
  }
  frame.srcdoc = srcdoc
  document.body.appendChild(frame)
  return { frame, connection, events, request }
}

/** The in-page `window.openArtifact`, for tests to look up with `Reflect.get(window, 'openArtifact')`. */
export type OpenArtifact = typeof openArtifactInPage

/** Exercise the production host connection (transport and ESP core) in real engines without starting an app or backend server. */
export const installArtifactChannel = async (page: Page) => {
  bundle ??= (async () => {
    const result = await build({
      configFile: false,
      logLevel: 'silent',
      resolve: {
        alias: {
          '@shared': fileURLToPath(new URL('../shared', import.meta.url)),
          '@': fileURLToPath(new URL('../src', import.meta.url)),
        },
      },
      build: {
        write: false,
        minify: false,
        lib: {
          entry: fileURLToPath(new URL('../src/artifacts/connection.ts', import.meta.url)),
          name: 'artifactConnection',
          formats: ['iife'],
        },
      },
    })
    const output = Array.isArray(result) ? result[0] : result
    if (!('output' in output) || output.output[0].type !== 'chunk') {
      throw new Error('Artifact connection fixture did not produce a browser script')
    }
    return output.output[0].code
  })()
  await page.addScriptTag({ content: await bundle })
  await page.addScriptTag({ content: `window.openArtifact = ${openArtifactInPage.toString()}` })
}
