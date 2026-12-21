/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { realpath } from 'node:fs/promises'
import { homedir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import type { AgentTool } from '@earendil-works/pi-agent-core'
import { authConfigPath, databaseDir, keyStorePath, syncStatePath, thunderboltHomeDir } from '../paths.ts'

const fileToolNames = new Set(['read', 'write', 'edit'])

const refusal = (path: string): string =>
  `refused: ${path} holds Thunderbolt sign-in or encryption secrets and is not available to the agent`

/** Resolves a path through symlinks; a path that does not exist yet keeps its missing tail under its nearest real ancestor. */
const realPathOrAncestor = async (path: string): Promise<string> => {
  try {
    return await realpath(path)
  } catch (error) {
    const code = error instanceof Error && 'code' in error ? error.code : undefined
    if ((code !== 'ENOENT' && code !== 'ENOTDIR') || dirname(path) === path) throw error
    return join(await realPathOrAncestor(dirname(path)), basename(path))
  }
}

/** Reads a path argument the way pi's file tools do: unicode spaces, `@` prefix, `~`, `file://` URLs, relative to cwd. */
const toolPath = (cwd: string, input: string): string => {
  const spaced = input.replace(/[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g, ' ')
  const stripped = spaced.startsWith('@') ? spaced.slice(1) : spaced
  const expanded = stripped === '~' || stripped.startsWith('~/') ? join(homedir(), stripped.slice(1)) : stripped
  return resolve(cwd, /^file:\/\//.test(expanded) ? fileURLToPath(expanded) : expanded)
}

/**
 * Wraps the read, write and edit tools so they refuse the CLI's sign-in file, key file (with its lock and
 * temp files) and local database under the Thunderbolt home. Paths are compared after symlink resolution on
 * both sides, so links, `..` and a symlinked home do not get around it. The tool is then called with the
 * absolute real path that was checked, so it cannot read the argument differently from the guard. The bash
 * tool is not covered.
 *
 * @param tools - the tools to wrap; others pass through
 * @param cwd - base for relative paths the tools receive
 * @param home - the Thunderbolt home to protect
 */
export const guardSecretPaths = (tools: AgentTool[], cwd: string, home: string = thunderboltHomeDir()): AgentTool[] => {
  const env = { THUNDERBOLT_HOME: home }
  const secretFiles = [authConfigPath(env), keyStorePath(env), syncStatePath(env)].map((path) =>
    basename(path).toLowerCase(),
  )
  const databaseName = basename(databaseDir(home)).toLowerCase()

  const isProtected = (realHome: string, target: string): boolean => {
    const rel = relative(realHome, target)
    if (rel === '' || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return false
    const first = rel.split(sep)[0]!.toLowerCase()
    return first === databaseName || secretFiles.some((name) => first.startsWith(name) || first.startsWith(`.${name}`))
  }

  return tools.map((tool) =>
    fileToolNames.has(tool.name)
      ? {
          ...tool,
          execute: async (toolCallId, params, signal, onUpdate) => {
            const path = (params as { path?: unknown }).path
            if (typeof path !== 'string') return tool.execute(toolCallId, params, signal, onUpdate)
            const [realHome, target] = await Promise.all([
              realPathOrAncestor(resolve(home)),
              realPathOrAncestor(toolPath(cwd, path)),
            ])
            if (isProtected(realHome, target)) throw new Error(refusal(path))
            return tool.execute(toolCallId, { ...(params as object), path: target }, signal, onUpdate)
          },
        }
      : tool,
  )
}
