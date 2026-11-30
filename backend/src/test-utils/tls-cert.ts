/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/**
 * A throwaway self-signed certificate valid only for `hostname`, generated with openssl at test time
 * so no private key is committed (same approach as e2e/saml-test-certs.ts). Call it in a hook, not at
 * collection time, so a missing openssl fails only the tests that need it.
 */
export const generateTestCert = (hostname: string) => {
  const dir = mkdtempSync(join(tmpdir(), 'pinned-tls-'))
  const keyPath = join(dir, 'key.pem')
  const certPath = join(dir, 'cert.pem')
  try {
    execFileSync(
      'openssl',
      ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', `/CN=${hostname}`].concat([
        '-addext',
        `subjectAltName=DNS:${hostname}`,
        '-keyout',
        keyPath,
        '-out',
        certPath,
      ]),
      { stdio: 'pipe' },
    )
    return { key: readFileSync(keyPath, 'utf-8'), cert: readFileSync(certPath, 'utf-8') }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}
