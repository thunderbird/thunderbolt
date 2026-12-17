/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { ImageSupport } from './models'

/** A catalog row that reports its accepted inputs under `architecture`, as OpenRouter's do. */
export type ModalityCatalogRow = { architecture?: { input_modalities?: string[] } }

/** Read image support from `architecture.input_modalities`, leaving it unknown when absent. */
export const catalogRowSupportsImages = (row: ModalityCatalogRow): boolean | undefined =>
  row.architecture?.input_modalities ? row.architecture.input_modalities.includes('image') : undefined

/** The image support a catalog's answer means: `supported`, `unsupported`, or undefined when it doesn't say. */
export const imageSupportFromCatalogRow = (supportsImages: boolean | undefined): ImageSupport | undefined =>
  supportsImages === undefined ? undefined : supportsImages ? 'supported' : 'unsupported'
