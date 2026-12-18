/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { createHash, timingSafeEqual } from 'node:crypto'
import { mkdtempSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { type BridgeProc, forwardFrameToStdin, forwardProcessToSocket } from '../../../../cli/src/commands/bridge'
import { saveConfig } from '../../../../cli/src/config/config'
import { configPath } from '../../../../cli/src/paths'
import { defaultModelId } from '../../../../shared/defaults/models'

// The bridge used 57 MiB RSS and each idle agent used 198 MiB on a 512 MiB budget.
const maxAgents = 2
const cli = join(import.meta.dir, '../../../../cli/src/index.ts')

/** Compare fixed-size digests even when the supplied segment has the wrong length. */
const digest = (value: string) => createHash('sha256').update(value).digest()

/** Keep cleanup failures local to one session and omit user file paths from logs. */
const removeWorkspace = async (cwd: string) => {
  try {
    await rm(cwd, { recursive: true, force: true })
  } catch (error) {
    console.error(error instanceof Error && 'code' in error ? error.code : 'UNKNOWN')
  }
}

/** Serve one stdio agent in a private workspace per authorized WebSocket. */
export const startBridge = async (
  env: NodeJS.ProcessEnv,
  command = [process.execPath, '--no-env-file', cli, 'acp', 'serve'],
) => {
  const { AGENT_PATH_SECRET, ANTHROPIC_API_KEY, THUNDERBOLT_HOME, AGENT_MODEL, PORT } = env
  if (!AGENT_PATH_SECRET || !/^[A-Za-z0-9_-]{32,}$/.test(AGENT_PATH_SECRET)) {
    throw new Error('AGENT_PATH_SECRET must contain at least 32 URL-safe letters, digits, underscores or hyphens')
  }
  if (!ANTHROPIC_API_KEY?.trim() || !THUNDERBOLT_HOME?.trim()) {
    throw new Error('Set ANTHROPIC_API_KEY and THUNDERBOLT_HOME')
  }
  const home = resolve(THUNDERBOLT_HOME)
  const workspacePrefix = join(tmpdir(), 'agent-ws-')
  if (home === sep || home.startsWith(workspacePrefix) || workspacePrefix.startsWith(home + sep)) {
    throw new Error('The workspace and CLI home must be separate')
  }
  const childEnv: NodeJS.ProcessEnv = {
    PATH: env.PATH,
    HOME: env.HOME,
    THUNDERBOLT_HOME: home,
    ANTHROPIC_API_KEY,
  }
  if (env.NODE_ENV !== undefined) childEnv.NODE_ENV = env.NODE_ENV
  await saveConfig(
    {
      version: 3,
      activeProviderId: 'anthropic',
      thunderbolt: { defaultModelId },
      providers: [
        {
          id: 'anthropic',
          label: 'Anthropic',
          provider: 'anthropic',
          defaultModel: AGENT_MODEL?.trim() || 'claude-sonnet-5',
          apiKey: null,
          credentialStatus: 'not-authenticated',
        },
      ],
    },
    configPath(childEnv),
  )

  const expected = digest(AGENT_PATH_SECRET)
  const active = new Set<BridgeProc>()
  return Bun.serve<{ proc: BridgeProc | null }>({
    hostname: '0.0.0.0',
    port: Number(PORT ?? 10000),
    fetch(req, server) {
      const { pathname } = new URL(req.url)
      const upgrade = req.headers.get('upgrade')?.toLowerCase() === 'websocket'
      if (req.method !== 'GET' || req.url.includes('?')) return new Response(null, { status: 404 })
      if (!upgrade && pathname === '/health') return new Response('ok')
      const path = /^\/([^/]+)(?:\/[a-z0-9-]+)?$/.exec(pathname)
      if (!upgrade || !path || !timingSafeEqual(digest(path[1]), expected)) {
        return new Response(null, { status: 404 })
      }
      if (active.size >= maxAgents) return new Response(null, { status: 503 })
      if (server.upgrade(req, { data: { proc: null } })) return
      return new Response(null, { status: 404 })
    },
    websocket: {
      open(ws) {
        if (active.size >= maxAgents) return ws.close(1013, 'Bridge at capacity')
        const cwd = mkdtempSync(workspacePrefix)
        try {
          ws.data.proc = Bun.spawn(command, {
            cwd,
            env: childEnv,
            stdin: 'pipe',
            stdout: 'pipe',
            stderr: 'inherit',
          })
        } catch {
          console.error('Failed to spawn', command[0])
          void removeWorkspace(cwd)
          return ws.close(1011, 'Agent failed to start')
        }
        const proc = ws.data.proc
        active.add(proc)
        void proc.exited.then(() => {
          active.delete(proc)
          return removeWorkspace(cwd)
        })
        void forwardProcessToSocket(proc, ws)
      },
      message(ws, frame) {
        const { proc } = ws.data
        if (!proc || Buffer.isBuffer(frame)) return
        void forwardFrameToStdin(proc, frame, (code, reason) => ws.close(code, reason))
      },
      close(ws) {
        ws.data.proc?.kill()
      },
    },
  })
}

if (import.meta.main) {
  const server = await startBridge(process.env)
  console.log(server.port)
  process.on('SIGTERM', () => server.stop(true))
  process.on('SIGINT', () => server.stop(true))
}
