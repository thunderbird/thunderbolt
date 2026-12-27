/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { SiAuth0, SiAuthentik, SiKeycloak, SiOkta, type IconType } from '@icons-pack/react-simple-icons'
import { KeyRound } from 'lucide-react'
import type { ComponentType } from 'react'
import { GoogleLogo } from '@/components/ui/google-logo'
import { MicrosoftLogo } from '@/components/ui/microsoft-logo'
import { cn } from '@/lib/utils'
import type { IdentityProviderVendor } from '@shared/identity-provider-vendor'

type LogoProps = { className?: string }

/** A Simple Icons mark in its brand colour, decorative, with `extraClass` on top of the caller's. */
const brandIcon =
  (Icon: IconType, extraClass?: string) =>
  ({ className }: LogoProps) => (
    <Icon color="default" title="" aria-hidden="true" className={cn(className, extraClass)} />
  )

const logos = {
  entra: MicrosoftLogo,
  google: GoogleLogo,
  okta: brandIcon(SiOkta),
  auth0: brandIcon(SiAuth0),
  authentik: brandIcon(SiAuthentik),
  // Keycloak's brand grey all but disappears on the dark tile, so dark mode lifts it.
  keycloak: brandIcon(SiKeycloak, 'dark:invert'),
} satisfies Record<IdentityProviderVendor, ComponentType<LogoProps>>

type IdentityProviderIconProps = {
  /** Null, or a vendor this build doesn't know, draws the generic key. */
  vendor: IdentityProviderVendor | null | undefined
  className?: string
}

/**
 * An identity provider's logo in its brand colours, sized like the other `IconTile` glyphs (`size-5`
 * unless `className` says otherwise). Decorative: the connection's name always sits beside it.
 */
export const IdentityProviderIcon = ({ vendor, className }: IdentityProviderIconProps) => {
  const iconClass = cn('size-5 shrink-0', className)
  // A newer server may name a vendor this build has no logo for.
  const Logo = vendor && Object.hasOwn(logos, vendor) ? logos[vendor] : null
  if (!Logo) {
    return <KeyRound className={cn(iconClass, 'text-muted-foreground')} aria-hidden="true" />
  }
  return <Logo className={iconClass} />
}
