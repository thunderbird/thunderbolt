/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { beforeAll, describe, expect, test } from 'bun:test'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { strFromU8, strToU8, unzipSync, zipSync } from 'fflate'
import { bundleForBrowser } from '@/test-utils/bundle-for-browser'
import { sampleDocx, sampleDocxText } from '@/test-utils/sample-docx'
import type * as DocxToText from './docx-to-text'
import { docxToText } from './docx-to-text'

// Resolved from mammoth, as the bundle resolves it: the app's own xmldom is another copy.
const requireFromMammoth = createRequire(import.meta.resolve('mammoth'))

describe('the XML parser mammoth reads a document with', () => {
  test('is 0.8.15 or later, which reads attributes in one pass (GHSA-8344-3jmq-59r6)', () => {
    expect(Bun.semver.satisfies(requireFromMammoth('@xmldom/xmldom/package.json').version, '>=0.8.15')).toBe(true)
  })
})

const asFile = (blob: Blob) => ({
  id: 'file-1',
  filename: 'report.docx',
  mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  size: blob.size,
  createdAt: 0,
  blob,
})

/** A document whose body is `body`, with nothing else the scan reads. */
const docxWithBody = (body: string) =>
  new Blob([zipSync({ 'word/document.xml': strToU8(`<w:document><w:body>${body}</w:body></w:document>`) })])

/** The sample document with its parts changed by `edit`. */
const editedSample = async (edit: (parts: Record<string, Uint8Array>) => void) => {
  const parts = unzipSync(new Uint8Array(await (await sampleDocx()).arrayBuffer()))
  edit(parts)
  return asFile(new Blob([zipSync(parts)]))
}

const officeDocument = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument'
const manyKinds = Array.from({ length: 1_001 }, (_, index) => `<e${index}/>`).join('')
const longTagLength = 2_000_000
const longNamespace = `<w:p xmlns:x="urn:${'a'.repeat(1_000)}"/>`
const namespaceRefusal = 'This document declares a namespace longer than 256 characters, over the limit for reading it.'

describe('the scan of a document before the reader gets it', () => {
  test.each([
    ['a long run of text with no value', `<w:p ${'a'.repeat(longTagLength)}/>`],
    ['many attributes', `<w:p ${'a="1" '.repeat(longTagLength / 5)}/>`],
  ])('counts every tag in a part that has one tag with %s', async (_, longTag) => {
    await expect(docxToText(asFile(docxWithBody(longTag + manyKinds)))).rejects.toThrow(
      'This document has over 1000 different kinds of markup, the limit for reading it.',
    )
  })

  test('checks the namespaces declared after a very long tag', async () => {
    const longTag = `<w:p ${'a'.repeat(longTagLength)}/>`

    await expect(docxToText(asFile(docxWithBody(longTag + longNamespace)))).rejects.toThrow(namespaceRefusal)
  })

  test('scans a part of many broken tags in one pass, and still checks the tags after them', async () => {
    const brokenTags = `<w:p ${'"a "<'.repeat(15_000)}"`

    const started = performance.now()
    await expect(docxToText(asFile(docxWithBody(brokenTags + longNamespace)))).rejects.toThrow(namespaceRefusal)

    expect(performance.now() - started).toBeLessThan(1_000)
  })

  test('refuses a CDATA section or an instruction that never ends, since the reader reads the tags after it', async () => {
    for (const open of ['<![CDATA[', '<?x ']) {
      await expect(docxToText(asFile(docxWithBody(open + longNamespace)))).rejects.toThrow(
        'This document has malformed XML.',
      )
    }
  })

  test('refuses a document type declaration, which Word never writes', async () => {
    await expect(
      docxToText(asFile(new Blob([zipSync({ 'word/document.xml': strToU8('<!DOCTYPE w:document><w:document/>') })]))),
    ).rejects.toThrow('This document has a document type declaration, which it cannot have.')
  })
})

describe('the reader in the browser build, given what the scan lets through', () => {
  let docx: typeof DocxToText

  beforeAll(async () => {
    // Under Bun mammoth resolves to its Node build, which cannot read an ArrayBuffer.
    docx = await bundleForBrowser<typeof DocxToText>(join(import.meta.dir, 'docx-to-text.ts'))
  })

  test('finds the main document by the relationship the reader uses, not one left in a comment before it', async () => {
    const oldRelationship = `<Relationship Id="old" Type="${officeDocument}" Target="word/old.xml"/>`
    const file = await editedSample((parts) => {
      parts['word/old.xml'] = strToU8('<w:document><w:body/></w:document>')
      parts['_rels/.rels'] = strToU8(
        strFromU8(parts['_rels/.rels']).replace('<Relationship ', `<!-- ${oldRelationship} --><Relationship `),
      )
    })

    const { text } = await docx.docxToText(file)

    expect(text).toStartWith(sampleDocxText.title)
  })

  test('reads no tag inside a comment, CDATA section or processing instruction', async () => {
    const hidden = (open: string, close: string) => `${open}${longNamespace}${close}`
    const body = [hidden('<!--', '-->'), hidden('<![CDATA[', ']]>'), hidden('<?x ', '?>')].join('')

    const file = await editedSample((parts) => {
      const xml = strFromU8(parts['word/document.xml'])
      parts['word/document.xml'] = strToU8(xml.replace(/<w:body>[\s\S]*<\/w:body>/, `<w:body>${body}</w:body>`))
    })

    await expect(docx.docxToText(file)).resolves.toEqual({ text: '' })
  })
})
