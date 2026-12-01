/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import pino from 'pino'

/**
 * A Pino logger that keeps every line it writes, in the calling thread. The app's own logger writes
 * through a `pino-pretty` worker in development and tests, which no spy on stdout can see.
 */
export const createCapturingLogger = () => {
  const lines: Record<string, unknown>[] = []
  const logger = pino(
    { level: 'debug' },
    {
      write: (line: string) => {
        lines.push(JSON.parse(line) as Record<string, unknown>)
      },
    },
  )
  return { logger, lines }
}
