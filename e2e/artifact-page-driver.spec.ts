/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { expect, test } from './test'
import { installArtifactChannel, type OpenArtifact } from './artifact-channel-fixture'
import { wrapArtifactHtml } from '../src/artifacts/harness-protocol'
import type { PageSnapshot } from '../shared/page-protocol'

const driverSource = [
  new URL('../src/browser/page-driver.js', import.meta.url),
  new URL('../src/pages/iframe-page-driver.js', import.meta.url),
]
  .map((url) => readFileSync(url, 'utf8'))
  .join('\n')

test('native input preparation honors disabled fieldsets and shadow-root focus', async ({ page }) => {
  await page.setContent(`<fieldset disabled>
    <legend><input aria-label="Legend field"></legend><input aria-label="Disabled field">
  </fieldset><div id="host"></div>`)
  await page.addScriptTag({ path: fileURLToPath(new URL('../src/browser/page-driver.js', import.meta.url)) })
  const result = await page.evaluate(() => {
    const driver = Reflect.get(window, '__thunderboltBrowserDriver') as {
      snapshot: () => PageSnapshot
      prepare: (action: { type: string; ref?: string; text: string }) => unknown
    }
    const elements = driver.snapshot().elements
    const disabled = elements.find((element) => element.name === 'Disabled field')!
    const legend = elements.find((element) => element.name === 'Legend field')!
    const disabledError = (() => {
      try {
        driver.prepare({ type: 'type', ref: disabled.ref, text: 'No' })
        return null
      } catch (error) {
        return String(error)
      }
    })()
    driver.prepare({ type: 'type', ref: legend.ref, text: 'Allowed' })
    const legendFocused = document.activeElement?.getAttribute('aria-label')
    const shadow = document.getElementById('host')!.attachShadow({ mode: 'open' })
    const input = document.createElement('input')
    shadow.append(input)
    input.focus()
    driver.prepare({ type: 'type', text: 'Shadow input' })
    return { disabledError, legendFocused, shadowFocused: shadow.activeElement === input }
  })
  expect(result.disabledError).toContain('Element is disabled')
  expect(result.legendFocused).toBe('Legend field')
  expect(result.shadowFocused).toBe(true)
})

test('the HTML page driver can click, type, dispatch keys and read the updated shared snapshot', async ({ page }) => {
  const nonce = 'page-driver-fixture'
  const sessionId = 'page-driver-session'
  // nosemgrep: javascript.lang.security.audit.unknown-value-with-script-tag.unknown-value-with-script-tag -- test fixture; driverSource is the repo's own driver script, rendered in a sandboxed iframe.
  const srcdoc = wrapArtifactHtml(
    `<!doctype html><html><body>
<input aria-label="Draft" id="draft"><output id="events">No input yet</output>
<button id="save">Save</button><output id="saved"></output>
<script>
const draft = document.getElementById('draft');
draft.oninput = () => document.getElementById('events').textContent = 'Input event: ' + draft.value;
draft.onkeydown = e => document.getElementById('saved').textContent = 'Key event: ' + e.key;
document.getElementById('save').onclick = () => document.getElementById('saved').textContent = 'Saved: ' + draft.value;
</script></body></html>`,
    nonce,
    sessionId,
    driverSource,
  )
  // Give the host a site, as in the app, before it creates the opaque sandboxed iframe.
  const hostUrl = 'https://artifact-host.test/'
  await page.route(hostUrl, (route) => route.fulfill({ contentType: 'text/html', body: '<!doctype html>' }))
  await page.goto(hostUrl)
  await installArtifactChannel(page)
  const result = await page.evaluate(
    async ({ nonce, sessionId, srcdoc }) => {
      const { connection, request } = (Reflect.get(window, 'openArtifact') as OpenArtifact)({
        srcdoc,
        nonce,
        sessionId,
        style: 'width:600px;height:400px;border:0',
      })
      const handshake = await Promise.race([
        connection.ready,
        new Promise<null>((resolve) => setTimeout(() => resolve(null), 5000)),
      ])
      if (handshake?.status !== 'ready') {
        throw new Error('Driver did not become ready')
      }
      const call = async (method: string, params: unknown) => {
        const outcome = await request(method, params)
        if (outcome.status !== 'ok') {
          throw new Error(`Driver request failed: ${JSON.stringify(outcome)}`)
        }
        return outcome.result
      }
      const before = (await call('page/snapshot', {})) as PageSnapshot
      const input = before.elements.find((element) => element.name === 'Draft')
      const save = before.elements.find((element) => element.name === 'Save')
      if (!input || !save) {
        throw new Error('Fixture input and button absent')
      }
      const click = await call('page/action', { type: 'click', ref: input.ref })
      const type = await call('page/action', { type: 'type', text: 'hello from agent' })
      const typed = (await call('page/snapshot', {})) as PageSnapshot
      const key = await call('page/action', { type: 'key', key: 'Enter' })
      const keyed = (await call('page/snapshot', {})) as PageSnapshot
      const saveClick = await call('page/action', { type: 'click', ref: save.ref })
      const after = (await call('page/snapshot', {})) as PageSnapshot
      connection.close()
      return { click, type, key, saveClick, before, typed, keyed, after }
    },
    { nonce, sessionId, srcdoc },
  )
  expect([result.click, result.type, result.key, result.saveClick]).toEqual([true, true, true, true])
  expect(result.typed.elements.find((element) => element.name === 'Draft')?.value).toBe('hello from agent')
  expect(result.typed.text).toContain('Input event: hello from agent')
  expect(result.keyed.text).toContain('Key event: Enter')
  expect(result.after.text).toContain('Saved: hello from agent')
  expect(result.after.documentId).toBe(result.before.documentId)
})
