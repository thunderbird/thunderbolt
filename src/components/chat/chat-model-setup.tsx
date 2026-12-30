/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { useId } from 'react'
import { Info } from 'lucide-react'
import { WaitlistBadge } from '@/account-entry/waitlist-badge'
import { useAuth, useSignInModal } from '@/contexts'
import { useCreateItem } from '@/components/create-item/context'
import { Trans, useLingui } from '@lingui/react/macro'
import { AppLogo } from '@/components/app-logo'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from '@/components/ui/dialog'
import { useAppName } from '@/lib/branding-selectors'
import { useSessionEnded } from '@/lib/session-ended'
import { cn } from '@/lib/utils'
import { ProviderConnectionIcon } from '@/settings/connections/provider-connection-icon'

const logoTile = 'grid place-items-center rounded-xl border bg-card shadow-sm'
const setupAction = 'h-auto min-h-[var(--touch-height-lg)] rounded-full whitespace-normal'

/** Empty chat setup with a direct entry point to the connection picker. */
export const ChatModelSetup = () => {
  const titleId = useId()
  const { t } = useLingui()
  const appName = useAppName()
  const { openSignInModal } = useSignInModal()
  const { data: session, isPending } = useAuth().useSession()
  const showSignIn = !isPending && (!session?.user || session.user.isAnonymous)
  const { openCreateItem } = useCreateItem()
  const emailDescription = t`Sign in with your email to use the built-in models.`
  // The server ended this device's session: say so instead of the first-run pitch.
  const sessionEnded = useSessionEnded()
  const showSessionEnded = showSignIn && sessionEnded !== null
  const email = sessionEnded?.email

  return (
    <section aria-labelledby={titleId} className="my-auto flex w-full max-w-sm flex-col items-center py-4 text-center">
      <div aria-hidden="true" className="isolate mb-6 flex max-w-full items-center -space-x-1.5">
        <div className={cn(logoTile, 'size-11 translate-y-3 -rotate-15')}>
          <ProviderConnectionIcon provider="tinfoil" />
        </div>
        <div className={cn(logoTile, 'z-1 size-13 translate-y-1 -rotate-8')}>
          <ProviderConnectionIcon provider="openai" />
        </div>
        <div className={cn(logoTile, 'z-2 size-16 shadow-md')}>
          <AppLogo size={48} />
        </div>
        <div className={cn(logoTile, 'z-1 size-13 translate-y-1 rotate-8')}>
          <ProviderConnectionIcon provider="anthropic" />
        </div>
        <div className={cn(logoTile, 'size-11 translate-y-3 rotate-15')}>
          <ProviderConnectionIcon provider="openrouter" />
        </div>
      </div>
      {showSessionEnded ? (
        <div className="flex flex-col gap-2">
          <h2 id={titleId} className="font-heading text-3xl font-medium tracking-tight text-balance">
            <Trans>Your session ended</Trans>
          </h2>
          <p className="text-[length:var(--font-size-body)] text-balance text-muted-foreground">
            {email ? (
              <Trans>
                You were signed in as {email}. Sign in again to keep syncing. Your chats on this device are still here.
              </Trans>
            ) : (
              <Trans>Sign in again to keep syncing. Your chats on this device are still here.</Trans>
            )}
          </p>
        </div>
      ) : (
        <Dialog>
          <div className="grid w-full grid-cols-[1fr_auto_1fr] items-center gap-x-1">
            <h2 id={titleId} className="col-start-2 font-heading text-3xl font-medium tracking-tight text-balance">
              <Trans>Connect your AI</Trans>
            </h2>
            <DialogTrigger asChild>
              <Button
                variant="ghost"
                size="icon-sm"
                aria-label={t`Learn more`}
                className="rounded-full text-muted-foreground hover:text-foreground"
              >
                <Info aria-hidden="true" />
              </Button>
            </DialogTrigger>
          </div>
          <DialogContent className="pt-4">
            <DialogHeader className="text-left">
              <DialogTitle className="mr-12 flex min-h-[var(--touch-height-lg)] items-center leading-tight md:mr-8 md:min-h-[var(--touch-height-sm)]">
                <Trans>Connect your AI</Trans>
              </DialogTitle>
              <DialogDescription asChild className="space-y-3 text-sm leading-relaxed">
                <div>
                  <p>
                    <Trans>
                      {appName} is free to use without an account. It runs on your device as a client for the AI and
                      search providers you connect. Those providers may charge for usage.
                    </Trans>
                  </p>
                  {showSignIn && <p>{emailDescription}</p>}
                </div>
              </DialogDescription>
            </DialogHeader>
          </DialogContent>
        </Dialog>
      )}
      <div className="mt-6 grid w-full max-w-56 max-md:max-w-60 auto-rows-fr gap-3">
        {showSessionEnded && (
          <Button className={setupAction} onClick={openSignInModal}>
            <Trans>Sign in again</Trans>
          </Button>
        )}
        <Button
          variant={showSessionEnded ? 'ghost' : 'default'}
          className={setupAction}
          aria-description={showSignIn ? t`No ${appName} account needed` : undefined}
          onClick={() => openCreateItem({ kind: 'connection' })}
        >
          <Trans>Use my own provider</Trans>
        </Button>
        {showSignIn && !showSessionEnded && (
          <Button
            variant="ghost"
            className={cn(setupAction, 'flex-wrap gap-x-2 gap-y-1 px-2')}
            aria-description={emailDescription}
            onClick={openSignInModal}
          >
            <span>
              <Trans>Continue with email</Trans>
            </span>
            <WaitlistBadge />
          </Button>
        )}
      </div>
    </section>
  )
}
