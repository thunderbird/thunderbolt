/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { Trans } from '@lingui/react/macro'
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from '@/components/ui/alert-dialog'
import { Button } from '@/components/ui/button'
import { useBrandingLinks } from '@/lib/branding-selectors'
import { supportHref } from '@/lib/support-href'
import type { HandleError } from '@/types/handle-errors'

/**
 * Generates a support email with error details and stack traces
 */
const generateSupportEmail = (error: HandleError) => {
  const subject = 'App Initialization Error'
  let body = `Error Code: ${error.code}\nError Message: ${error.message}`

  if (error.stackTrace) {
    body += `\n\nStack Trace:\n${error.stackTrace}`
  }

  if (error.originalError && error.originalError instanceof Error && error.originalError.stack) {
    body += `\n\nOriginal Error Stack:\n${error.originalError.stack}`
  }

  return {
    subject: encodeURIComponent(subject),
    body: encodeURIComponent(body),
  }
}

type AppErrorScreenProps = {
  error: HandleError
  onClearDatabase: () => void
}

export const AppErrorScreen = ({ error, onClearDatabase }: AppErrorScreenProps) => {
  const isDatabaseError = error.code === 'MIGRATION_FAILED' || error.code === 'DATABASE_INIT_FAILED'
  const links = useBrandingLinks()

  return (
    <div className="flex flex-col items-center justify-center w-full h-[100vh] p-4">
      <div className="text-destructive text-center mb-4">
        <Trans>Failed to initialize app</Trans>
      </div>
      <div className="text-sm text-muted-foreground text-center mb-6">
        {error.code === 'STORAGE_POLICY_UNAVAILABLE' ? (
          <Trans>Couldn’t load the organization’s storage policy. Check your connection and try again.</Trans>
        ) : (
          error.message
        )}
      </div>

      <div className="flex flex-col gap-3">
        {error.code === 'STORAGE_POLICY_UNAVAILABLE' && (
          <Button onClick={() => window.location.reload()}>
            <Trans>Retry</Trans>
          </Button>
        )}
        {isDatabaseError && (
          <AlertDialog>
            <AlertDialogTrigger asChild>
              <Button variant="destructive">
                <Trans>Clear Local Database</Trans>
              </Button>
            </AlertDialogTrigger>
            <AlertDialogContent>
              <AlertDialogHeader>
                <AlertDialogTitle>
                  <Trans>Clear Local Database?</Trans>
                </AlertDialogTitle>
                <AlertDialogDescription>
                  <Trans>
                    Unfortunately, the local database encountered an error while being migrated to the latest version of
                    this app. Deleting your local data will resolve the issue but you will permanently lose your
                    settings and chat history. This action cannot be undone.
                  </Trans>
                </AlertDialogDescription>
              </AlertDialogHeader>
              <AlertDialogFooter>
                <AlertDialogCancel>
                  <Trans>Cancel</Trans>
                </AlertDialogCancel>
                <AlertDialogAction onClick={onClearDatabase} variant="destructive">
                  <Trans>Clear Database</Trans>
                </AlertDialogAction>
              </AlertDialogFooter>
            </AlertDialogContent>
          </AlertDialog>
        )}

        <Button
          variant="outline"
          onClick={() =>
            window.open(supportHref(links.support, generateSupportEmail(error)), '_blank', 'noopener,noreferrer')
          }
        >
          <Trans>Contact Support</Trans>
        </Button>
      </div>
    </div>
  )
}
