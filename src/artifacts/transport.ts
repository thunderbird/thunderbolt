/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { SurfaceTransport } from '@/components/embedded/surface-connection'
import { isRecord } from '@shared/lib/is-record'

import { artifactTransportMessages } from './harness-protocol'

/** Thrown by `send` once the document this transport was bound to is gone. */
export const artifactDocumentChangedMessage = 'The page document changed. Observe it again.'

/**
 * The ESP transport for a sandboxed artifact iframe: one document-owned MessageChannel port.
 *
 * **This is where the peer is authenticated.** The guest transfers one port in an `artifact-connect`
 * message, and the transport binds it only when the sender is the frame's current window, the render
 * nonce matches, and exactly one port came with it. A duplicate bootstrap closes its ports and never
 * replaces the bound one. After that the port is the credential: it belongs to the document that
 * created it, so a replacement document cannot receive requests or forge replies, and nothing is ever
 * sent to the frame's WindowProxy, which survives navigation. Everything read off the port is handed
 * to the connection unparsed; the connection checks the ESP session id.
 *
 * The transport closes when the guest posts `artifact-disconnect` as it unloads (a MessagePort cannot
 * report that itself), or when the connection unsubscribes.
 */
export const createArtifactTransport = ({
  getFrameWindow,
  nonce,
}: {
  getFrameWindow: () => Window | null
  nonce: string
}): SurfaceTransport => {
  let port: MessagePort | undefined
  let closed = false

  return {
    send: (message) => {
      if (closed || !port) {
        throw new Error(artifactDocumentChangedMessage)
      }
      port.postMessage(message)
    },
    subscribe: (listener) => {
      const close = () => {
        if (closed) {
          return
        }
        closed = true
        window.removeEventListener('message', bootstrap)
        if (port) {
          port.onmessage = null
          port.close()
        }
      }
      const bootstrap = (event: MessageEvent) => {
        const frameWindow = getFrameWindow()
        if (
          !frameWindow ||
          event.source !== frameWindow ||
          !isRecord(event.data) ||
          event.data.type !== artifactTransportMessages.connect ||
          event.data.artifactNonce !== nonce
        ) {
          return
        }
        if (closed || port || event.ports.length !== 1) {
          event.ports.forEach((duplicate) => duplicate.close())
          return
        }
        port = event.ports[0]
        port.onmessage = (reply: MessageEvent) => {
          if (closed) {
            return
          }
          if (isRecord(reply.data) && reply.data.type === artifactTransportMessages.disconnect) {
            close()
            listener.onClose()
            return
          }
          listener.onMessage(reply.data)
        }
      }
      window.addEventListener('message', bootstrap)
      return close
    },
  }
}
