/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { expect, test } from './test'
import { installArtifactChannel } from './artifact-channel-fixture'
import { readFileSync } from 'node:fs'
import { wrapArtifactHtml as wrapWithDrivers } from '../src/artifacts/harness-protocol'

// Use the exact same fixed driver bytes that Vite supplies through ?raw in the app.
const driverSource = [
  new URL('../src/browser/page-driver.js', import.meta.url),
  new URL('../src/pages/iframe-page-driver.js', import.meta.url),
]
  .map((url) => readFileSync(url, 'utf8'))
  .join('\n')
const wrapArtifactHtml = (html: string, nonce: string) => wrapWithDrivers(html, nonce, driverSource)

/**
 * Real-browser coverage for the artifact harness — the runtime path happy-dom
 * cannot exercise: actual script execution inside a sandboxed iframe, the
 * JSON-RPC ready/error/height notifications, and the offline CSP truly enforcing
 * in-engine. We drive exactly what the app renders (`wrapArtifactHtml` output in
 * a `sandbox="allow-scripts"` iframe, never `allow-same-origin`) and collect the
 * harness messages the parent would receive.
 */
type HarnessMessage = {
  type: string
  height?: number
  reason?: string
  detail?: string
  id?: number
  result?: unknown
  error?: { code: number; message: string }
}

const collectHarnessMessages = (
  page: import('@playwright/test').Page,
  srcdoc: string,
  nonce: string,
  settleMs = 700,
): Promise<HarnessMessage[]> =>
  page.evaluate(
    ({ srcdoc, nonce, settleMs }) =>
      new Promise<HarnessMessage[]>((resolve) => {
        const messages: HarnessMessage[] = []
        const iframe = document.createElement('iframe')
        iframe.setAttribute('sandbox', 'allow-scripts') // must never include allow-same-origin
        const { bindArtifactChannel } = Reflect.get(
          window,
          'artifactChannel',
        ) as typeof import('../src/artifacts/channel')
        const channel = bindArtifactChannel({
          getFrameWindow: () => iframe.contentWindow,
          nonce,
          onMessage: (data) => messages.push(data),
        })
        iframe.srcdoc = srcdoc
        document.body.appendChild(iframe)
        // Enough time to load, run the sync path, and surface any async error.
        setTimeout(() => {
          channel.close()
          resolve(messages)
        }, settleMs)
      }),
    { srcdoc, nonce, settleMs },
  )

/** Exercise the same generic request bridge used by native and sandboxed page tools. */
const requestHarness = (
  page: import('@playwright/test').Page,
  srcdoc: string,
  nonce: string,
  method: string,
  params: unknown = {},
): Promise<HarnessMessage[]> =>
  page.evaluate(
    ({ srcdoc, nonce, method, params }) =>
      new Promise<HarnessMessage[]>((resolve, reject) => {
        const messages: HarnessMessage[] = []
        const iframe = document.createElement('iframe')
        iframe.setAttribute('sandbox', 'allow-scripts')
        iframe.style.cssText = 'width:400px;height:400px;border:0'
        const timer = setTimeout(() => reject(new Error('The page did not answer its request')), 2000)
        const { bindArtifactChannel } = Reflect.get(
          window,
          'artifactChannel',
        ) as typeof import('../src/artifacts/channel')
        const channel = bindArtifactChannel({
          getFrameWindow: () => iframe.contentWindow,
          nonce,
          onMessage: (data) => {
            messages.push(data)
            if (data.type === 'ready') {
              iframe.getBoundingClientRect()
              channel.send({ jsonrpc: '2.0', id: 1, method, params })
            }
            if ((data.type === 'reply' || data.type === 'reply-error') && data.id === 1) {
              clearTimeout(timer)
              channel.close()
              resolve(messages)
            }
          },
        })
        iframe.srcdoc = srcdoc
        document.body.appendChild(iframe)
      }),
    { srcdoc, nonce, method, params },
  )

test.describe('artifact harness (real browser)', () => {
  test.beforeEach(async ({ page }) => {
    // Give the host a site, as in the app, before it creates the opaque sandboxed iframe.
    const hostUrl = 'https://artifact-host.test/'
    await page.route(hostUrl, (route) => route.fulfill({ contentType: 'text/html', body: '<!doctype html>' }))
    await page.goto(hostUrl)
    await installArtifactChannel(page)
  })

  test('a valid page reports ready and a content height, with no error', async ({ page }) => {
    const nonce = 'nonce-valid'
    const messages = await collectHarnessMessages(
      page,
      wrapArtifactHtml('<div style="height:180px">ok</div>', nonce),
      nonce,
    )
    const types = messages.map((m) => m.type)
    expect(types).toContain('ready')
    expect(types).not.toContain('error')
    // Chrome can report zero before the first layout; the host consumes the latest height.
    const height = messages.findLast((m) => m.type === 'height')
    expect(height?.height ?? 0).toBeGreaterThan(0)
  })

  test('an uncaught exception is reported as an error', async ({ page }) => {
    const nonce = 'nonce-throw'
    const messages = await collectHarnessMessages(
      page,
      wrapArtifactHtml('<script>throw new Error("boom-xyz")</script>', nonce),
      nonce,
    )
    const error = messages.find((m) => m.type === 'error')
    expect(error?.reason).toBe('exception')
    expect(error?.detail?.trim()).toBeTruthy()
  })

  test('an unhandled promise rejection is reported as an error', async ({ page }) => {
    const nonce = 'nonce-reject'
    const messages = await collectHarnessMessages(
      page,
      wrapArtifactHtml('<script>Promise.reject(new Error("nope-abc"))</script>', nonce),
      nonce,
    )
    const error = messages.find((m) => m.type === 'error')
    expect(error?.reason).toBe('unhandled-rejection')
    expect(error?.detail ?? '').toContain('nope-abc')
    expect(error?.detail ?? '').toMatch(/:\d+:\d+/)
    expect(error?.detail?.match(/nope-abc/g)).toHaveLength(1)
  })

  test('a rejection keeps its message when the stack has only a location', async ({ page }) => {
    const nonce = 'nonce-reject-location'
    const messages = await collectHarnessMessages(
      page,
      wrapArtifactHtml(
        '<script>Promise.reject({ message: "nope-webkit", stack: "at artifact.js:12:34" })</script>',
        nonce,
      ),
      nonce,
    )
    const error = messages.find((m) => m.type === 'error')
    expect(error?.reason).toBe('unhandled-rejection')
    expect(error?.detail).toContain('nope-webkit')
    expect(error?.detail).toContain('artifact.js:12:34')
  })

  test('a blocked/failed subresource does not fail the page (still ready, no error)', async ({ page }) => {
    const nonce = 'nonce-img'
    const messages = await collectHarnessMessages(
      page,
      // The external image is blocked by img-src (data:/blob: only); a failed subresource must not fail the page.
      wrapArtifactHtml('<img src="https://example.com/nope.png"><div>ok</div>', nonce),
      nonce,
    )
    const types = messages.map((m) => m.type)
    expect(types).toContain('ready')
    expect(types).not.toContain('error')
  })

  test('routes page snapshots through the correlated generic request bridge', async ({ page }) => {
    const nonce = 'nonce-snapshot'
    const messages = await requestHarness(
      page,
      wrapArtifactHtml('<h1>Shopping list</h1><button>Add milk</button>', nonce),
      nonce,
      'page/snapshot',
    )
    expect(messages.find((message) => message.type === 'reply')?.result).toMatchObject({
      text: expect.stringContaining('Shopping list'),
      elements: expect.arrayContaining([expect.objectContaining({ role: 'button', name: 'Add milk' })]),
    })
    expect(messages.some((message) => message.type === 'error')).toBe(false)
  })

  test('answers unknown methods instead of leaving the host request pending', async ({ page }) => {
    const nonce = 'nonce-unknown'
    const messages = await requestHarness(page, wrapArtifactHtml('<p>Page</p>', nonce), nonce, 'page/unknown')
    expect(messages.find((message) => message.type === 'reply-error')).toMatchObject({
      id: 1,
      error: { code: -32601 },
    })
    expect(messages.some((message) => message.type === 'error')).toBe(false)
  })

  test('answers a malformed request with -32600 and keeps serving valid ones', async ({ page }) => {
    const nonce = 'nonce-malformed'
    const messages = await page.evaluate(
      ({ srcdoc, nonce }) =>
        new Promise<HarnessMessage[]>((resolve, reject) => {
          const messages: HarnessMessage[] = []
          const iframe = document.createElement('iframe')
          iframe.setAttribute('sandbox', 'allow-scripts')
          const timer = setTimeout(() => reject(new Error('The page did not answer')), 2000)
          const { bindArtifactChannel } = Reflect.get(
            window,
            'artifactChannel',
          ) as typeof import('../src/artifacts/channel')
          const channel = bindArtifactChannel({
            getFrameWindow: () => iframe.contentWindow,
            nonce,
            onMessage: (data) => {
              messages.push(data)
              if (data.type === 'ready') {
                // Not a valid request: no method. The guest must still answer with the id it can read.
                channel.send({ jsonrpc: '2.0', id: 1 } as never)
                channel.send({ jsonrpc: '2.0', id: 2, method: 'page/snapshot', params: {} })
              }
              if (data.type === 'reply' && data.id === 2) {
                clearTimeout(timer)
                channel.close()
                resolve(messages)
              }
            },
          })
          iframe.srcdoc = srcdoc
          document.body.appendChild(iframe)
        }),
      { srcdoc: wrapArtifactHtml('<p>Page</p>', nonce), nonce },
    )
    expect(messages.find((message) => message.type === 'reply-error')).toMatchObject({
      id: 1,
      error: { code: -32600 },
    })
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
        // Even knowing the old nonce cannot replace its document-bound port.
        const duplicate = new MessageChannel();
        parent.postMessage({ type: 'artifact-connect', artifactNonce: '${nonce}' }, '*', [duplicate.port2]);
        parent.postMessage({ jsonrpc: '2.0', id: 2, result: 'forged' }, '*');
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
        ({ srcdoc, nonce }) =>
          new Promise<{
            received: unknown[]
            loaded: boolean
            closed: number
            refused: boolean
            forged: boolean
          }>((resolve, reject) => {
            const { bindArtifactChannel } = Reflect.get(
              window,
              'artifactChannel',
            ) as typeof import('../src/artifacts/channel')
            const frame = document.createElement('iframe')
            frame.sandbox.add('allow-scripts')
            let closed = 0
            let refused = false
            let forged = false
            const timer = setTimeout(() => reject(new Error('Replacement document did not report its result')), 5000)
            const channel = bindArtifactChannel({
              getFrameWindow: () => frame.contentWindow,
              nonce,
              onClose: () => {
                closed++
              },
              onMessage: (data) => {
                if (data.type === 'ready') {
                  channel.send({ jsonrpc: '2.0', id: 1, method: 'test/navigate', params: {} })
                }
                if (data.type === 'reply' && data.id === 2) {
                  forged = true
                }
              },
            })
            const receive = (event: MessageEvent) => {
              if (event.source !== frame.contentWindow) {
                return
              }
              if (event.data?.type === 'replacement-ready') {
                try {
                  channel.send({
                    jsonrpc: '2.0',
                    id: 2,
                    method: 'page/action',
                    params: { type: 'type', text: 'private-input' },
                  })
                } catch {
                  // The unload signal can precede this window message. Either
                  // ordering must keep the input away from the replacement.
                }
              }
              if (event.data?.type === 'replacement-result') {
                clearTimeout(timer)
                window.removeEventListener('message', receive)
                try {
                  channel.send({ jsonrpc: '2.0', id: 3, method: 'page/snapshot', params: {} })
                } catch {
                  refused = true
                }
                const result = { ...event.data, closed, refused, forged }
                channel.close()
                resolve(result)
              }
            }
            window.addEventListener('message', receive)
            frame.srcdoc = srcdoc
            document.body.append(frame)
          }),
        { srcdoc, nonce },
      )
      expect(result.received).toEqual([])
      expect(result.loaded).toBe(false)
      expect(result.closed).toBe(1)
      expect(result.refused).toBe(true)
      expect(result.forged).toBe(false)
    } finally {
      pendingImage.resolve()
    }
  })

  test('queues early ready and errors until the host starts the transferred port', async ({ page }) => {
    const nonce = 'delayed-port-start'
    const srcdoc = wrapArtifactHtml('<script>throw new Error("early failure")</script>', nonce)
    const types = await page.evaluate(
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
            const types: string[] = []
            setTimeout(() => {
              port.onmessage = ({ data }: MessageEvent) => {
                types.push(data.method)
                if (types.includes('esp/ready') && types.includes('esp/error')) {
                  clearTimeout(timer)
                  port.close()
                  resolve(types)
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
    expect(types).toContain('esp/ready')
    expect(types).toContain('esp/error')
  })

  for (const failure of ['throw new Error("handler failed")', 'return Promise.reject(new Error("handler failed"))']) {
    test(`reports handler failures and settles its request: ${failure}`, async ({ page }) => {
      const nonce = 'nonce-handler-failure'
      const messages = await requestHarness(
        page,
        wrapArtifactHtml(`<script>window.__artifactHandlers['test/fail'] = function () { ${failure} }</script>`, nonce),
        nonce,
        'test/fail',
      )
      expect(messages.find((message) => message.type === 'error')).toMatchObject({
        reason: 'handler',
        detail: 'handler failed',
      })
      expect(messages.find((message) => message.type === 'reply-error')).toMatchObject({
        id: 1,
        error: { code: -32603, message: 'handler failed' },
      })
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
    const messages = await collectHarnessMessages(page, wrapArtifactHtml(html, nonce), nonce)
    const heights = messages.filter((message) => message.type === 'height').map((message) => message.height!)
    expect(Math.max(...heights)).toBeGreaterThanOrEqual(400)
    expect(heights.at(-1)).toBe(70)
    expect([...new Set(messages.map((message) => message.type))].sort()).toEqual(['height', 'ready'])
  })
})
