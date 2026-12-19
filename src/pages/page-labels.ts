/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { MessageDescriptor } from '@lingui/core'
import { msg } from '@lingui/core/macro'
import { i18n } from '@/i18n'

/**
 * The words `page-driver.js` draws on a page: an element-type tag while the user is choosing an element, and a note on
 * the page the agent is reading. The driver runs inside the site, outside the app's catalogs, so the app hands it these
 * already resolved. The keys are the ones the driver looks up; a missing one falls back to `element`.
 */
const descriptors = {
  paragraph: msg`Paragraph`,
  heading: msg`Heading`,
  link: msg`Link`,
  button: msg`Button`,
  image: msg`Image`,
  list: msg`List`,
  listItem: msg`List item`,
  table: msg`Table`,
  field: msg`Field`,
  text: msg`Text`,
  section: msg`Section`,
  element: msg`Element`,
  reading: msg`Agent is reading`,
} satisfies Record<string, MessageDescriptor>

export type PageLabels = Record<keyof typeof descriptors, string>

/** The page labels in the language the app is showing right now. */
export const pageLabels = (): PageLabels =>
  Object.fromEntries(Object.entries(descriptors).map(([key, descriptor]) => [key, i18n._(descriptor)])) as PageLabels
