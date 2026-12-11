/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { MessageDescriptor } from '@lingui/core'
import { msg } from '@lingui/core/macro'
import { Trans, useLingui } from '@lingui/react/macro'
import { PreviewNotice } from '@/components/preview-notice'
import { Button } from '@/components/ui/button'
import { Ban, type LucideIcon, SearchX, ServerCrash, ShieldAlert, ShieldX, TriangleAlert, WifiOff } from 'lucide-react'
import type { PreviewLoadError } from './preview-tabs'

type LoadErrorCopy = {
  icon: LucideIcon
  title: MessageDescriptor
  description: MessageDescriptor
  /** Whether trying again could help. A blocked or reported page fails the same way again. */
  retry: boolean
}

const copy: Record<PreviewLoadError, LoadErrorCopy> = {
  offline: {
    icon: WifiOff,
    title: msg`You’re offline`,
    description: msg`Check your internet connection, then try again.`,
    retry: true,
  },
  unknownHost: {
    icon: SearchX,
    title: msg`Can’t find this site`,
    description: msg`Check the address for typos, or try again later.`,
    retry: true,
  },
  connection: {
    icon: ServerCrash,
    title: msg`Can’t connect to this site`,
    description: msg`The site may be down or busy. Try again later.`,
    retry: true,
  },
  certificate: {
    icon: ShieldX,
    title: msg`This site’s certificate isn’t valid`,
    description: msg`Someone could be impersonating the site, so the page wasn’t loaded.`,
    retry: true,
  },
  secureConnection: {
    icon: ShieldX,
    title: msg`Can’t connect securely`,
    description: msg`The site’s secure connection failed, so the page wasn’t loaded.`,
    retry: true,
  },
  dangerous: {
    icon: ShieldAlert,
    title: msg`This site may be harmful`,
    description: msg`It’s been reported as deceptive or harmful, so the page wasn’t loaded.`,
    retry: false,
  },
  blocked: {
    icon: Ban,
    title: msg`This page was blocked`,
    description: msg`Connections to this address aren’t allowed.`,
    retry: false,
  },
  crashed: {
    icon: TriangleAlert,
    title: msg`This page stopped working`,
    description: msg`Something went wrong while showing it. Try again to reload it.`,
    retry: true,
  },
  other: {
    icon: TriangleAlert,
    title: msg`This page couldn’t load`,
    description: msg`Try again, or open it in your browser.`,
    retry: true,
  },
}

type PreviewLoadErrorNoticeProps = { error: PreviewLoadError; onRetry: () => void }

/** Shown in place of a page that didn't load: why, in the app's language, and Try again where it could help. */
export const PreviewLoadErrorNotice = ({ error, onRetry }: PreviewLoadErrorNoticeProps) => {
  const { i18n } = useLingui()
  const { icon, title, description, retry } = copy[error]
  return (
    <div role="alert" className="absolute inset-0 flex bg-background">
      <PreviewNotice
        icon={icon}
        title={i18n._(title)}
        action={
          retry && (
            <Button variant="secondary" size="sm" className="mt-2" onClick={onRetry}>
              <Trans>Try again</Trans>
            </Button>
          )
        }
      >
        {i18n._(description)}
      </PreviewNotice>
    </div>
  )
}
