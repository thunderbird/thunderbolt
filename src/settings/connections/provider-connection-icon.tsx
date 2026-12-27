/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import exaLogo from '@/assets/exa.svg'
import tavilyLogo from '@/assets/tavily.svg'
import { SiAnthropic, SiBrave } from '@icons-pack/react-simple-icons'
import { Server, ShieldCheck } from 'lucide-react'
import type { ReactNode } from 'react'
import openAiLogo from '@/assets/openai.svg'
import { ProviderBrandLogo } from '@/components/provider-brand-logo'
import type { ConnectionProviderId } from '@/providers/catalog'

/** Exhaustive over the catalog: a new provider id fails to compile until it has an icon. */
const providerIcons: Record<ConnectionProviderId, () => ReactNode> = {
  openai: () => <img src={openAiLogo} className="size-5 dark:invert" alt="" />,
  anthropic: () => <SiAnthropic className="size-5" aria-hidden="true" />,
  openrouter: () => <ProviderBrandLogo provider="openrouter" className="size-5" />,
  trustedrouter: () => <ShieldCheck className="size-5" aria-hidden="true" />,
  tinfoil: () => <ProviderBrandLogo provider="tinfoil" className="size-5" />,
  otari: () => <ProviderBrandLogo provider="otari" className="size-5" />,
  brave: () => <SiBrave className="size-5" color="default" aria-hidden="true" />,
  exa: () => <img src={exaLogo} className="size-5" alt="" />,
  tavily: () => <img src={tavilyLogo} className="size-5 dark:invert" alt="" />,
  custom: () => <Server className="size-5" aria-hidden="true" />,
  fireworks: () => <Server className="size-5" aria-hidden="true" />,
  haystack: () => <Server className="size-5" aria-hidden="true" />,
}

/** Uses provider identity for connection rows, independent of any selected model. */
export const ProviderConnectionIcon = ({ provider }: { provider: ConnectionProviderId }) => providerIcons[provider]()
