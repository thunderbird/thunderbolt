/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { contentName } from '@/branding/download'
import { familiesToLoad } from '@/branding/fonts'
import { encodeFiles, pruneFiles, type StoredFiles } from '@/branding/stored-files'
import { maxLogoBytes } from '@/branding/logo'
import type { db as DbType } from '@/db/client'
import { orgBranding, organization } from '@/db/schema'
import { insertAuditEvent } from '@/identity/audit/write'
import { getCurrentOrganizationId } from '@/identity/current-organization'
import type {
  BrandingLogoInput,
  BrandingResponse,
  FontDownloadStatus,
  SaveBrandingBody,
  StoredBranding,
  StoredLogo,
} from '@shared/admin-api'
import { brandingLogoTypes, isBrandingLogoType, parseBranding } from '@shared/branding'
import { APIError } from 'better-auth'
import { eq } from 'drizzle-orm'
import { isDeepStrictEqual } from 'node:util'

type Database = typeof DbType
type LogoMode = 'light' | 'dark'

/** A save as the route receives it: `branding` is unchecked until `parseBranding` reads it. */
export type SaveBrandingRequest = { branding: Record<string, unknown>; logo: SaveBrandingBody['logo'] }

/** The longest file name a logo upload may carry. */
export const maxLogoNameLength = 255

// Control characters and bidi overrides could spoof the name on the admin card and in the audit trail.
const unsafeNamePattern = /[\p{Cc}\u202A-\u202E\u2066-\u2069]/u

// A real theme is a few KB; the cap keeps one save from storing something served on every /config.
const maxBrandingJsonLength = 256 * 1024

/** Whether an object is a literal, not a class instance or array. */
const isPlainObject = (value: object) => {
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

const base64Pattern = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/

/** A 422 `BRANDING_INVALID` listing every problem by field path. */
const invalidBranding = (issues: string[]) =>
  new APIError('UNPROCESSABLE_ENTITY', { message: 'Branding is not valid', code: 'BRANDING_INVALID', issues })

type ResolvedLogo = { stored: StoredLogo; upload?: { name: string; type: string; bytes: Uint8Array<ArrayBuffer> } }

/** A new upload: type, size and encoding checked, named by its content. */
const resolveUpload = async (
  mode: LogoMode,
  input: Extract<BrandingLogoInput, { data: string }>,
  issues: string[],
): Promise<ResolvedLogo | undefined> => {
  const { name, type, data } = input
  if (!isBrandingLogoType(type)) {
    issues.push(`logo.${mode}: must be SVG, PNG, WebP or JPEG`)
    return undefined
  }
  if (name.length === 0 || name.length > maxLogoNameLength || unsafeNamePattern.test(name)) {
    issues.push(`logo.${mode}: file name must be 1 to ${maxLogoNameLength} characters, without control characters`)
    return undefined
  }
  if (!base64Pattern.test(data)) {
    issues.push(`logo.${mode}: file is not valid base64`)
    return undefined
  }
  const bytes = new Uint8Array(Buffer.from(data, 'base64'))
  if (bytes.byteLength === 0) {
    issues.push(`logo.${mode}: file is empty`)
    return undefined
  }
  if (bytes.byteLength > maxLogoBytes) {
    issues.push(`logo.${mode}: file must be ${maxLogoBytes / 1024} KB or smaller`)
    return undefined
  }
  const file = await contentName(bytes, brandingLogoTypes[type])
  return { stored: { file, type, name, size: bytes.byteLength }, upload: { name: file, type, bytes } }
}

/** One logo of a save: a stored file kept by name, or an upload. */
const resolveLogo = async (
  mode: LogoMode,
  input: BrandingLogoInput,
  current: StoredBranding['logo'],
  issues: string[],
): Promise<ResolvedLogo | undefined> => {
  if ('data' in input) {
    return resolveUpload(mode, input, issues)
  }
  const kept = [current?.light, current?.dark].find((logo) => logo?.file === input.file)
  if (!kept) {
    issues.push(`logo.${mode}: unknown file`)
    return undefined
  }
  return { stored: kept }
}

/** The logos of a save as the row stores them, with the uploads to write; problems go to `issues`. */
const resolveLogos = async (logo: SaveBrandingRequest['logo'], current: StoredBranding['logo'], issues: string[]) => {
  const [light, dark] = await Promise.all(
    (['light', 'dark'] as const).map((mode) =>
      logo[mode] ? resolveLogo(mode, logo[mode], current, issues) : undefined,
    ),
  )
  if (dark && !logo.light) {
    issues.push('logo.dark: needs a light logo')
  }
  return { light, dark }
}

/** Every family of `value` gets a status: new ones `pending`, a failed one `pending` again, the rest as they were. */
const nextFontStatus = (
  value: StoredBranding,
  previous: { value: StoredBranding; fontStatus: Record<string, FontDownloadStatus> } | undefined,
) => {
  const previouslyWanted = new Set(familiesToLoad(previous?.value))
  const previousStatus = new Map(Object.entries(previous?.fontStatus ?? {}))
  // `fromEntries` defines own keys, so a family named `__proto__` isn't swallowed by the prototype setter.
  return Object.fromEntries(
    familiesToLoad(value).flatMap((family): [string, FontDownloadStatus][] => {
      const before = previousStatus.get(family)
      if (!previouslyWanted.has(family) || before === 'failed') {
        return [[family, 'pending']]
      }
      return before ? [[family, before]] : []
    }),
  )
}

/** Shapes a stored row into the API response. */
const toResponse = (row: { value: StoredBranding; fontStatus: Record<string, FontDownloadStatus> } | undefined) =>
  ({ branding: row?.value ?? {}, fontStatus: row?.fontStatus ?? {} }) satisfies BrandingResponse

/**
 * The org's stored branding and where each font's download stands. Without a row, both are empty.
 * The response carries no logo bytes, only each logo's file name, type, name and size.
 */
export const getOrgBranding = async (database: Database): Promise<BrandingResponse> => {
  const [row] = await database
    .select({ value: orgBranding.value, fontStatus: orgBranding.fontStatus })
    .from(orgBranding)
    .where(eq(orgBranding.orgId, getCurrentOrganizationId()))
  return toResponse(row)
}

/**
 * Replace the org's branding in one transaction. The body is the whole branding, not a patch:
 * `branding` goes through `parseBranding`, and each logo is a stored one kept by file name or a
 * new upload (SVG, PNG, WebP or JPEG, at most 512 KB). Any problem is a 422 `BRANDING_INVALID`
 * with every issue by path, and nothing is written. A saved change records one
 * `org_branding.updated` event with the value before and after (no file bytes). The org row is
 * locked first, so concurrent saves run one after the other. New font families are queued as
 * `pending` (and a `failed` one retried) for `downloadPendingFonts`, which the caller starts.
 *
 * @param database - The database holding `org_branding`.
 * @param body - The whole branding and its logos.
 * @param actorId - The admin saving.
 */
export const saveOrgBranding = (database: Database, body: SaveBrandingRequest, actorId: string) =>
  database.transaction(async (tx): Promise<BrandingResponse> => {
    const orgId = getCurrentOrganizationId()
    await tx.select({ id: organization.id }).from(organization).where(eq(organization.id, orgId)).for('update')
    const [previous] = await tx.select().from(orgBranding).where(eq(orgBranding.orgId, orgId)).for('update')

    const issues: string[] = []
    // Elysia turns a `__proto__` member into the prototype, which hides it from every own-key check below.
    if (!isPlainObject(body.branding)) {
      issues.push('branding: must be a plain JSON object')
    }
    const forbidden = ['debugTranscriptRecipient', 'logo'].filter((key) => Object.hasOwn(body.branding, key))
    issues.push(...forbidden.map((key) => `${key}: can't be set here`))
    if (JSON.stringify(body.branding).length > maxBrandingJsonLength) {
      issues.push(`branding: must be ${maxBrandingJsonLength / 1024} KB or smaller`)
    }
    const parsed = issues.length > 0 ? undefined : parseBranding(body.branding)
    if (parsed && !parsed.ok) {
      issues.push(...parsed.errors)
    }
    const { light, dark } = await resolveLogos(body.logo, previous?.value.logo, issues)
    if (issues.length > 0 || !parsed?.ok) {
      throw invalidBranding(issues)
    }

    // Neither key can be in the input (refused above); this narrows the type.
    const { logo: _logo, debugTranscriptRecipient: _recipient, ...fields } = parsed.branding
    const value: StoredBranding = {
      ...fields,
      ...(light && { logo: { light: light.stored, ...(dark && { dark: dark.stored }) } }),
    }
    const fontStatus = nextFontStatus(value, previous)
    const wanted = new Set(familiesToLoad(value))
    const fontFaces = (previous?.fontFaces ?? []).filter((face) => wanted.has(face.family))
    const uploads = [light?.upload, dark?.upload].flatMap((upload) => (upload ? [upload] : []))
    const files: StoredFiles = pruneFiles({ ...previous?.files, ...encodeFiles(uploads) }, value, fontFaces)

    const row = { value, fontFaces, fontStatus, files, updatedBy: actorId, updatedAt: new Date() }
    await tx
      .insert(orgBranding)
      .values({ orgId, ...row })
      .onConflictDoUpdate({ target: orgBranding.orgId, set: row })

    const before = previous?.value ?? {}
    if (!isDeepStrictEqual(before, value)) {
      await insertAuditEvent(tx, {
        action: 'org_branding.updated',
        outcome: 'success',
        actor: { type: 'user', id: actorId },
        target: { type: 'org_branding', id: orgId },
        changes: { value: { from: before, to: value } },
      })
    }
    return toResponse(row)
  })
