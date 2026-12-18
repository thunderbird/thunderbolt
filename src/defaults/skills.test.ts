/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { afterEach, describe, expect, it, mock, test } from 'bun:test'

import { instructions as askWidgetInstruction } from '@/widgets/ask/instructions'
import { instructions as connectIntegrationWidgetInstruction } from '@/widgets/connect-integration/instructions'
import { instructions as linkPreviewWidgetInstruction } from '@/widgets/link-preview/instructions'
import { instructions as mapWidgetInstruction } from '@/widgets/map/instructions'
import { instructions as weatherForecastWidgetInstruction } from '@/widgets/weather-forecast/instructions'
import { officeDocxSkill } from '@/office/skills/docx'
import { officePptxSkill } from '@/office/skills/pptx'
import { officeXlsxSkill } from '@/office/skills/xlsx'
import { aboutThunderboltManualLength } from '@/about-thunderbolt'
import { aboutThunderboltManual } from '@/about-thunderbolt/manual'
import { stubAppServer } from '@/test-utils/app-server'
import { validateSkillName } from '@/dal/skills'
import { skillDisplayName } from '@/skills/display'
import { isReservedSkillLabel, reservedSkillLabels, reservedSkillNames } from '@shared/defaults/skill-names'
import {
  defaultSkillAboutThunderbolt,
  defaultSkillDailyBrief,
  defaultSkillImportantEmails,
  defaultSkillAsk,
  defaultSkillConnectIntegration,
  defaultSkillLinkPreview,
  defaultSkillManageSkills,
  defaultSkillMap,
  defaultSkillOfficeDocx,
  defaultSkillOfficePptx,
  defaultSkillOfficeXlsx,
  defaultSkillResearch,
  defaultSkills,
  defaultSkillSearch,
  defaultSkillsVersion,
  defaultSkillWeather,
  hashSkill,
  isContractSkillId,
  isOfficeSkillId,
  isWidgetSkillId,
  skillManual,
  selectAgentManagedSkillRows,
  selectListedSkillRows,
  selectOfferedSkillRows,
  skillInstruction,
  skillInstructionLength,
} from './skills'

/**
 * Snapshot pinning the shipped defaults to their declared version. When you
 * change any default skill (add/remove/edit/reorder), this test fails.
 *
 * Fix it in this order:
 *   1. Bump `defaultSkillsVersion` in `src/defaults/skills.ts`.
 *   2. Update `expected` below to match the actual values from the failure.
 *
 * The version is the ordering signal reconcile uses to decide who owns the
 * newest defaults across devices. Changing defaults without bumping the
 * version breaks that ordering silently.
 */
const computeSnapshotHash = () =>
  defaultSkills.map((skill, index) => `${index}:${skill.id}:${hashSkill(skill)}`).join('|')

const expectedSnapshot = {
  version: 16,
  hash: '0:01996330-0000-7000-8000-000000000001:mfmi05|1:01996330-0000-7000-8000-000000000002:-669lkj|2:01996330-0000-7000-8000-000000000003:-30vmih|3:01996330-0000-7000-8000-000000000004:-ypyizk|4:01996330-0000-7000-8000-000000000005:-hc6mv3|5:01996330-0000-7000-8000-000000000006:-o0c0ul|6:01996330-0000-7000-8000-000000000007:-6x55ol|7:01996330-0000-7000-8000-000000000008:fhisla|8:01996330-0000-7000-8000-000000000009:-owct6t|9:01996330-0000-7000-8000-000000000010:oywjh5|10:01996330-0000-7000-8000-000000000011:l7i1mb|11:01996330-0000-7000-8000-000000000012:-v6vndz|12:01996330-0000-7000-8000-000000000013:kn8ote|13:01996330-0000-7000-8000-000000000014:nf6ohv',
}

describe('defaultSkills version snapshot', () => {
  test('version and content are in sync — read the file header if this fails', () => {
    expect({
      version: defaultSkillsVersion,
      hash: computeSnapshotHash(),
    }).toEqual(expectedSnapshot)
  })
})

describe('built-ins this build does not ship (THU-1575)', () => {
  const unknownBuiltIn = {
    ...defaultSkillManageSkills,
    id: '01996330-0000-7000-8000-000000000099',
    name: 'future-guide',
  }
  const userSkill = { ...defaultSkillDailyBrief, id: '0198aaaa-1111-7222-8333-444455556666', name: 'mine' }
  const userClash = { ...userSkill, id: '0198aaaa-1111-7222-8333-444455557777', name: 'future-guide' }
  const rows = [defaultSkillWeather, unknownBuiltIn, userSkill, userClash]

  it('hides an unknown built-in from every selector and keeps shipped, user and name-clashing user rows', () => {
    const expected = [defaultSkillWeather, userSkill, userClash]
    expect(selectListedSkillRows(rows, true)).toEqual(expected)
    expect(selectOfferedSkillRows(rows)).toEqual(expected)
    expect(selectAgentManagedSkillRows(selectListedSkillRows(rows, true))).toEqual(expected)
  })
})

describe('reserved skill slugs and names', () => {
  it('holds exactly the shipped default slugs, each a valid slug', () => {
    expect(reservedSkillNames).toEqual(new Set(defaultSkills.map(({ name }) => name)))
    for (const name of reservedSkillNames) {
      expect(validateSkillName(name)).toBeNull()
    }
  })

  it('reserves exactly the shipped display names, in any case', () => {
    expect(reservedSkillLabels).toEqual(new Set(defaultSkills.map((skill) => skillDisplayName(skill).toLowerCase())))
    expect(isReservedSkillLabel(' Daily BRIEF ')).toBe(true)
    expect(isReservedSkillLabel('Daily Briefing')).toBe(false)
  })
})

describe('defaultSkills', () => {
  afterEach(() => mock.restore())

  it('ships spontaneous widget skills with load-bearing descriptions and canonical instruction bodies', () => {
    const widgetSkills = [
      {
        skill: defaultSkillWeather,
        description: 'Use this skill when the user asks about the weather or wants a forecast for a location.',
        instruction: weatherForecastWidgetInstruction,
      },
      {
        skill: defaultSkillLinkPreview,
        description:
          'Use this skill when the user wants web results, news, products, recommendations, or other fetched pages shown as rich link previews.',
        instruction: linkPreviewWidgetInstruction,
      },
      {
        skill: defaultSkillConnectIntegration,
        description:
          'Use this skill when the user asks to access email or calendar but required Google or Microsoft tools are unavailable.',
        instruction: connectIntegrationWidgetInstruction,
      },
      {
        skill: defaultSkillAsk,
        description: 'Use this skill when asking the user to choose from options or answer an interactive quiz prompt.',
        instruction: askWidgetInstruction,
      },
      {
        skill: defaultSkillMap,
        description:
          'Use this skill when the user asks to see locations, routes, regions, or other geographic results on an interactive map. Load it instead of drawing a map with render_html.',
        instruction: mapWidgetInstruction,
      },
    ]

    for (const { skill, description, instruction } of widgetSkills) {
      expect(defaultSkills).toContain(skill)
      expect(skill.description).toBe(description)
      expect(skill.description).not.toContain('\n')
      expect(skill.instruction).toBe(instruction)
    }
  })

  it('does not seed flow-coupled citation or document-result contracts as user-invoked skills', () => {
    const names = defaultSkills.map((skill) => skill.name)

    expect(names).not.toContain('citation')
    expect(names).not.toContain('document-result')
  })

  it('pins exactly Search, Research, Weather (in that order) as the starter chips for new users', () => {
    const pinned = defaultSkills
      .filter((skill) => skill.pinnedOrder !== null)
      .sort((a, b) => (a.pinnedOrder ?? 0) - (b.pinnedOrder ?? 0))
    expect(pinned).toEqual([defaultSkillSearch, defaultSkillResearch, defaultSkillWeather])
  })

  it('identifies widget contracts by stable default id', () => {
    for (const skill of [
      defaultSkillWeather,
      defaultSkillLinkPreview,
      defaultSkillConnectIntegration,
      defaultSkillAsk,
      defaultSkillMap,
    ]) {
      expect(isWidgetSkillId(skill.id)).toBe(true)
    }

    expect(isWidgetSkillId(defaultSkillDailyBrief.id)).toBe(false)
    expect(isWidgetSkillId(defaultSkillImportantEmails.id)).toBe(false)
    expect(isWidgetSkillId(defaultSkillSearch.id)).toBe(false)
    expect(isWidgetSkillId(defaultSkillResearch.id)).toBe(false)
    expect(isWidgetSkillId('user-skill-id')).toBe(false)
  })

  it('ships one Office skill per format as a read-only contract that is not a widget', async () => {
    stubAppServer()
    const officeSkills = [
      { skill: defaultSkillOfficeDocx, name: 'office-docx', body: officeDocxSkill },
      { skill: defaultSkillOfficeXlsx, name: 'office-xlsx', body: officeXlsxSkill },
      { skill: defaultSkillOfficePptx, name: 'office-pptx', body: officePptxSkill },
    ]
    for (const { skill, name, body } of officeSkills) {
      expect(defaultSkills).toContain(skill)
      expect(skill.name).toBe(name)
      // The synced row holds what a build without the Office tool, or its external agents, must read; this build
      // serves its own manual.
      expect(skill.instruction).toBe(
        'If run_office_script is not one of your tools, this version of the app cannot run it. Create the file with your own tools if you have them; otherwise tell the user to update the app to create or edit Word, Excel or PowerPoint files.',
      )
      expect(await skillInstruction(skill)).toBe(body)
      expect(await skillInstruction({ ...skill, instruction: 'Edited on another device' })).toBe(body)
      // The same promise every time, which React's `use()` needs.
      expect(skillManual(skill.id)).toBe(skillManual(skill.id))
      expect(skillInstructionLength(skill)).toBe(body.length)
      expect(skill.description).toStartWith('Load before using run_office_script')
      expect(skill.pinnedOrder).toBeNull()
      expect(isOfficeSkillId(skill.id)).toBe(true)
      expect(isContractSkillId(skill.id)).toBe(true)
      // Minimal mode keeps widget contracts inline, which must never pull in an Office manual.
      expect(isWidgetSkillId(skill.id)).toBe(false)
    }
    expect(isContractSkillId(defaultSkillWeather.id)).toBe(true)
    expect(isContractSkillId(defaultSkillManageSkills.id)).toBe(true)
    expect(isOfficeSkillId(defaultSkillWeather.id)).toBe(false)
    expect(isContractSkillId(defaultSkillDailyBrief.id)).toBe(false)
    expect(await skillInstruction(defaultSkillWeather)).toBe(weatherForecastWidgetInstruction)
    expect(skillManual(defaultSkillWeather.id)).toBeUndefined()
    expect(skillInstructionLength(defaultSkillWeather)).toBe(weatherForecastWidgetInstruction.length)
    expect(new Set(defaultSkills.map(({ id }) => id)).size).toBe(defaultSkills.length)
  })

  it('serves the bundled FAQ for About Thunderbolt and keeps the row as a fallback', async () => {
    stubAppServer()
    const skill = defaultSkillAboutThunderbolt
    expect(defaultSkills).toContain(skill)
    expect(skill.name).toBe('about-thunderbolt')
    // The row itself is what an external agent or an older build reads, so it must stand on its own.
    expect(skill.instruction).toContain('not part of Thunderbird')
    expect(skill.instruction).toContain('https://thunderbolt.io/docs/faq')
    expect(await skillInstruction(skill)).toBe(aboutThunderboltManual)
    expect(await skillInstruction({ ...skill, instruction: 'Edited on another device' })).toBe(aboutThunderboltManual)
    expect(skillManual(skill.id)).toBe(skillManual(skill.id))
    // Sized as the bundled FAQ, not as the row's short stub.
    expect(skillInstructionLength(skill)).toBe(aboutThunderboltManualLength)
    expect(skillInstructionLength(skill)).toBeGreaterThan(skill.instruction.length * 10)
    expect(skill.pinnedOrder).toBeNull()
    expect(isContractSkillId(skill.id)).toBe(true)
    expect(isOfficeSkillId(skill.id)).toBe(false)
    expect(isWidgetSkillId(skill.id)).toBe(false)
    // Offered to every agent, not only requests that carry run_office_script.
    expect(selectOfferedSkillRows([skill])).toEqual([skill])
  })

  it('lets the shipped About Thunderbolt row alone answer to its name, enabled or not', () => {
    const clash = { ...defaultSkillDailyBrief, id: 'user-skill', name: 'about-thunderbolt' }
    const other = { ...defaultSkillDailyBrief, id: 'other-skill', name: 'other' }
    const disabled = { ...defaultSkillAboutThunderbolt, enabled: 0 }
    for (const offersOfficeSkills of [false, true]) {
      expect(selectOfferedSkillRows([clash, defaultSkillAboutThunderbolt, other], offersOfficeSkills)).toEqual([
        defaultSkillAboutThunderbolt,
        other,
      ])
      // A user's own `about-thunderbolt` must never stand in as product docs when the shipped row is off.
      expect(selectOfferedSkillRows([disabled, clash], offersOfficeSkills)).toEqual([disabled])
    }
    // Without the shipped row on this device, the user's row keeps its name.
    expect(selectOfferedSkillRows([clash, other])).toEqual([clash, other])
    expect(selectListedSkillRows([clash, defaultSkillAboutThunderbolt], true)).toEqual([
      clash,
      defaultSkillAboutThunderbolt,
    ])
    expect(selectListedSkillRows([clash, defaultSkillAboutThunderbolt], false)).toEqual([clash])
    // A rebranded deployment drops the shipped row, and the user's row keeps its name.
    expect(selectOfferedSkillRows([clash, defaultSkillAboutThunderbolt, other], false, false)).toEqual([clash, other])
  })

  it('offers the Office rows only on opt-in, and then lets one alone answer to its name', () => {
    const clash = { ...defaultSkillDailyBrief, id: 'user-skill', name: 'office-xlsx' }
    const other = { ...defaultSkillDailyBrief, id: 'other-skill', name: 'other' }
    const disabledOffice = { ...defaultSkillOfficeXlsx, enabled: 0 }

    // Left out by default, as for an external agent, and the other row keeps the name.
    expect(selectOfferedSkillRows([clash, defaultSkillOfficeXlsx, other])).toEqual([clash, other])
    expect(selectOfferedSkillRows([clash, defaultSkillOfficeXlsx, other], true)).toEqual([
      defaultSkillOfficeXlsx,
      other,
    ])
    // Rows stay whole: a disabled Office row is kept, and still owns its name.
    expect(selectOfferedSkillRows([clash, disabledOffice, other], true)).toEqual([disabledOffice, other])
  })

  it('lets the manage-skills guide alone answer to its name, with or without the Office opt-in', () => {
    const clash = { ...defaultSkillDailyBrief, id: 'user-skill', name: 'manage-skills' }
    const other = { ...defaultSkillDailyBrief, id: 'other-skill', name: 'other' }

    expect(selectOfferedSkillRows([clash, defaultSkillManageSkills, other])).toEqual([defaultSkillManageSkills, other])
    expect(selectOfferedSkillRows([clash, defaultSkillManageSkills, other], true)).toEqual([
      defaultSkillManageSkills,
      other,
    ])
  })

  it('excludes user-controlled state from contract hashes only', () => {
    expect(hashSkill({ ...defaultSkillWeather, enabled: 0, pinnedOrder: 4 })).toBe(hashSkill(defaultSkillWeather))
    expect(hashSkill({ ...defaultSkillOfficeXlsx, enabled: 0 })).toBe(hashSkill(defaultSkillOfficeXlsx))
    expect(hashSkill({ ...defaultSkillDailyBrief, enabled: 0, pinnedOrder: 4 })).not.toBe(
      hashSkill(defaultSkillDailyBrief),
    )
  })

  it('seeds Important Emails disabled and everything else enabled', () => {
    for (const skill of defaultSkills) {
      expect(skill.enabled).toBe(skill === defaultSkillImportantEmails ? 0 : 1)
    }
  })
})
