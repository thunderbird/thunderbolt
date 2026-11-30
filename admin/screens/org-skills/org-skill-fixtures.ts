/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import type { OrgSkill } from '@shared/org-skills'
import type { FakeReply, FakeRequest } from '../../test-utils'

export const notes: OrgSkill = {
  id: 'skill-1',
  name: 'release-notes',
  label: 'Release notes',
  description: 'Write release notes.',
  instruction: 'Group the changes by area.',
  enabled: true,
  createdAt: '2026-11-01T00:00:00.000Z',
  updatedAt: '2026-11-01T00:00:00.000Z',
}

/** A fake org skills API over an in-memory list; `refuse` answers a write instead of applying it. */
export const skillBackend = (refuse?: (request: FakeRequest) => FakeReply | undefined) => {
  let skills = [notes]
  return (request: FakeRequest): FakeReply => {
    const refusal = refuse?.(request)
    if (refusal) {
      return refusal
    }
    const id = request.path.split('/')[2]
    if (request.method === 'GET') {
      return { body: { items: skills } }
    }
    if (request.method === 'POST') {
      const created = { ...notes, ...(request.body as object), id: 'skill-2' }
      skills = [...skills, created]
      return { body: created }
    }
    if (request.method === 'PATCH') {
      skills = skills.map((skill) => (skill.id === id ? { ...skill, ...(request.body as object) } : skill))
      return { body: skills.find((skill) => skill.id === id) }
    }
    skills = skills.filter((skill) => skill.id !== id)
    return { status: 204 }
  }
}
