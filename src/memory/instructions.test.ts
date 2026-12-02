/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { describe, expect, it } from 'bun:test'
import { buildMemoryInstructions, memoryRewriteRules, memorySaveRefusal } from './instructions'

describe('memory instructions', () => {
  it('requires exact read-before-write replacement and preservation of unrelated facts', () => {
    const instructions = buildMemoryInstructions(['read_memory', 'save_memory'])
    expect(instructions).toContain('expectedRevision')
    expect(instructions).toContain('Do not use document text in place of the revision token')
    expect(instructions).not.toContain('expectedContent')
    expect(instructions).toContain('preserving unrelated facts')
    expect(instructions).toContain('Drop a unique entry only if the user asks to forget it or clear memory')
    expect(instructions).toContain('save empty content')
    expect(instructions).not.toContain('forget_memory')
  })

  it('keeps unfamiliar text verbatim on the first save and during compaction', () => {
    for (const instructions of [buildMemoryInstructions(['read_memory', 'save_memory']), memoryRewriteRules]) {
      expect(instructions).toContain(
        'Copy unfamiliar text verbatim, including codes, names and words in other languages',
      )
    }
    expect(memorySaveRefusal).toContain(memoryRewriteRules)
  })

  it('requires an honest refusal even if the model can still reference the current chat', () => {
    const stop = memorySaveRefusal.split('STOP:')[1]
    expect(stop).toContain('nothing was saved')
    expect(stop).toContain('Do not say you saved it or will remember it, even for this chat')
    expect(stop).toContain('both Compact and the editor in Settings > Memory')
  })

  it('forbids persistence claims and tool bypasses when saved-memory tools are unavailable', () => {
    const instructions = buildMemoryInstructions(['search_sessions', 'read_session'])
    expect(instructions).toContain('Do not claim to save, update, or forget')
    expect(instructions).toContain('do not use other tools to bypass')
    expect(instructions).toContain('## Earlier chats')
    expect(instructions).toContain('context already supplied')
  })

  it('removes superseded values instead of preserving them as correction history', () => {
    const instructions = buildMemoryInstructions(['read_memory', 'save_memory'])
    expect(instructions).toContain('store only the current fact')
    expect(instructions).toContain('Remove the superseded value completely')
    expect(instructions).toContain('do not retain a change history with "previously", "used to", or "changed from"')
    expect(instructions).toContain('replace "Prefers coffee." with "Prefers tea."')
    expect(instructions).toContain('Preserve unrelated facts.')
  })

  it('permits selected external memory capabilities without inventing the built-in document workflow', () => {
    const instructions = buildMemoryInstructions(
      ['work_notes_search', 'work_notes_add'],
      ['work_notes_search', 'work_notes_add'],
    )
    expect(instructions).toContain("Your selected memory provider's tools are available")
    expect(instructions).toContain("Use the provider's own input schemas")
    expect(instructions).toContain('Claim a change only after the corresponding tool succeeds')
    expect(instructions).toContain('do not copy memory to another store')
    expect(instructions).not.toContain('expectedRevision')
    expect(instructions).not.toContain('Saved-memory tools are unavailable')
  })

  it('does not infer memory authorization from names or stale provider metadata', () => {
    for (const selected of [[], ['disconnected_memory_search']]) {
      const instructions = buildMemoryInstructions(['memory_search', 'memory_save'], selected)
      expect(instructions).toContain('Saved-memory tools are unavailable')
      expect(instructions).not.toContain("Your selected memory provider's tools are available")
    }
  })
})
