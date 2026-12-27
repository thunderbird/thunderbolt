/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { describe, expect, it } from 'bun:test'
import { catalogRowSupportsImages, imageSupportFromCatalogRow } from './model-catalog'
import { imageSupportValues, type ImageSupport } from './models'

describe('imageSupportFromCatalogRow', () => {
  it('maps a catalog answer to an ImageSupport value', () => {
    const supported: ImageSupport | undefined = imageSupportFromCatalogRow(true)
    const unsupported: ImageSupport | undefined = imageSupportFromCatalogRow(false)

    expect(supported).toBe('supported')
    expect(unsupported).toBe('unsupported')
    expect(imageSupportValues).toContain(supported as ImageSupport)
  })

  it('leaves support unknown when the catalog does not say', () => {
    expect(imageSupportFromCatalogRow(undefined)).toBeUndefined()
  })
})

describe('catalogRowSupportsImages', () => {
  it('reports image support from the listed input modalities', () => {
    expect(catalogRowSupportsImages({ architecture: { input_modalities: ['text', 'image'] } })).toBe(true)
    expect(catalogRowSupportsImages({ architecture: { input_modalities: ['text'] } })).toBe(false)
  })

  it('leaves support unknown when the catalog lists no modalities', () => {
    expect(catalogRowSupportsImages({})).toBeUndefined()
    expect(catalogRowSupportsImages({ architecture: {} })).toBeUndefined()
  })
})
