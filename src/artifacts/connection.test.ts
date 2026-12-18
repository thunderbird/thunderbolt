/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { describe, expect, it, mock } from 'bun:test'
import { espProtocolMarker } from '@shared/embedded-surface-protocol'
import { createArtifactConnection } from './connection'
import { getArtifactHostContext } from './host-context'

const openLinks = (urls: string[]) => {
  const onOpenLink = mock((_url: string) => {})
  const frameWindow = {} as Window
  const connection = createArtifactConnection({
    getFrameWindow: () => frameWindow,
    nonce: 'nonce',
    sessionId: 'session',
    hostContext: getArtifactHostContext(),
    onOpenLink,
  })
  const ports = new MessageChannel()
  window.dispatchEvent(
    new MessageEvent('message', {
      source: frameWindow,
      data: { artifactNonce: 'nonce', type: 'artifact-connect' },
      ports: [ports.port1],
    }),
  )
  const envelope = { jsonrpc: '2.0', protocol: espProtocolMarker, sessionId: 'session' }
  const deliver = (data: unknown) => ports.port1.onmessage?.(new MessageEvent('message', { data }))
  deliver({
    ...envelope,
    id: 1,
    method: 'ui/initialize',
    params: { protocolVersion: 1, surface: 'artifact', name: 'HTML artifact', capabilities: {} },
  })
  for (const url of urls) {
    deliver({ ...envelope, method: 'ui/notifications/open-link', params: { url } })
  }
  connection.close()
  ports.port2.close()
  return onOpenLink
}

describe('createArtifactConnection open-link', () => {
  it('hands a web link to the host', () => {
    const onOpenLink = openLinks(['https://example.com/a'])
    expect(onOpenLink.mock.calls.map(([url]) => url)).toEqual(['https://example.com/a'])
  })

  it('opens at most one link a second, since a script can post the message without a click', () => {
    const onOpenLink = openLinks(['https://example.com/a', 'http://example.com/b', 'https://example.com/c'])
    expect(onOpenLink.mock.calls.map(([url]) => url)).toEqual(['https://example.com/a'])
  })

  it('drops anything that is not an http(s) URL, since the guest is untrusted', () => {
    const onOpenLink = openLinks(['javascript:alert(1)', 'tauri://localhost/', 'data:text/html,x', 'not a url'])
    expect(onOpenLink).not.toHaveBeenCalled()
  })
})
