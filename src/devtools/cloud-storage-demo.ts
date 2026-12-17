/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { defaultModelOpus55 } from '@shared/defaults/models'
import { v7 as uuid } from 'uuid'
import { encodeForUpload } from '@/db/encryption/upload-encoder'
import { getAuthToken } from '@/lib/auth-token'
import { createAuthenticatedClient } from '@/lib/http'
import { usesCloudStorage } from '@/db/powersync/sync-state'
import { getDb } from '@/db/database'
import { updateSettings } from '@/dal/settings'
import { getLocalSetting } from '@/stores/local-settings-store'

const projects = ['Harbor launch', 'Research interviews', 'Team planning', 'Home renovation'].map((name) => ({
  id: uuid(),
  name,
}))
const topics = [
  [
    'Quarterly launch brief',
    'help me tighten the launch brief',
    'Start with the release date, then give each team one decision and a deadline. Move the long list of dependencies to the appendix.',
  ],
  [
    'Interview highlights',
    'summarize the recurring themes from our interviews',
    'Three themes stood out. People want a faster setup, a way to preview the changes and clear feedback after saving.',
  ],
  [
    'Budget review',
    'check my budget assumptions',
    'Separate one-time purchases from recurring costs. I would also hold back ten percent for vendor changes and confirm the renewal dates.',
  ],
  [
    'Onboarding walkthrough',
    'outline a five-minute walkthrough',
    'Open with a completed example. Let the group create one of their own, then leave a minute for questions.',
  ],
  [
    'Team retrospective',
    'suggest a retrospective agenda',
    'Give everyone three minutes to write privately. Group similar notes, vote on two issues and assign each an owner before the meeting ends.',
  ],
  [
    'Supplier follow-up',
    'draft a short follow-up to Riley',
    'Hi Riley, thanks for sending the estimate. Could you confirm the delivery window and whether installation is included? We can finalize the order on Thursday.',
  ],
  [
    'Accessibility notes',
    'prioritize the accessibility findings',
    'Fix the keyboard trap first. Then restore focus after dialogs close, label the icon buttons and check contrast in both themes.',
  ],
  [
    'Field notes',
    'turn these notes into a short update',
    'The pilot finished on schedule. Two participants needed help with setup, but everyone completed the core workflow. Next week we will test the revised instructions.',
  ],
  [
    'Workshop invitations',
    'write a workshop invitation',
    'Join us on Thursday for a working session. Bring one question and an example from your team. We will leave with a short list of experiments to try.',
  ],
  [
    'Milestone review',
    'identify the next steps after our review',
    'Confirm the owner for each open item, circulate the decision log today and schedule a checkpoint before the next milestone.',
  ],
] as const
const teams = [
  'Design',
  'Operations',
  'Atlas',
  'Customer success',
  'Studio',
  'North America',
  'Partnerships',
  'Product',
  'Engineering',
  'Community',
]

type Put = { type: string; id: string; data: Record<string, unknown> }

/** Run from the local Vite demo in a fresh, trusted account. Never send seed data to a remote deployment. */
export const seedCloudDemo = async () => {
  const base = getLocalSetting('cloudUrl')
  if (!import.meta.env.DEV || !usesCloudStorage() || new URL(base).hostname !== 'localhost') {
    throw new Error('Expected local cloud demo')
  }
  const client = createAuthenticatedClient(base, getAuthToken)
  const history = await client.get('powersync/history?page=0').json<{ total: number }>()
  if (history.total) {
    throw new Error('Use an empty demo account')
  }
  const upload = async (rows: Put[]) => {
    const operations = await Promise.all(rows.map((row) => encodeForUpload({ op: 'PUT', ...row, ifAbsent: true })))
    await client.put('powersync/upload', { json: { operations }, timeout: 60000 })
  }
  await updateSettings(
    getDb(),
    {
      selected_model: defaultModelOpus55.id,
      preferred_name: 'Maya',
      experimental_feature_tasks: true,
      time_format: '24h',
      temperature_unit: 'c',
      location_name: 'Portland, Oregon, United States',
      currency: 'USD',
      data_collection: false,
    },
    { recomputeHash: true },
  )
  await upload([
    ...projects.map(({ name, id }) => ({ type: 'projects', id, data: { name, created_at: new Date().toISOString() } })),
    ...[
      'Send revised launch brief to Priya',
      'Book field interviews for Friday',
      'Confirm print samples with Riley',
      'Review the studio lease',
      'Share the quarterly forecast',
    ].map((item, i) => ({ type: 'tasks', id: uuid(), data: { item, order: i + 1, is_complete: Number(i === 4) } })),
  ])
  const now = Date.now() - 3600000
  for (let batch = 0; batch < 5000; batch += 50) {
    const rows: Put[] = []
    for (let i = batch; i < batch + 50; i++) {
      const time = now - i * 14400000
      const id = uuid({ msecs: time })
      const [name, question, answer] = topics[i % topics.length]
      const team = teams[Math.floor(i / 10) % teams.length]
      const date = new Date(time).toISOString().slice(0, 10)
      const title = i < 10 ? name : `${name} · ${team} · ${date}`
      rows.push({
        type: 'chat_threads',
        id,
        data: { title, project_id: i % 7 === 6 ? projects[Math.floor(i / 7) % projects.length].id : null },
      })
      const messages = [`Could you ${question} for the ${team} meeting on ${date}?`, answer]
      if (i % 3 === 0) {
        messages.push(
          'What should I flag for the team?',
          'Call out the decision we still need and who can make it. Add a date for the follow-up so everyone knows when to expect an update.',
        )
      }
      let parent: string | null = null
      for (const [index, content] of messages.entries()) {
        const messageId = uuid({ msecs: time + 30000 * (index + 1) })
        rows.push({
          type: 'chat_messages',
          id: messageId,
          data: {
            chat_thread_id: id,
            role: index % 2 ? 'assistant' : 'user',
            content,
            parts: JSON.stringify([{ type: 'text', text: content }]),
            parent_id: parent,
          },
        })
        parent = messageId
      }
    }
    await upload(rows)
  }
}
