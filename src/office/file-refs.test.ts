/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { describe, expect, it } from 'bun:test'
import { partsFileIds, renameFileRefs } from './file-refs'

const idA = '0f8fad5b-d9cb-469f-a165-70867728950e'
const idB = '7c9e6679-7425-40de-944b-e07fc1f90ae7'

const attachment = (localFileId: unknown) => ({
  type: 'data-attachment',
  data: { localFileId, filename: 'a.pdf', mimeType: 'application/pdf', size: 1 },
})

const created = {
  ok: true,
  logs: '',
  files: [{ id: idB, filename: 'b.docx', mimeType: 'x', size: 1, edited: false, savedAs: 'b.docx' }],
}

const officeCall = (output: unknown) => ({
  type: 'tool-run_office_script',
  toolCallId: 'call-1',
  state: 'output-available',
  input: {},
  output,
})

describe('partsFileIds', () => {
  it('finds attachments and office files in every output shape', () => {
    expect(partsFileIds([attachment(idA), officeCall(created)])).toEqual([idA, idB])
    expect(partsFileIds([officeCall({ details: created, content: [] })])).toEqual([idB])
    expect(partsFileIds([officeCall({ content: [{ type: 'text', text: JSON.stringify(created) }] })])).toEqual([idB])
  })

  it('tolerates rows that are anything at all', () => {
    expect(partsFileIds(null)).toEqual([])
    expect(partsFileIds('parts')).toEqual([])
    expect(
      partsFileIds([null, 3, { type: 7 }, attachment(42), attachment('not-a-uuid'), { type: 'data-attachment' }]),
    ).toEqual([])
  })

  it('lists each id once', () => {
    expect(partsFileIds([attachment(idA), attachment(idA)])).toEqual([idA])
  })
})

type FileList = { files: Array<{ id: string }> }
/** The fields the renaming test reads back. */
type RenamedPart = {
  data: { localFileId: string }
  output: FileList & { details: FileList; content: Array<{ text: string }> }
}

describe('renameFileRefs', () => {
  const rename = (id: string) => `renamed-${id}`

  it('renames attachment and office file ids, in every output shape', () => {
    const [renamedAttachment, bare, enveloped, texted] = renameFileRefs(
      [
        attachment(idA),
        officeCall(created),
        officeCall({ details: created, content: [] }),
        officeCall({ content: [{ type: 'text', text: JSON.stringify(created) }] }),
      ],
      rename,
    ) as RenamedPart[]
    expect(renamedAttachment.data.localFileId).toBe(`renamed-${idA}`)
    expect(bare.output.files[0].id).toBe(`renamed-${idB}`)
    expect(enveloped.output.details.files[0].id).toBe(`renamed-${idB}`)
    expect(JSON.parse(texted.output.content[0].text).files[0].id).toBe(`renamed-${idB}`)
  })

  it('leaves every other part and non-array input as it was', () => {
    const text = { type: 'text', text: 'hi' }
    expect(renameFileRefs([text], rename)).toEqual([text])
    expect(renameFileRefs(undefined, rename)).toBeUndefined()
  })
})
