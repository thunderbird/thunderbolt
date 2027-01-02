/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { createServer, request, type Server } from 'node:http'
import { Transform } from 'node:stream'
import { setTimeout } from 'node:timers/promises'

export type SyncProxy = {
  url: string
  /** Response body bytes forwarded to the client so far. */
  bytes: () => number
  /** When the priority-1 partial checkpoint was forwarded to the client, or 0 if it has not been. */
  priorityOneAt: () => number
  close: () => Promise<void>
}

// The stream is BSON: a `partial_checkpoint_complete` document whose int32 `priority` field is 1.
const partialCheckpoint = 'partial_checkpoint_complete'
const priorityOneField = 'priority\0\u0001\0\0\0'

/** Whether `text` holds a partial checkpoint whose priority is 1. */
const hasPriorityOneCheckpoint = (text: string): boolean => {
  const start = text.indexOf(partialCheckpoint)
  return start >= 0 && text.slice(start, start + 80).includes(priorityOneField)
}

/** Passes chunks through, holding each back long enough to stay under the rate, and counts a chunk once it is let go. */
const meter = (onBytes: (size: number, chunk: Buffer) => void, bytesPerSecond?: number) =>
  new Transform({
    transform: (chunk: Buffer, _encoding, done) => {
      const release = () => {
        onBytes(chunk.length, chunk)
        done(null, chunk)
      }
      if (!bytesPerSecond) {
        return release()
      }
      setTimeout((chunk.length / bytesPerSecond) * 1000).then(release, done)
    },
  })

/**
 * Starts a forwarding proxy in front of the PowerSync service. A device whose token response points at it streams
 * through the meter, so a spec can count and slow what the device downloads. Requests are sent upstream uncompressed
 * so the count is the payload size.
 */
export const startSyncProxy = async (options: { target: string; bytesPerSecond?: number }): Promise<SyncProxy> => {
  const target = new URL(options.target)
  let total = 0
  const priorityOne = { at: 0, tail: '' }

  const server: Server = createServer((req, res) => {
    const upstream = request(
      {
        host: target.hostname,
        port: target.port,
        method: req.method,
        path: req.url,
        headers: { ...req.headers, host: target.host, 'accept-encoding': 'identity' },
      },
      (upstreamRes) => {
        const { 'content-encoding': _encoding, 'content-length': _length, ...headers } = upstreamRes.headers
        res.writeHead(upstreamRes.statusCode ?? 502, headers)
        const metered = meter((size, chunk) => {
          total += size
          if (priorityOne.at === 0) {
            // Keep the end of the last chunk so a marker split across two is still found.
            const text = priorityOne.tail + chunk.toString('latin1')
            priorityOne.tail = text.slice(-120)
            priorityOne.at = hasPriorityOneCheckpoint(text) ? Date.now() : 0
          }
        }, options.bytesPerSecond)
        upstreamRes.pipe(metered).pipe(res)
        // pipe forwards no errors: a stream that dies mid-way must not leave the client holding a silent connection.
        upstreamRes.on('error', () => res.destroy())
        metered.on('error', () => res.destroy())
        res.on('close', () => upstreamRes.destroy())
      },
    )
    upstream.on('error', () => res.destroy())
    req.on('error', () => upstream.destroy())
    res.on('error', () => upstream.destroy())
    res.on('close', () => upstream.destroy())
    req.pipe(upstream)
  })

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  const port = typeof address === 'object' && address ? address.port : 0

  return {
    url: `http://127.0.0.1:${port}`,
    bytes: () => total,
    priorityOneAt: () => priorityOne.at,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections()
        server.close(() => resolve())
      }),
  }
}
