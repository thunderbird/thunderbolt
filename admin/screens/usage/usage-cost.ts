/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import type { Formatters } from '@/i18n/format'

/** A cost in nano-dollars as dollars, or a dash for none: an agent or model with no price costs nothing to show. */
export const formatUsageCost = (formatters: Formatters, costNanoUsd: string): string =>
  costNanoUsd === '0' ? '—' : formatters.nanoUsd(costNanoUsd)
