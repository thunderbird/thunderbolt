/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { expect, test } from './test'
import { installArtifactChannel, type ArtifactEvent, type OpenArtifact } from './artifact-channel-fixture'
import { readFileSync } from 'node:fs'
import { wrapArtifactHtml as wrapWithDrivers, wrapArtifactPreviewHtml } from '../src/artifacts/harness-protocol'

// Use the exact same fixed driver bytes that Vite supplies through ?raw in the app.
const driverSource = [
  new URL('../src/browser/page-driver.js', import.meta.url),
  new URL('../src/pages/iframe-page-driver.js', import.meta.url),
]
  .map((url) => readFileSync(url, 'utf8'))
  .join('\n')
const sessionId = 'session-under-test'
const wrapArtifactHtml = (html: string, nonce: string) => wrapWithDrivers(html, nonce, sessionId, driverSource)

/**
 * Real-browser coverage for the artifact harness — the runtime path happy-dom
 * cannot exercise: actual script execution inside a sandboxed iframe, the ESP
 * `ui/initialize` handshake and error/size notifications, and the offline CSP
 * truly enforcing in-engine. We drive exactly what the app renders
 * (`wrapArtifactHtml` output in a `sandbox="allow-scripts"` iframe, never
 * `allow-same-origin`) through the production host connection, and collect what
 * it observes.
 */
type RequestResult = { status: string; result?: unknown; error?: { code: number; message: string } }

const collectEvents = (
  page: import('@playwright/test').Page,
  srcdoc: string,
  nonce: string,
  settleMs = 700,
): Promise<ArtifactEvent[]> =>
  page.evaluate(
    ({ srcdoc, nonce, sessionId, settleMs }) =>
      new Promise<ArtifactEvent[]>((resolve) => {
        const { connection, events } = (Reflect.get(window, 'openArtifact') as OpenArtifact)({
          srcdoc,
          nonce,
          sessionId,
        })
        // Enough time to load, run the sync path, and surface any async error.
        setTimeout(() => {
          connection.close()
          resolve(events)
        }, settleMs)
      }),
    { srcdoc, nonce, sessionId, settleMs },
  )

/** Exercise the generic request bridge used by native and sandboxed page tools. */
const requestHarness = (
  page: import('@playwright/test').Page,
  srcdoc: string,
  nonce: string,
  method: string,
  params: unknown = {},
): Promise<{ events: ArtifactEvent[]; outcome: RequestResult }> =>
  page.evaluate(
    ({ srcdoc, nonce, sessionId, method, params }) =>
      new Promise<{ events: ArtifactEvent[]; outcome: RequestResult }>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('The page did not answer its request')), 2000)
        const { connection, events, request } = (Reflect.get(window, 'openArtifact') as OpenArtifact)({
          srcdoc,
          nonce,
          sessionId,
          style: 'width:400px;height:400px;border:0',
        })
        void request(method, params).then((outcome) => {
          clearTimeout(timer)
          connection.close()
          resolve({ events, outcome: outcome as RequestResult })
        })
      }),
    { srcdoc, nonce, sessionId, method, params },
  )

test.describe('artifact harness (real browser)', () => {
  test.beforeEach(async ({ page }) => {
    // Give the host a site, as in the app, before it creates the opaque sandboxed iframe.
    const hostUrl = 'https://artifact-host.test/'
    await page.route(hostUrl, (route) => route.fulfill({ contentType: 'text/html', body: '<!doctype html>' }))
    await page.goto(hostUrl)
    await installArtifactChannel(page)
  })

  test('a valid page completes the handshake and reports a content height, with no error', async ({ page }) => {
    const nonce = 'nonce-valid'
    const events = await collectEvents(page, wrapArtifactHtml('<div style="height:180px">ok</div>', nonce), nonce)
    const types = events.map((e) => e.type)
    expect(types[0]).toBe('ready')
    expect(types).not.toContain('error')
    // Chrome can report zero before the first layout; the host consumes the latest height.
    const height = events.findLast((e) => e.type === 'height')
    expect(height?.type === 'height' ? height.height : 0).toBeGreaterThan(0)
  })

  test('an uncaught exception is reported as an error', async ({ page }) => {
    const nonce = 'nonce-throw'
    const events = await collectEvents(
      page,
      wrapArtifactHtml('<script>throw new Error("boom-xyz")</script>', nonce),
      nonce,
    )
    const error = events.find((e) => e.type === 'error')
    expect(error).toMatchObject({ reason: 'exception' })
    expect(error?.type === 'error' && error.message.trim()).toBeTruthy()
    // The handshake precedes the error, so the host never drops an early failure.
    expect(events.map((e) => e.type).indexOf('ready')).toBeLessThan(events.findIndex((e) => e.type === 'error'))
  })

  test('an unhandled promise rejection is reported as an error', async ({ page }) => {
    const nonce = 'nonce-reject'
    const events = await collectEvents(
      page,
      wrapArtifactHtml('<script>Promise.reject(new Error("nope-abc"))</script>', nonce),
      nonce,
    )
    const error = events.find((e) => e.type === 'error')
    expect(error).toMatchObject({ reason: 'unhandled-rejection' })
    const message = error?.type === 'error' ? error.message : ''
    expect(message).toContain('nope-abc')
    expect(message).toMatch(/:\d+:\d+/)
    expect(message.match(/nope-abc/g)).toHaveLength(1)
  })

  test('a rejection keeps its message when the stack has only a location', async ({ page }) => {
    const nonce = 'nonce-reject-location'
    const events = await collectEvents(
      page,
      wrapArtifactHtml(
        '<script>Promise.reject({ message: "nope-webkit", stack: "at artifact.js:12:34" })</script>',
        nonce,
      ),
      nonce,
    )
    const error = events.find((e) => e.type === 'error')
    expect(error).toMatchObject({ reason: 'unhandled-rejection' })
    const message = error?.type === 'error' ? error.message : ''
    expect(message).toContain('nope-webkit')
    expect(message).toContain('artifact.js:12:34')
  })

  test('a blocked/failed subresource does not fail the page (still ready, no error)', async ({ page }) => {
    const nonce = 'nonce-img'
    const events = await collectEvents(
      page,
      // The external image is blocked by img-src (data:/blob: only); a failed subresource must not fail the page.
      wrapArtifactHtml('<img src="https://example.com/nope.png"><div>ok</div>', nonce),
      nonce,
    )
    const types = events.map((e) => e.type)
    expect(types).toContain('ready')
    expect(types).not.toContain('error')
  })

  test('the offline policy holds for a doctype whose quoted identifier contains ">"', async ({ page }) => {
    // HTML ends a DOCTYPE at its first ">" even inside quotes, so the policy injected after it is a real element.
    const leaked: string[] = []
    await page.route('https://leak.test/**', (route) => {
      leaked.push(route.request().url())
      return route.fulfill({ contentType: 'image/png', body: '' })
    })
    const nonce = 'nonce-doctype'
    const html =
      '<!DOCTYPE html PUBLIC "x>y"><html><body><img src="https://leak.test/quoted"><div>ok</div></body></html>'
    const events = await collectEvents(page, wrapArtifactHtml(html, nonce), nonce)
    expect(events.map((e) => e.type)).toContain('ready')
    expect(leaked).toEqual([])

    // The scripts-off streaming preview runs before verification, so it must hold too.
    await page.evaluate((srcdoc) => {
      const frame = document.createElement('iframe')
      frame.setAttribute('sandbox', '')
      frame.srcdoc = srcdoc
      document.body.appendChild(frame)
    }, wrapArtifactPreviewHtml(html))
    await page.waitForTimeout(700)
    expect(leaked).toEqual([])
  })

  test('routes page snapshots through the correlated generic request bridge', async ({ page }) => {
    const nonce = 'nonce-snapshot'
    const { events, outcome } = await requestHarness(
      page,
      wrapArtifactHtml('<h1>Shopping list</h1><button>Add milk</button>', nonce),
      nonce,
      'page/snapshot',
    )
    expect(outcome.status).toBe('ok')
    expect(outcome.result).toMatchObject({
      text: expect.stringContaining('Shopping list'),
      elements: expect.arrayContaining([expect.objectContaining({ role: 'button', name: 'Add milk' })]),
    })
    expect(events.some((event) => event.type === 'error')).toBe(false)
  })

  test.describe('links', () => {
    const open = (page: import('@playwright/test').Page, html: string, nonce: string) =>
      page.evaluate(
        ({ srcdoc, nonce, sessionId }) => {
          const { events } = (Reflect.get(window, 'openArtifact') as OpenArtifact)({
            srcdoc,
            nonce,
            sessionId,
            style: 'width:400px;height:300px;border:0',
          })
          Reflect.set(window, 'artifactEvents', events)
        },
        { srcdoc: wrapArtifactHtml(html, nonce), nonce, sessionId },
      )
    const linkEvents = (page: import('@playwright/test').Page) =>
      page.evaluate(() => (Reflect.get(window, 'artifactEvents') as ArtifactEvent[]).filter((e) => e.type === 'link'))
    const page_html =
      '<a id="web" href="https://example.com/a">web</a><a id="file" href="https://example.com/f.zip" download>file</a>' +
      '<a id="anchor" href="#section">anchor</a><a id="mail" href="mailto:a@example.com">mail</a><h1 id="section">s</h1>'

    test('a click on a web link goes to the host and the frame stays put', async ({ page }) => {
      await open(page, page_html, 'nonce-link')
      const frame = page.frameLocator('iframe')
      await frame.locator('#web').click()
      await expect.poll(() => linkEvents(page)).toEqual([{ type: 'link', url: 'https://example.com/a' }])
      await expect(frame.locator('#web')).toBeVisible()
    })

    test('modifier clicks, download links and non-web links are left to the browser', async ({ page }) => {
      await open(page, page_html, 'nonce-skip')
      const frame = page.frameLocator('iframe')
      await frame.locator('#web').click({ modifiers: ['Shift'] })
      await frame.locator('#mail').click()
      // Last: the sandbox cannot save a file, so the engine may replace the frame's document with it.
      await frame.locator('#file').click()
      await page.waitForTimeout(300)
      expect(await linkEvents(page)).toEqual([])
    })

    test('links in a scripts-off preview are inert instead of navigating the frame', async ({ page }) => {
      await page.evaluate((srcdoc) => {
        const frame = document.createElement('iframe')
        frame.setAttribute('sandbox', '')
        frame.style.cssText = 'width:400px;height:300px;border:0'
        frame.srcdoc = srcdoc
        document.body.appendChild(frame)
      }, wrapArtifactPreviewHtml('<a id="web" href="https://example.com/a" style="display:block;height:100px">web</a>'))
      const frame = page.frameLocator('iframe')
      await frame.locator('#web').click({ force: true })
      await page.waitForTimeout(300)
      await expect(frame.locator('#web')).toBeVisible()
    })
  })

  test('answers unknown methods instead of leaving the host request pending', async ({ page }) => {
    const nonce = 'nonce-unknown'
    const { events, outcome } = await requestHarness(
      page,
      wrapArtifactHtml('<p>Page</p>', nonce),
      nonce,
      'page/unknown',
    )
    expect(outcome).toMatchObject({ status: 'error', error: { code: -32601 } })
    expect(events.some((event) => event.type === 'error')).toBe(false)
  })

  test('answers a malformed request with invalidRequest and keeps serving valid ones', async ({ page }) => {
    const nonce = 'nonce-malformed'
    // A raw port, to send what the connection never would: a request with an id but no method.
    const replies = await page.evaluate(
      ({ srcdoc, nonce, sessionId }) =>
        new Promise<unknown[]>((resolve, reject) => {
          const iframe = document.createElement('iframe')
          iframe.setAttribute('sandbox', 'allow-scripts')
          const timer = setTimeout(() => reject(new Error('The page did not answer')), 3000)
          const receive = (event: MessageEvent) => {
            if (event.source !== iframe.contentWindow || event.data?.artifactNonce !== nonce) {
              return
            }
            window.removeEventListener('message', receive)
            const port = event.ports[0]
            const replies: unknown[] = []
            const envelope = { jsonrpc: '2.0', protocol: 'thunderbolt-embedded-surface', sessionId }
            port.onmessage = ({ data }: MessageEvent) => {
              // Skip the guest's own requests (its ui/initialize); keep only replies to ours.
              if (data.method !== undefined || data.id === undefined) {
                return
              }
              replies.push(data)
              if (data.id === 2) {
                clearTimeout(timer)
                port.close()
                resolve(replies)
              }
            }
            port.postMessage({ ...envelope, id: 1 })
            port.postMessage({ ...envelope, id: 2, method: 'page/snapshot', params: {} })
          }
          window.addEventListener('message', receive)
          iframe.srcdoc = srcdoc
          document.body.appendChild(iframe)
        }),
      { srcdoc: wrapArtifactHtml('<p>Page</p>', nonce), nonce, sessionId },
    )
    // The guest's own ui/initialize request has no answer here (no host), so only these two replies arrive.
    expect(replies[0]).toMatchObject({ id: 1, error: { code: -32600 } })
    expect(replies[1]).toMatchObject({ id: 2, result: { text: expect.stringContaining('Page') } })
  })

  test('ignores a request that names another session', async ({ page }) => {
    const nonce = 'nonce-session'
    const result = await page.evaluate(
      ({ srcdoc, nonce, sessionId }) =>
        new Promise<{ answered: number[] }>((resolve, reject) => {
          const iframe = document.createElement('iframe')
          iframe.setAttribute('sandbox', 'allow-scripts')
          const timer = setTimeout(() => reject(new Error('The page did not answer')), 3000)
          const receive = (event: MessageEvent) => {
            if (event.source !== iframe.contentWindow || event.data?.artifactNonce !== nonce) {
              return
            }
            window.removeEventListener('message', receive)
            const port = event.ports[0]
            const answered: number[] = []
            const envelope = { jsonrpc: '2.0', protocol: 'thunderbolt-embedded-surface' }
            port.onmessage = ({ data }: MessageEvent) => {
              if (data.method === undefined && typeof data.id === 'number') {
                answered.push(data.id)
              }
              if (data.id === 3) {
                clearTimeout(timer)
                port.close()
                resolve({ answered })
              }
            }
            port.postMessage({ ...envelope, sessionId: 'previous-document', id: 2, method: 'page/snapshot' })
            port.postMessage({ ...envelope, sessionId, id: 3, method: 'page/snapshot' })
          }
          window.addEventListener('message', receive)
          iframe.srcdoc = srcdoc
          document.body.appendChild(iframe)
        }),
      { srcdoc: wrapArtifactHtml('<p>Page</p>', nonce), nonce, sessionId },
    )
    expect(result.answered).toEqual([3])
  })

  test('self-navigation revokes the channel before a replacement document can receive agent input or forge replies', async ({
    page,
  }) => {
    const nonce = 'navigation-document'
    const navigationUrl = 'https://artifact-replacement.test/page'
    const pendingImage = Promise.withResolvers<void>()
    await page.route('https://artifact-replacement.test/slow.png', async (route) => {
      await pendingImage.promise
      await route.abort()
    })
    await page.route(navigationUrl, (route) =>
      route.fulfill({
        contentType: 'text/html',
        body: `<script>
        const received = [];
        window.addEventListener('message', (event) => received.push(event.data));
        parent.postMessage({ type: 'replacement-ready' }, '*');
        // Even knowing the old nonce and session cannot replace its document-bound port.
        const duplicate = new MessageChannel();
        parent.postMessage({ type: 'artifact-connect', artifactNonce: '${nonce}' }, '*', [duplicate.port2]);
        duplicate.port1.postMessage({ jsonrpc: '2.0', protocol: 'thunderbolt-embedded-surface', sessionId: '${sessionId}', id: 7, result: 'forged' });
        parent.postMessage({ jsonrpc: '2.0', protocol: 'thunderbolt-embedded-surface', sessionId: '${sessionId}', id: 1, result: 'forged' }, '*');
        setTimeout(() => parent.postMessage({ type: 'replacement-result', received, loaded: document.readyState === 'complete' }, '*'), 100);
      </script><img src="https://artifact-replacement.test/slow.png">`,
      }),
    )
    const srcdoc = wrapArtifactHtml(
      `<script>
      window.__artifactHandlers['test/navigate'] = () => {
        setTimeout(() => { location.href = '${navigationUrl}' }, 0);
        return true;
      };
    </script>`,
      nonce,
    )
    try {
      const result = await page.evaluate(
        ({ srcdoc, nonce, sessionId }) =>
          new Promise<{
            received: unknown[]
            loaded: boolean
            closed: number
            refused: boolean
            inputStatus: string
          }>((resolve, reject) => {
            const timer = setTimeout(() => reject(new Error('Replacement document did not report its result')), 5000)
            const { frame, connection, request } = (Reflect.get(window, 'openArtifact') as OpenArtifact)({
              srcdoc,
              nonce,
              sessionId,
            })
            let closed = 0
            let inputStatus = 'unsent'
            connection.closed.addEventListener('abort', () => {
              closed++
            })
            void request('test/navigate')
            const receive = async (event: MessageEvent) => {
              if (event.source !== frame.contentWindow) {
                return
              }
              if (event.data?.type === 'replacement-ready') {
                // Whether the unload signal precedes this window message or follows it, the input must
                // never be answered by the replacement: it settles as closed, or never reaches a port.
                const outcome = await request('page/action', { type: 'type', text: 'private-input' }).catch(() => ({
                  status: 'threw',
                }))
                inputStatus = outcome.status
              }
              if (event.data?.type === 'replacement-result') {
                clearTimeout(timer)
                window.removeEventListener('message', receive)
                const refused = connection.closed.aborted
                  ? await request('page/snapshot').then((outcome) => outcome.status === 'closed')
                  : false
                connection.close()
                resolve({ ...event.data, closed, refused, inputStatus })
              }
            }
            window.addEventListener('message', receive)
          }),
        { srcdoc, nonce, sessionId },
      )
      expect(result.received).toEqual([])
      expect(result.loaded).toBe(false)
      expect(result.closed).toBe(1)
      expect(result.refused).toBe(true)
      // Never `ok`: a forged or replacement reply would settle it that way.
      expect(['closed', 'threw', 'unsent']).toContain(result.inputStatus)
    } finally {
      pendingImage.resolve()
    }
  })

  test('queues the handshake and early errors until the host starts the transferred port', async ({ page }) => {
    const nonce = 'delayed-port-start'
    const srcdoc = wrapArtifactHtml('<script>throw new Error("early failure")</script>', nonce)
    const methods = await page.evaluate(
      ({ srcdoc, nonce }) =>
        new Promise<string[]>((resolve, reject) => {
          const iframe = document.createElement('iframe')
          iframe.sandbox.add('allow-scripts')
          const timer = setTimeout(() => reject(new Error('The queued messages were lost')), 3000)
          const receive = (event: MessageEvent) => {
            if (
              event.source !== iframe.contentWindow ||
              event.data?.artifactNonce !== nonce ||
              event.data?.type !== 'artifact-connect'
            ) {
              return
            }
            window.removeEventListener('message', receive)
            const port = event.ports[0]
            const methods: string[] = []
            setTimeout(() => {
              port.onmessage = ({ data }: MessageEvent) => {
                methods.push(data.method)
                if (methods.includes('ui/initialize') && methods.includes('ui/notifications/error')) {
                  clearTimeout(timer)
                  port.close()
                  resolve(methods)
                }
              }
            }, 100)
          }
          window.addEventListener('message', receive)
          iframe.srcdoc = srcdoc
          document.body.append(iframe)
        }),
      { srcdoc, nonce },
    )
    // Port order is preserved, so the handshake is always first.
    expect(methods[0]).toBe('ui/initialize')
    expect(methods).toContain('ui/notifications/error')
  })

  for (const failure of ['throw new Error("handler failed")', 'return Promise.reject(new Error("handler failed"))']) {
    test(`reports handler failures and settles its request: ${failure}`, async ({ page }) => {
      const nonce = 'nonce-handler-failure'
      const { events, outcome } = await requestHarness(
        page,
        wrapArtifactHtml(`<script>window.__artifactHandlers['test/fail'] = function () { ${failure} }</script>`, nonce),
        nonce,
        'test/fail',
      )
      expect(events.find((event) => event.type === 'error')).toMatchObject({
        reason: 'handler',
        message: 'handler failed',
      })
      expect(outcome).toMatchObject({ status: 'error', error: { code: -32603, message: 'handler failed' } })
    })
  }

  test('updates content height when the page grows and shrinks without publishing unused DOM context', async ({
    page,
  }) => {
    const nonce = 'nonce-resize'
    const html = `<!doctype html><html><head><style>body{margin:0}</style></head><body>
      <div id="content" style="height:40px">Initial content</div>
      <script>
        setTimeout(() => { document.getElementById('content').style.height = '400px' }, 100);
        setTimeout(() => { document.getElementById('content').style.height = '70px' }, 300);
      </script>
    </body></html>`
    const events = await collectEvents(page, wrapArtifactHtml(html, nonce), nonce)
    const heights = events.flatMap((event) => (event.type === 'height' ? [event.height] : []))
    expect(Math.max(...heights)).toBeGreaterThanOrEqual(400)
    expect(heights.at(-1)).toBe(70)
    expect([...new Set(events.map((event) => event.type))].sort()).toEqual(['height', 'ready'])
  })
})
