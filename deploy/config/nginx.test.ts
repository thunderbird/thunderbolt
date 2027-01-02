/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { fetch } from 'bun'
import { chmodSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { exaRelayEndpoints } from '../../shared/exa-relay'
import { docker, startNginx } from './nginx-container'

const fixtureDir = mkdtempSync(join(tmpdir(), 'thunderbolt-nginx-'))
const backendDir = mkdtempSync(join(tmpdir(), 'thunderbolt-nginx-backend-'))
const containerName = `thunderbolt-nginx-test-${process.pid}`
const backendName = `${containerName}-backend`
let origin: string

/** A stand-in backend that answers every request with the headers the frontend's nginx sent it. */
const echoBackendConfig = `server {
    listen 8080;
    location / {
        default_type text/plain;
        return 200 "upgrade=$http_upgrade connection=$http_connection host=$http_x_forwarded_host proto=$http_x_forwarded_proto";
    }
}
`

beforeAll(async () => {
  // nginx runs as a different UID on Linux; mkdtemp defaults to owner-only access.
  chmodSync(fixtureDir, 0o755)
  mkdirSync(join(fixtureDir, 'assets'))
  writeFileSync(join(fixtureDir, 'index.html'), '<!doctype html><title>Current build</title>')
  writeFileSync(join(fixtureDir, 'assets', 'entry-current.js'), 'console.log("current")')
  writeFileSync(join(fixtureDir, 'assets', 'entry-current.js.map'), '{}')
  writeFileSync(join(fixtureDir, 'assets', 'pdf.worker-current.mjs'), 'self.onmessage = () => {}')
  mkdirSync(join(fixtureDir, 'pdfjs', 'cmaps'), { recursive: true })
  writeFileSync(join(fixtureDir, 'pdfjs', 'cmaps', 'Current.bcmap'), 'cmap')
  chmodSync(backendDir, 0o755)
  writeFileSync(join(backendDir, 'default.conf'), echoBackendConfig)
  await startNginx(backendName, ['--volume', `${join(backendDir, 'default.conf')}:/etc/nginx/conf.d/default.conf:ro`])
  // An address on Docker's default network, not a name: the frontend's resolver is unreachable on purpose,
  // and a network of our own would swap it for Docker's embedded DNS.
  const backendIp = docker(
    'inspect',
    '--format',
    '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}',
    backendName,
  )
  origin = await startNginx(containerName, [
    '--env',
    `THUNDERBOLT_BACKEND_HOST=${backendIp}`,
    '--env',
    'THUNDERBOLT_BACKEND_PORT=8080',
    '--volume',
    `${fixtureDir}:/usr/share/nginx/html:ro`,
    '--volume',
    `${import.meta.dir}/nginx.conf.template:/etc/nginx/templates/default.conf.template:ro`,
    '--volume',
    `${import.meta.dir}/security-headers.conf:/etc/nginx/snippets/security-headers.conf:ro`,
  ])
}, 30_000)

afterAll(() => {
  try {
    docker('rm', '--force', containerName, backendName)
  } finally {
    rmSync(fixtureDir, { recursive: true, force: true })
    rmSync(backendDir, { recursive: true, force: true })
  }
})

describe('deployed frontend caching', () => {
  test('a missing chunk is a non-cacheable 404, then becomes available', async () => {
    const response = await fetch(`${origin}/assets/entry-next.js`)
    expect(response.status).toBe(404)
    expect(response.headers.get('cache-control')).toBe('no-store')
    expect(response.headers.get('cross-origin-embedder-policy')).toBe('credentialless')
    expect(await response.text()).not.toContain('Current build')

    writeFileSync(join(fixtureDir, 'assets', 'entry-next.js'), 'console.log("next")')
    const available = await fetch(`${origin}/assets/entry-next.js`)
    expect(available.status).toBe(200)
    expect(available.headers.get('cache-control')).toContain('immutable')
  })

  test('successful hashed assets and conditional responses retain long caching', async () => {
    const response = await fetch(`${origin}/assets/entry-current.js`)
    expect(response.status).toBe(200)
    expect(response.headers.get('cache-control')).toContain('max-age=31536000')
    expect(response.headers.get('cache-control')).toContain('immutable')
    const etag = response.headers.get('etag')
    expect(etag).not.toBeNull()
    const cached = await fetch(`${origin}/assets/entry-current.js`, {
      headers: { 'If-None-Match': etag! },
    })
    expect(cached.status).toBe(304)
    expect(cached.headers.get('cache-control')).toContain('immutable')
  })

  test.each(['/', '/index.html', '/chats/new'])('revalidates the app shell at %s', async (path) => {
    const response = await fetch(`${origin}${path}`)
    expect(response.status).toBe(200)
    expect(response.headers.get('cache-control')).toBe('no-cache')
    expect(response.headers.get('cross-origin-opener-policy')).toBe('same-origin')
    expect(await response.text()).toContain('Current build')
  })

  test('serves .mjs assets as JavaScript, which a module worker needs, with the usual caching', async () => {
    const response = await fetch(`${origin}/assets/pdf.worker-current.mjs`)
    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toContain('javascript')
    expect(response.headers.get('cache-control')).toContain('immutable')
    expect(response.headers.get('cross-origin-embedder-policy')).toBe('credentialless')
  })

  test('serves a pdf.js support file, and answers 404 rather than the app shell for a missing one', async () => {
    const present = await fetch(`${origin}/pdfjs/cmaps/Current.bcmap`)
    expect(present.status).toBe(200)
    expect(await present.text()).toBe('cmap')

    const missing = await fetch(`${origin}/pdfjs/cmaps/Missing.bcmap`)
    expect(missing.status).toBe(404)
    expect(missing.headers.get('cross-origin-embedder-policy')).toBe('credentialless')
    expect(await missing.text()).not.toContain('Current build')
  })

  test('source maps remain blocked even when present on disk', async () => {
    const response = await fetch(`${origin}/assets/entry-current.js.map`)
    expect(response.status).toBe(404)
  })
})

describe('encrypted search relay', () => {
  test('uses the container DNS resolver rather than Docker-specific loopback DNS', () => {
    const config = docker('exec', containerName, 'cat', '/etc/nginx/conf.d/default.conf')
    expect(config).toContain('resolver 192.0.2.53 valid=60s;')
    expect(config).toContain('resolver 192.0.2.53 valid=10s;')
    expect(config).not.toContain('127.0.0.11')
    expect(config).not.toContain('${NGINX_LOCAL_RESOLVERS}')
  })

  test('blocks unsupported methods, missing credentials and plaintext requests', async () => {
    const url = `${origin}/_tinfoil/search`
    expect((await fetch(url, { method: 'PUT' })).status).toBe(405)
    expect((await fetch(url, { method: 'POST' })).status).toBe(401)
    expect((await fetch(url, { method: 'POST', headers: { authorization: 'Bearer fake' }, body: '{}' })).status).toBe(
      400,
    )
    expect(
      (
        await fetch(url, {
          method: 'POST',
          headers: { authorization: 'Bearer fake', 'sec-fetch-site': 'cross-site' },
          body: '{}',
        })
      ).status,
    ).toBe(403)
  })
})

describe('Exa browser relay', () => {
  test('only maps the same fixed endpoints as the client and development relay', () => {
    const config = docker('exec', containerName, 'cat', '/etc/nginx/conf.d/default.conf')
    for (const [path, endpoint] of Object.entries(exaRelayEndpoints)) {
      expect(config).toContain(`${path} ${endpoint.url};`)
    }
    expect(config).toContain('proxy_ssl_verify on;')
    expect(config).toContain('proxy_pass_request_headers off;')
  })
  test('rejects unknown paths, wrong methods and cross-site callers before contacting Exa', async () => {
    expect((await fetch(`${origin}/_exa/unknown`)).status).toBe(404)
    expect((await fetch(`${origin}/_exa/register`)).status).toBe(405)
    expect(
      (await fetch(`${origin}/_exa/token`, { method: 'POST', headers: { 'sec-fetch-site': 'cross-site' } })).status,
    ).toBe(403)
  })
})

describe('backend API', () => {
  const backendSaw = async (path: string, headers: Record<string, string> = {}) =>
    (await fetch(`${origin}${path}`, { headers })).text()
  const upgrade = { upgrade: 'websocket', connection: 'Upgrade' }

  test("forwards a WebSocket upgrade only on the backend's WebSocket endpoints", async () => {
    for (const path of ['/v1/proxy/ws', '/v1/haystack/ws', '/v1/org/agents/ws']) {
      expect(await backendSaw(path, upgrade)).toContain('upgrade=websocket connection=upgrade ')
    }
    expect(await backendSaw('/v1/config', upgrade)).toContain('upgrade= connection= ')
  })

  test('passes on the public host, and the scheme a TLS proxy in front reports', async () => {
    expect(await backendSaw('/v1/config')).toContain(`host=${new URL(origin).host} proto=http`)
    expect(await backendSaw('/v1/config', { 'x-forwarded-proto': 'https' })).toContain('proto=https')
  })

  test("keeps an idle WebSocket open past the backend's first ping", () => {
    const config = docker('exec', containerName, 'cat', '/etc/nginx/conf.d/default.conf')
    expect(config).toContain('proxy_read_timeout 150s;')
  })
})
