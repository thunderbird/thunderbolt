/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { describe, expect, it } from 'bun:test'
import { readFileSync } from 'node:fs'
import { powersyncTableNames } from './powersync-tables'

describe('provider connection sync rollout', () => {
  it.each([
    '../powersync-service/config/config.yaml',
    '../deploy/config/powersync-config.yaml',
    '../deploy/k8s/templates/configmaps.yaml',
  ])('gates metadata by account and device revocation in %s', (path) => {
    const config = readFileSync(new URL(path, import.meta.url), 'utf8')
    const essentials = config.slice(config.indexOf('user_essentials:'), config.indexOf('user_data:'))
    expect(essentials).toContain(
      "SELECT * FROM powersync.provider_connections WHERE user_id IN active_device_account OR (user_id = auth.user_id() AND auth.parameter('device_id') IS NULL)",
    )
    expect(config).not.toContain('provider_connection_secrets')
    expect(powersyncTableNames).toContain('provider_connections')
  })
})

// The helm suite (deploy/k8s/tests/powersync-config_test.yaml) pins the k8s copy only; this adds three-file parity.
describe('sync rule policy', () => {
  const configPaths = [
    '../powersync-service/config/config.yaml',
    '../deploy/config/powersync-config.yaml',
    '../deploy/k8s/templates/configmaps.yaml',
  ]

  /** The `with:` and `streams:` blocks of a config, dedented so copies at any depth compare equal. */
  const readRuleBlock = (path: string) => {
    const lines = readFileSync(new URL(path, import.meta.url), 'utf8').split('\n')
    const indentOf = (line: string) => line.length - line.trimStart().length
    const start = lines.findIndex((line) => line.trim() === 'with:')
    const indent = indentOf(lines[start])
    const end = lines.findIndex((line, i) => i > start && line.trim() !== '' && indentOf(line) < indent)
    return lines
      .slice(start, end)
      .map((line) => line.slice(indent))
      .join('\n')
  }

  type Stream = { priority: number; query?: string; queries?: string[] }

  /** Maps each stream to its priority and the tables its queries read. */
  const readStreams = (block: string) => {
    const { streams } = Bun.YAML.parse(block) as { streams: Record<string, Stream> }
    return Object.entries(streams).map(([name, stream]) => ({
      name,
      priority: stream.priority,
      tables: (stream.queries ?? [stream.query ?? '']).flatMap((query) =>
        [...query.matchAll(/powersync\.(\w+)/g)].map((match) => match[1]),
      ),
    }))
  }

  const blocks = configPaths.map(readRuleBlock)
  const streams = readStreams(blocks[0])
  const priorityOf = (table: string) => streams.find((stream) => stream.tables.includes(table))?.priority

  it.each(configPaths.slice(1))('keeps the sync streams in %s identical to the local config', (path) => {
    expect(readRuleBlock(path)).toBe(blocks[0])
  })

  it('syncs projects at priority 1, no later than chat threads', () => {
    expect(priorityOf('projects')).toBe(1)
    expect(priorityOf('projects')).toBeLessThanOrEqual(priorityOf('chat_threads') as number)
  })

  it('syncs chat messages alone in the lowest-priority stream', () => {
    const lowest = Math.max(...streams.map((stream) => stream.priority))
    const lowestStreams = streams.filter((stream) => stream.priority === lowest)
    expect(lowestStreams).toHaveLength(1)
    expect(lowestStreams[0].tables).toEqual(['chat_messages'])
    expect(streams.filter((stream) => stream.tables.includes('chat_messages'))).toHaveLength(1)
  })
})
