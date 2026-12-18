/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { z } from 'zod'

import {
  createSurfaceConnection,
  defineSurfaceNotification,
  type SurfaceConnection,
} from '@/components/embedded/surface-connection'
import { espDeadlinesMs, espGuestNotifications, type EspHostContext } from '@shared/embedded-surface-protocol'

import {
  artifactNotifications,
  artifactOpenLinkParamsSchema,
  artifactRuntimeErrorParamsSchema,
  artifactSizeParamsSchema,
  type HarnessError,
} from './harness-protocol'
import { artifactDocumentChangedMessage, createArtifactTransport } from './transport'

/** The least time between two links one artifact may open. */
const openLinkIntervalMs = 1000

export type ArtifactConnectionOptions = {
  getFrameWindow: () => Window | null
  /** The render nonce that authenticates the `artifact-connect` bootstrap. */
  nonce: string
  /** The ESP session id injected into this document's bootstrap. */
  sessionId: string
  hostContext: EspHostContext
  /** The page threw, rejected a promise, or failed answering a host request. */
  onRuntimeError?: (error: HarnessError) => void
  /** The page's content height changed. Unbounded: the caller clamps. */
  onSizeChanged?: (height: number) => void
  /** The user clicked an `http(s)` link. The guest is untrusted, so the scheme is checked here. */
  onOpenLink?: (url: string) => void
}

/**
 * Opens the ESP connection to one artifact document.
 *
 * Authentication lives in the transport; this wires the artifact surface's guest to host notifications
 * onto the core connection. The connection closes with the document: on `artifact-disconnect`, on
 * `close()`, or when the handshake deadline passes.
 */
export const createArtifactConnection = ({
  getFrameWindow,
  nonce,
  sessionId,
  hostContext,
  onRuntimeError,
  onSizeChanged,
  onOpenLink,
}: ArtifactConnectionOptions): SurfaceConnection => {
  let lastLinkAt = -Infinity
  return createSurfaceConnection({
    transport: createArtifactTransport({ getFrameWindow, nonce }),
    sessionId,
    host: { name: 'Thunderbolt', capabilities: {}, context: hostContext },
    notifications: {
      [espGuestNotifications.runtimeError]: defineSurfaceNotification({
        paramsSchema: artifactRuntimeErrorParamsSchema,
        handle: ({ reason, message }) => onRuntimeError?.({ reason, message }),
      }),
      [artifactNotifications.sizeChanged]: defineSurfaceNotification({
        paramsSchema: artifactSizeParamsSchema,
        handle: ({ height }) => onSizeChanged?.(height),
      }),
      [artifactNotifications.openLink]: defineSurfaceNotification({
        paramsSchema: artifactOpenLinkParamsSchema,
        handle: ({ url }) => {
          // The guest is untrusted: a script can post this message without a click, so the host limits the rate too.
          const now = performance.now()
          if (now - lastLinkAt < openLinkIntervalMs || !URL.canParse(url) || !/^https?:$/.test(new URL(url).protocol)) {
            return
          }
          lastLinkAt = now
          onOpenLink?.(url)
        },
      }),
    },
  })
}

/**
 * Sends one page-driver request (`page/*`) to the guest.
 *
 * Resolves with the guest's result, or `null` when it answered with an error, answered nothing in time,
 * or the document went away mid-request: callers treat all three as "no answer". Rejects only when the
 * document was already gone before the request, so a caller holding a stale handle is told to observe
 * the page again.
 */
export const requestArtifactPage = async (
  connection: SurfaceConnection,
  method: string,
  params: unknown,
): Promise<unknown> => {
  if (connection.closed.aborted) {
    throw new Error(artifactDocumentChangedMessage)
  }
  // Same budget the page driver's DOM work has everywhere else.
  const outcome = await connection.request(method, params, {
    deadlineMs: espDeadlinesMs.dom,
    resultSchema: z.unknown(),
  })
  return outcome.status === 'ok' ? outcome.result : null
}
