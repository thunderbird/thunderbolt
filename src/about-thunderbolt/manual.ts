/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import faq from '../../docs/faq.md?raw'
import { buildAboutThunderboltManual } from './build-manual'

/** The `about-thunderbolt` skill's instructions, built from this build's `docs/faq.md`. Loaded in its own chunk. */
export const aboutThunderboltManual = buildAboutThunderboltManual(faq)
