/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { afterAll, afterEach, expect, spyOn, test } from 'bun:test'
import { once } from 'node:events'
import { existsSync } from 'node:fs'
import { chmod, mkdtemp, rm } from 'node:fs/promises'
import { get } from 'node:http'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { z } from 'zod'
import { probeOrgAgent } from '@/org/agent-probe'
import { realFetch } from './real-fetch'
import { startBridge } from '../../../deploy/render/demo/agent/bridge'

const root = await mkdtemp(join(tmpdir(), 'demo-agent-'))
const home = join(root, 'home')
const secret = crypto.randomUUID()
const env = {
  NODE_ENV: 'test',
  THUNDERBOLT_HOME: relative(process.cwd(), home),
  ANTHROPIC_API_KEY: 'dummy',
  AGENT_PATH_SECRET: secret,
  PORT: '0',
}
const sockets: WebSocket[] = []

const echo = [
  process.execPath,
  '--no-env-file',
  '-e',
  `
  import { chmodSync, mkdirSync, readdirSync } from 'node:fs'
  for await (const line of console) {
    if (line === 'exit') process.exit(0)
    if (line === 'lock') {
      mkdirSync('locked/child', { recursive: true })
      chmodSync('locked', 0)
    }
    console.log(JSON.stringify({
      line, pid: process.pid, cwd: process.cwd(), files: readdirSync('.'),
      hasSecret: 'AGENT_PATH_SECRET' in process.env,
      hasKey: process.env.ANTHROPIC_API_KEY === 'dummy',
      home: process.env.THUNDERBOLT_HOME,
    }))
  }
`,
]

afterEach(() => {
  for (const socket of sockets.splice(0)) {
    socket.close()
  }
})

afterAll(() => rm(root, { recursive: true, force: true }))

/** Open a socket and wait until the bridge has accepted it. */
const connect = async (url: string) => {
  const socket = new WebSocket(url)
  sockets.push(socket)
  await once(socket, 'open')
  return socket
}

const childReply = z.object({
  line: z.string(),
  pid: z.int().positive(),
  cwd: z.string(),
  files: z.array(z.string()),
  hasSecret: z.boolean(),
  hasKey: z.boolean(),
  home: z.string(),
})

/** Read the echo process's view of its workspace and credentials. */
const inspectChild = async (socket: WebSocket, line = 'text') => {
  const reply = once(socket, 'message')
  socket.send(new TextEncoder().encode('binary'))
  socket.send(line)
  return childReply.parse(JSON.parse((await reply)[0].data))
}

/** Wait for the asynchronous workspace cleanup to finish. */
const waitForCleanup = async (done: () => boolean) => {
  const deadline = Date.now() + 2000
  while (!done() && Date.now() < deadline) {
    await Bun.sleep(10)
  }
  expect(done()).toBe(true)
}

/** Close the socket and wait for its workspace to disappear. */
const closeChild = async (socket: WebSocket, cwd: string) => {
  socket.close()
  await waitForCleanup(() => !existsSync(cwd))
}

/** Send the exact path over HTTP because Bun fetch strips duplicate leading slashes. */
const upgradeStatus = (url: string) =>
  new Promise<number | undefined>((resolve, reject) => {
    const request = get(url, {
      headers: {
        Connection: 'Upgrade',
        Upgrade: 'websocket',
        'Sec-WebSocket-Version': '13',
        'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==',
      },
    })
    request.once('error', reject)
    request.once('response', (response) => {
      response.resume()
      resolve(response.statusCode)
    })
    request.once('upgrade', (response, socket) => {
      socket.destroy()
      resolve(response.statusCode)
    })
  })

test('rejects invalid path secrets before listening', async () => {
  for (const invalid of ['x'.repeat(31), `${secret}\n`, `${secret}/`]) {
    await expect(startBridge({ ...env, AGENT_PATH_SECRET: invalid }, echo)).rejects.toThrow('AGENT_PATH_SECRET')
  }
})

test('serves health and refuses upgrades outside the two secret paths', async () => {
  using server = await startBridge(env, echo)
  const origin = `http://127.0.0.1:${server.port}`
  expect((await realFetch(`${origin}/health`)).status).toBe(200)
  expect((await realFetch(`${origin}/health`, { method: 'POST' })).status).toBe(404)
  expect((await realFetch(`${origin}/${secret}`)).status).toBe(404)
  for (const path of [
    '',
    crypto.randomUUID(),
    `${secret}/`,
    `${secret}/Ops`,
    `${secret}/a/b`,
    `${secret}?a=b`,
    `${secret}%2Fops`,
    `/${secret}`,
  ]) {
    expect(await upgradeStatus(`${origin}/${path}`)).toBe(404)
  }
})

test('forwards only text and keeps the path secret out of the child environment', async () => {
  using server = await startBridge(env, echo)
  const socket = await connect(`ws://127.0.0.1:${server.port}/${secret}`)
  const child = await inspectChild(socket)
  expect(child).toMatchObject({ line: 'text', hasSecret: false, hasKey: true, home })
  await closeChild(socket, child.cwd)
})

test('gives each connection an empty workspace and removes it on exit', async () => {
  using server = await startBridge(env, echo)
  const url = `ws://127.0.0.1:${server.port}/${secret}`
  const first = await connect(url)
  const second = await connect(`${url}/ops-copilot-2`)
  const a = await inspectChild(first)
  const b = await inspectChild(second)
  expect(a.pid).not.toBe(b.pid)
  expect(a.cwd).not.toBe(b.cwd)
  expect(a.files).toEqual([])
  expect(b.files).toEqual([])
  await closeChild(first, a.cwd)
  expect(() => process.kill(a.pid, 0)).toThrow()
  expect(await inspectChild(second)).toEqual(b)
  await closeChild(second, b.cwd)
})

test('keeps serving the other session when a workspace cannot be removed', async () => {
  using server = await startBridge(env, echo)
  const host = `127.0.0.1:${server.port}`
  const url = `ws://${host}/${secret}`
  const first = await connect(url)
  const second = await connect(url)
  const { cwd } = await inspectChild(first, 'lock')
  const log = spyOn(console, 'error').mockImplementation(() => {})
  try {
    first.close()
    await waitForCleanup(() => log.mock.calls.length > 0)
    expect(log.mock.calls).toEqual([[expect.stringMatching(/^(EACCES|ENOTEMPTY|EPERM)$/)]])
    expect((await realFetch(`http://${host}/health`)).status).toBe(200)
    const other = await inspectChild(second)
    expect(other.line).toBe('text')
    await closeChild(second, other.cwd)
  } finally {
    log.mockRestore()
    await chmod(join(cwd, 'locked'), 0o700)
    await rm(cwd, { recursive: true, force: true })
  }
})

test('an agent exit closes the socket, removes its workspace and frees both slots for use', async () => {
  using server = await startBridge(env, echo)
  const url = `ws://127.0.0.1:${server.port}/${secret}`
  const socket = await connect(url)
  const { cwd } = await inspectChild(socket)
  const closed = once(socket, 'close')
  socket.send('exit')
  expect((await closed)[0].code).toBe(1000)
  await waitForCleanup(() => !existsSync(cwd))
  const first = await connect(url)
  const second = await connect(url)
  await closeChild(first, (await inspectChild(first)).cwd)
  await closeChild(second, (await inspectChild(second)).cwd)
})

test('rejects a third agent with 503 until a slot opens', async () => {
  using server = await startBridge(env, echo)
  const host = `127.0.0.1:${server.port}`
  const url = `ws://${host}/${secret}`
  const first = await connect(url)
  const second = await connect(url)
  expect(await upgradeStatus(`http://${host}/${secret}`)).toBe(503)
  expect(await upgradeStatus(`http://${host}/wrong`)).toBe(404)
  await closeChild(first, (await inspectChild(first)).cwd)
  const third = await connect(url)
  await closeChild(second, (await inspectChild(second)).cwd)
  await closeChild(third, (await inspectChild(third)).cwd)
})

test('the real CLI completes the org probe with a dummy key and a blank model override', async () => {
  const bridge = Bun.spawn(
    [process.execPath, '--no-env-file', join(import.meta.dir, '../../../deploy/render/demo/agent/bridge.ts')],
    {
      cwd: root,
      env: { ...env, TMPDIR: root, THUNDERBOLT_HOME: 'home', AGENT_MODEL: '  ' },
      stdout: 'pipe',
      stderr: 'inherit',
    },
  )
  try {
    const { value } = await bridge.stdout.getReader().read()
    const port = Number(new TextDecoder().decode(value))
    expect(port).toBeGreaterThan(0)
    const result = await probeOrgAgent(`ws://127.0.0.1:${port}/${secret}/ops-copilot`)
    expect(result).toMatchObject({ protocolVersion: 1, agentInfo: { name: 'thunderbolt' } })
    const config = await Bun.file(join(home, 'config.json')).json()
    expect(config).toMatchObject({
      version: 3,
      activeProviderId: 'anthropic',
      providers: [
        { provider: 'anthropic', defaultModel: 'claude-sonnet-5', apiKey: null, credentialStatus: 'not-authenticated' },
      ],
    })
  } finally {
    bridge.kill()
    await bridge.exited
  }
}, 30_000)
