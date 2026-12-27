/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { expect, type Page } from '@playwright/test'

/** A file to pick in Settings → Preferences → Data → Import Data. */
export type ImportFile = { name: string; mimeType: string; buffer: Buffer }

/** The headline of the import dialog's last step: what happened, once the import has ended. */
export const importResult = (page: Page) => page.getByTestId('import-data-success')

/** The value of one row of a transfer dialog's counts, such as "Files restored", in the import preview or the result. */
export const resultCount = (page: Page, label: string) =>
  page
    .getByRole('alertdialog')
    .locator('dl > div')
    .filter({ has: page.getByRole('term').getByText(label, { exact: true }) })
    .getByRole('definition')

/** Closes the import dialog's last step with Done, which clears the result. */
export const closeImportResult = async (page: Page) => {
  await page.getByRole('alertdialog').getByRole('button', { name: 'Done', exact: true }).click()
  await expect(importResult(page)).toHaveCount(0)
}

/** Picks a backup file (JSON or ZIP) through the supported import UI, confirms it, and waits for it to finish. */
export const importBackupFile = async (page: Page, file: ImportFile, timeout = 60_000) => {
  await page.goto('/settings/preferences')
  await page.getByTestId('import-data-file').setInputFiles(file)
  await page
    // A fixture holding one chat gets the single-chat dialog.
    .getByRole('alertdialog', { name: /^Import this (backup|chat)\?$/ })
    .getByRole('button', { name: 'Import', exact: true })
    .click()
  await expect(importResult(page)).toBeVisible({ timeout })
  await expect(importResult(page)).not.toHaveText(/^Import failed$/)
  await closeImportResult(page)
}

/** Populate the real database through the supported backup UI and wait for its transaction to finish. */
export const importBackup = (page: Page, backup: Record<string, unknown>, timeout = 60_000) =>
  importBackupFile(
    page,
    { name: 'fixture.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(backup)) },
    timeout,
  )
