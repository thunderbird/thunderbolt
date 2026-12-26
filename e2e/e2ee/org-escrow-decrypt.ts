/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { databaseUrl } from './db'
import { testOrgEscrowPrivateKey } from './org-escrow-key'

const execFileAsync = promisify(execFile)

/**
 * Run the offline operator decrypt tool for one cell and return its trimmed
 * stdout (the plaintext). Secrets go through the environment — the tool takes
 * none on argv, where `ps` would expose them. On failure the rejection's
 * message carries the tool's stderr, so specs can match the reason.
 */
export const runEscrowDecrypt = async ({
  userId,
  table,
  column,
  rowId,
  privateKey = testOrgEscrowPrivateKey,
}: {
  userId: string
  table: string
  column: string
  rowId: string
  privateKey?: string
}): Promise<string> => {
  const { stdout } = await execFileAsync(
    'bun',
    ['scripts/org-escrow-decrypt.ts', '--user-id', userId, '--table', table, '--column', column, '--row-id', rowId],
    { env: { ...process.env, DATABASE_URL: databaseUrl, ORG_ESCROW_PRIVATE_KEY: privateKey } },
  )
  return stdout.trim()
}

/** What the decrypt tool reports when the envelope's GCM tag refuses the key or user id. */
export const escrowMismatchPattern = /private key does not match the escrow envelope/
