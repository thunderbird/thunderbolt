/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test'
import { eq } from 'drizzle-orm'
import { Elysia } from 'elysia'
import { orgModel, orgPolicy, orgProviderConnection } from '@/db/schema'
import { getCurrentOrganizationId } from '@/identity/current-organization'
import { seedOrgModels } from '@/org/seed-models'
import { createTestDb } from '@/test-utils/db'
import { createTestSettings } from '@/test-utils/settings'
import {
  defaultModelId,
  defaultModelImageSupport,
  defaultModelOpus55,
  defaultModels,
  defaultModelsVersion,
} from '@shared/defaults/models'
import { noBrandingAssets, type BrandingAssets } from '@/branding/assets'
import type { BrandingFile } from '@/branding/download'
import type { Auth } from '@/auth/auth'
import { createAdminTestApp } from '@/test-utils/admin-app'
import { authHeaders, type TestAppHandle } from '@/test-utils/e2e'
import { orgMembership } from '@/db/schema'
import { createConfigRoutes } from './config'

let env: Awaited<ReturnType<typeof createTestDb>>

/** An auth with no session, as a signed-out caller meets it. */
const signedOutAuth = {
  api: { getSession: async () => null },
  $context: Promise.resolve({}),
} as unknown as Auth

const fetchConfig = async (settings: Parameters<typeof createConfigRoutes>[0]) => {
  const app = new Elysia().use(createConfigRoutes(settings, noBrandingAssets, env.db, signedOutAuth))
  const response = await app.handle(new Request('http://localhost/config'))
  return { status: response.status, body: await response.json() }
}

describe('Config Routes', () => {
  beforeEach(async () => {
    env = await createTestDb()
    await seedOrgModels(env.db)
  })

  afterEach(async () => {
    await env.cleanup()
  })

  describe('GET /config', () => {
    it.each([true, false])(
      'advertises open signup as %s without disclosing approved addresses',
      async (openSignupEnabled) => {
        const { body } = await fetchConfig(
          createTestSettings({ openSignupEnabled, waitlistAutoApproveDomains: 'example.org' }),
        )
        expect(body.openSignupEnabled).toBe(openSignupEnabled)
        expect(body).not.toHaveProperty('waitlistAutoApproveDomains')
      },
    )

    it.each(['consumer', 'oidc', 'saml'] as const)(
      'advertises %s authentication without credentials',
      async (authMode) => {
        const { body } = await fetchConfig(
          createTestSettings({
            authMode,
            authAllowAnonymous: true,
            captchaProvider: 'altcha',
            oidcClientSecret: 'private-client-secret',
            altchaSecret: 'private-captcha-secret',
          }),
        )
        expect(body.authMode).toBe(authMode)
        expect(body.authAllowAnonymous).toBe(true)
        expect(body.captchaProvider).toBe('altcha')
        expect(JSON.stringify(body)).not.toContain('private-client-secret')
        expect(JSON.stringify(body)).not.toContain('private-captcha-secret')
      },
    )

    it('always reports e2eeEnabled: true (stale-client compatibility shim)', async () => {
      const { body } = await fetchConfig(createTestSettings())
      expect(body.e2eeEnabled).toBe(true)
    })

    it('reflects orgEscrowEnabled', async () => {
      const disabled = await fetchConfig(createTestSettings())
      expect(disabled.body.orgEscrowEnabled).toBe(false)

      const enabled = await fetchConfig(createTestSettings({ orgEscrowEnabled: true }))
      expect(enabled.body.orgEscrowEnabled).toBe(true)
    })

    it('reflects debugTranscriptsEnabled', async () => {
      const disabled = await fetchConfig(createTestSettings({ debugTranscriptsEnabled: false }))
      expect(disabled.body.debugTranscriptsEnabled).toBe(false)

      const enabled = await fetchConfig(createTestSettings({ debugTranscriptsEnabled: true }))
      expect(enabled.body.debugTranscriptsEnabled).toBe(true)
    })

    it('exposes builtInAgentEnabled: true by default and false when disabled', async () => {
      const onByDefault = await fetchConfig(createTestSettings())
      expect(onByDefault.body.builtInAgentEnabled).toBe(true)

      const disabled = await fetchConfig(createTestSettings({ disableBuiltInAgent: true }))
      expect(disabled.body.builtInAgentEnabled).toBe(false)
    })

    it('exposes minimalMode: false by default and true when set', async () => {
      const offByDefault = await fetchConfig(createTestSettings())
      expect(offByDefault.body.minimalMode).toBe(false)

      const minimal = await fetchConfig(createTestSettings({ minimalMode: true }))
      expect(minimal.body.minimalMode).toBe(true)
    })

    it('exposes the brand logo fields, empty by default', async () => {
      const unset = await fetchConfig(createTestSettings())
      expect(unset.body).toMatchObject({ brandLogoUrl: '', brandLogoDarkUrl: '', brandLogoAlt: '' })

      const set = await fetchConfig(
        createTestSettings({
          brandLogoUrl: 'https://example.com/logo.svg',
          brandLogoDarkUrl: 'data:image/svg+xml,dark',
          brandLogoAlt: 'Example',
        }),
      )
      expect(set.body).toMatchObject({
        brandLogoUrl: 'https://example.com/logo.svg',
        brandLogoDarkUrl: 'data:image/svg+xml,dark',
        brandLogoAlt: 'Example',
      })
    })

    it('exposes allowCustomAgents', async () => {
      const allowed = await fetchConfig(createTestSettings({ allowCustomAgents: true }))
      expect(allowed.body.allowCustomAgents).toBe(true)

      const forbidden = await fetchConfig(createTestSettings({ allowCustomAgents: false }))
      expect(forbidden.body.allowCustomAgents).toBe(false)
    })

    it('omits minAppVersion when MIN_APP_VERSION is unset', async () => {
      const { body } = await fetchConfig(createTestSettings())
      expect(body.minAppVersion).toBeUndefined()
    })

    it('exposes minAppVersion when set', async () => {
      const { body } = await fetchConfig(createTestSettings({ minAppVersion: '0.2.0' }))
      expect(body.minAppVersion).toBe('0.2.0')
    })

    it('omits branding when BRANDING is unset', async () => {
      const { body } = await fetchConfig(createTestSettings())
      expect(body).not.toHaveProperty('branding')
    })

    it('exposes branding when set', async () => {
      const branding = { appName: 'Acme AI', cssVars: { theme: { radius: '1rem' }, light: { brand: '#2563eb' } } }
      const { body } = await fetchConfig(createTestSettings({ branding }))
      expect(body.branding).toEqual(branding)
    })

    describe('branding files', () => {
      const face = {
        family: 'DM Sans',
        style: 'normal' as const,
        weight: '100 900',
        unicodeRange: 'U+0000-00FF',
        file: '0123456789abcdef0123456789abcdef.woff2',
      }
      const light = { file: 'fedcba9876543210fedcba9876543210.png', type: 'image/png' as const }
      const dark = { file: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.svg', type: 'image/svg+xml' as const }
      const files: BrandingFile[] = [
        { name: face.file, bytes: new Uint8Array([1, 2, 3]), type: 'font/woff2' },
        { name: light.file, bytes: new TextEncoder().encode('PNG'), type: light.type },
        { name: dark.file, bytes: new TextEncoder().encode('<svg/>'), type: dark.type },
      ]
      const assets: BrandingAssets = {
        fonts: () => [face],
        logo: () => ({ light, dark }),
        file: (name) => files.find((file) => file.name === name),
      }
      const branding = { appName: 'Acme AI', logo: { light: 'https://acme.test/light.png' } }
      const appWith = (brandingAssets: BrandingAssets) =>
        new Elysia().use(
          createConfigRoutes(
            createTestSettings({ branding, appUrl: 'https://app.acme.test', betterAuthUrl: 'https://api.acme.test' }),
            brandingAssets,
            env.db,
            signedOutAuth,
          ),
        )
      const get = (app: ReturnType<typeof appWith>, path: string) => app.handle(new Request(`http://localhost${path}`))

      it('lists the fonts and logo inside branding, in place of the logo URLs', async () => {
        const config = await (await get(appWith(assets), '/config')).json()
        expect(config.branding).toEqual({ appName: 'Acme AI', fonts: [face], logo: { light, dark } })
      })

      it('omits fonts and logo until their downloads land', async () => {
        const config = await (await get(appWith(noBrandingAssets), '/config')).json()
        expect(config.branding).toEqual({ appName: 'Acme AI' })
      })

      it('serves a file by name, cacheable forever', async () => {
        const font = await get(appWith(assets), `/config/branding/${face.file}`)
        expect(font.status).toBe(200)
        expect(font.headers.get('content-type')).toBe('font/woff2')
        expect(font.headers.get('cache-control')).toBe('public, max-age=31536000, immutable')
        expect(new Uint8Array(await font.arrayBuffer())).toEqual(new Uint8Array([1, 2, 3]))

        const missing = await get(appWith(assets), '/config/branding/ffffffffffffffffffffffffffffffff.png')
        expect(missing.status).toBe(404)
      })

      it('sandboxes an SVG so opening it directly cannot run script', async () => {
        const svg = await get(appWith(assets), `/config/branding/${dark.file}`)
        expect(svg.headers.get('content-type')).toBe('image/svg+xml')
        expect(svg.headers.get('content-security-policy')).toBe('sandbox')
        expect(svg.headers.get('x-content-type-options')).toBe('nosniff')
        expect(svg.headers.get('content-disposition')).toBe('attachment')
      })

      it('serves the light logo to emails when it is PNG or JPEG, sandboxed and re-checked hourly', async () => {
        const logo = await get(appWith(assets), '/config/branding/email-logo')
        expect(logo.status).toBe(200)
        expect(logo.headers.get('content-type')).toBe('image/png')
        expect(logo.headers.get('content-security-policy')).toBe('sandbox')
        expect(logo.headers.get('cache-control')).toBe('public, max-age=3600')
        expect(await logo.text()).toBe('PNG')

        const jpeg = { file: 'cccccccccccccccccccccccccccccccc.jpg', type: 'image/jpeg' as const }
        const jpegAssets: BrandingAssets = {
          ...assets,
          logo: () => ({ light: jpeg }),
          file: (name) =>
            name === jpeg.file ? { name, bytes: new TextEncoder().encode('JPG'), type: jpeg.type } : undefined,
        }
        expect(await (await get(appWith(jpegAssets), '/config/branding/email-logo')).text()).toBe('JPG')
      })

      it('publishes only the public fields, never the logo URLs or unknown extras', async () => {
        // As if a server-only field were added to Branding later.
        const withServerOnlyField = { ...branding, debugTranscriptRecipient: 'Acme IT', secret: 'server-only' }
        const app = new Elysia().use(
          createConfigRoutes(
            createTestSettings({ branding: withServerOnlyField }),
            noBrandingAssets,
            env.db,
            signedOutAuth,
          ),
        )
        const config = await (await get(app, '/config')).json()
        expect(config.branding).toEqual({ appName: 'Acme AI', debugTranscriptRecipient: 'Acme IT' })
      })

      it('redirects emails to the bundled mark for an SVG logo or one still downloading', async () => {
        const svgOnly = { ...assets, logo: () => ({ light: dark }) }
        for (const brandingAssets of [svgOnly, noBrandingAssets]) {
          const logo = await get(appWith(brandingAssets), '/config/branding/email-logo')
          expect(logo.status).toBe(302)
          expect(logo.headers.get('location')).toBe('https://app.acme.test/email-logo.png')
          expect(logo.headers.get('cache-control')).toBe('public, max-age=3600')
        }
      })
    })

    it('reports passkeys off by default', async () => {
      const { body } = await fetchConfig(createTestSettings())
      expect(body.passkeyEnabled).toBe(false)
      expect(body.passkeyRpId).toBeUndefined()
    })

    it('reports passkeys on when the operator enables them', async () => {
      const { body } = await fetchConfig(createTestSettings({ passkeyEnabled: true, passkeyRpId: 'localhost' }))
      expect(body.passkeyEnabled).toBe(true)
      expect(body.passkeyRpId).toBe('localhost')
    })

    it('keeps passkeys off in SSO modes even when enabled', async () => {
      const { body } = await fetchConfig(createTestSettings({ passkeyEnabled: true, authMode: 'oidc' }))
      expect(body.passkeyEnabled).toBe(false)
    })

    it('does not require authentication', async () => {
      const { status } = await fetchConfig(createTestSettings())
      expect(status).toBe(200)
    })

    it('ships models defaults with their shared version', async () => {
      const { body } = await fetchConfig(createTestSettings())
      expect(body.defaults.models.version).toBe(defaultModelsVersion)
      expect(body.defaults.models.data).toEqual(defaultModels)
    })

    it('omits the models and keeps the other fields when the org models cannot be read', async () => {
      const errorSpy = spyOn(console, 'error').mockImplementation(() => {})
      const failing = {
        select: () => {
          throw new Error('database down')
        },
      } as unknown as Parameters<typeof createConfigRoutes>[2]
      const app = new Elysia().use(createConfigRoutes(createTestSettings(), noBrandingAssets, failing, signedOutAuth))
      const response = await app.handle(new Request('http://localhost/config'))
      errorSpy.mockRestore()
      expect(response.status).toBe(200)
      const body = await response.json()
      expect(body.defaults.models).toBeUndefined()
      expect(body.authMode).toBe('consumer')
    })

    it('ships the image-support declarations beside the models', async () => {
      const { body } = await fetchConfig(createTestSettings())
      expect(body.defaults.models.imageSupport).toEqual(defaultModelImageSupport)
    })

    it('publishes the default model id without private runtime fields', async () => {
      const { body } = await fetchConfig(createTestSettings())

      expect(body.defaults.models.defaultModelId).toBe(defaultModelId)
      expect(body.defaults.models.data.some(({ id }: { id: string }) => id === defaultModelId)).toBe(true)
      const serialized = JSON.stringify(body.defaults.models)
      expect(serialized).not.toContain('"internalName"')
      expect(serialized).not.toContain('"price"')
    })

    describe('models read from the org models', () => {
      let harness: TestAppHandle
      const slug = defaultModels[1].model // not the default model (index 0)
      const bundle = {
        version: defaultModelsVersion,
        defaultModelId,
        data: defaultModels,
        imageSupport: defaultModelImageSupport,
      }
      const request = (headers?: Record<string, string>) =>
        harness.app.handle(new Request('http://localhost/v1/config', { headers }))
      const models = async (headers?: Record<string, string>) => (await (await request(headers)).json()).defaults.models
      const asMember = () => authHeaders(harness.bearerToken)
      const edit = (set: Partial<typeof orgModel.$inferInsert>, modelSlug = slug) =>
        harness.db.update(orgModel).set(set).where(eq(orgModel.catalogModel, modelSlug))
      const addConnections = async () => {
        await harness.db.insert(orgProviderConnection).values(
          (['anthropic', 'tinfoil'] as const).map((provider) => ({
            id: `conn-${provider}`,
            orgId: getCurrentOrganizationId(),
            provider,
            name: provider,
            url: `https://${provider}.example.test`,
            origin: 'deployment' as const,
          })),
        )
        await seedOrgModels(harness.db)
      }
      const slugsOf = (payload: { data: { model: string }[] }) => payload.data.map(({ model }) => model)

      beforeEach(async () => {
        harness = await createAdminTestApp()
        await seedOrgModels(harness.db)
      })

      afterEach(async () => {
        await harness.cleanup()
      })

      it('is private to the caller', async () => {
        expect((await request()).headers.get('cache-control')).toBe('private, no-store')
      })

      it('ships rows equal to the bundle at its version while untouched, signed in or out, with or without keys', async () => {
        expect(await models()).toEqual(bundle)
        expect(await models(asMember())).toEqual(bundle)
        await addConnections()
        expect(await models()).toEqual(bundle)
        expect(await models(asMember())).toEqual(bundle)
      })

      it('ships the epoch of the latest write after an edit, and one more to a member', async () => {
        const at = new Date('2030-01-01T00:00:00Z')
        await edit({ name: 'Renamed', updatedAt: at })
        const anonymous = await models()
        expect(anonymous.version).toBe(at.getTime())
        expect(anonymous.data.find(({ model }: { model: string }) => model === slug).name).toBe('Renamed')
        expect((await models(asMember())).version).toBe(at.getTime() + 1)

        const later = new Date('2030-01-02T00:00:00Z')
        await edit({ name: defaultModels[1].name, updatedAt: later })
        expect((await models()).version).toBe(later.getTime())
      })

      it('counts a write to a bound connection as a change', async () => {
        await addConnections()
        const at = new Date('2030-03-01T00:00:00Z')
        await harness.db
          .update(orgProviderConnection)
          .set({ enabled: false, updatedAt: at })
          .where(eq(orgProviderConnection.provider, 'tinfoil'))
        const payload = await models()
        expect(payload.version).toBe(at.getTime())
        expect(slugsOf(payload)).toEqual(
          defaultModels.filter(({ provider }) => provider !== 'tinfoil').map((m) => m.model),
        )
      })

      it('leaves out a removed or turned-off model', async () => {
        await edit({ deletedAt: new Date(), updatedAt: new Date('2030-01-01T00:00:00Z') })
        const expected = defaultModels.map(({ model }) => model).filter((model) => model !== slug)
        expect(slugsOf(await models())).toEqual(expected)
        await edit({ deletedAt: null, enabled: false })
        expect(slugsOf(await models(asMember()))).toEqual(expected)
      })

      it('ships a members-only model to a member and not to a signed-out caller', async () => {
        await edit({ visibility: 'members', updatedAt: new Date('2030-01-01T00:00:00Z') })
        expect(slugsOf(await models())).not.toContain(slug)
        expect(slugsOf(await models(asMember()))).toContain(slug)
      })

      it('treats a blocked member as signed out', async () => {
        await edit({ visibility: 'members', updatedAt: new Date('2030-01-01T00:00:00Z') })
        await harness.db.update(orgMembership).set({ blockedAt: new Date() })
        expect(slugsOf(await models(asMember()))).not.toContain(slug)
      })

      it('ships an admin-added model on its upstream id, after the seeded ones, to those who may use it', async () => {
        await addConnections()
        const [connection] = await harness.db
          .select()
          .from(orgProviderConnection)
          .where(eq(orgProviderConnection.provider, 'anthropic'))
        await harness.db
          .update(orgProviderConnection)
          .set({ origin: 'admin' })
          .where(eq(orgProviderConnection.id, connection.id))
        await harness.db.insert(orgModel).values({
          id: 'admin-model',
          orgId: getCurrentOrganizationId(),
          origin: 'admin',
          providerConnectionId: connection.id,
          model: 'claude-upstream-id',
          name: 'Mine',
          visibility: 'members',
        })
        const signedOut = await models()
        expect(slugsOf(signedOut)).not.toContain('claude-upstream-id')
        const member = await models(asMember())
        expect(member.data.at(-1)).toMatchObject({ id: 'admin-model', name: 'Mine', model: 'claude-upstream-id' })
      })

      const pick = (modelId: string) =>
        harness.db
          .insert(orgPolicy)
          .values({ orgId: getCurrentOrganizationId(), key: 'default_model_id', value: modelId })
      const opus = defaultModelOpus55
      const firstOther = defaultModels.find(({ id }) => id !== opus.id)!

      it('names the first model served as the default when no admin picked one', async () => {
        expect((await models()).defaultModelId).toBe(defaultModelId)
        expect((await models(asMember())).defaultModelId).toBe(defaultModelId)
      })

      it('names the admin pick as the default without moving the version', async () => {
        await pick(opus.id)
        const payload = await models()
        expect(payload.defaultModelId).toBe(opus.id)
        expect(payload.version).toBe(defaultModelsVersion)
        expect(payload.data).toEqual(defaultModels)
      })

      it('gives a members-only pick to a member and the first open model to a signed-out caller', async () => {
        await pick(opus.id)
        await edit({ visibility: 'members', updatedAt: new Date('2030-01-01T00:00:00Z') }, opus.model)
        expect((await models(asMember())).defaultModelId).toBe(opus.id)
        expect((await models()).defaultModelId).toBe(firstOther.id)
      })

      it('falls back to the first model served while the pick is off or removed, and returns when it is on', async () => {
        await pick(opus.id)
        await edit({ enabled: false, updatedAt: new Date('2030-01-01T00:00:00Z') }, opus.model)
        expect((await models()).defaultModelId).toBe(firstOther.id)
        await edit({ enabled: true, deletedAt: new Date() }, opus.model)
        expect((await models()).defaultModelId).toBe(firstOther.id)
        await edit({ deletedAt: null }, opus.model)
        expect((await models()).defaultModelId).toBe(opus.id)
      })

      it('moves the default to the first model the caller can use when the first is not open to them', async () => {
        await edit({ visibility: 'members', updatedAt: new Date('2030-01-01T00:00:00Z') }, defaultModels[0].model)
        expect((await models()).defaultModelId).toBe(defaultModels[1].id)
        expect((await models(asMember())).defaultModelId).toBe(defaultModelId)
      })

      it('names no default when the caller can use nothing', async () => {
        await pick(opus.id)
        await harness.db.update(orgModel).set({ enabled: false, updatedAt: new Date('2030-01-01T00:00:00Z') })
        const payload = await models()
        expect(payload.data).toEqual([])
        expect(Object.hasOwn(payload, 'defaultModelId')).toBe(false)
      })
    })
  })
})
