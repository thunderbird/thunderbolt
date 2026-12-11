/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { Meta, StoryObj } from '@storybook/react-vite'
import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { ChartColumn, Palette, Pointer, Type, type LucideIcon } from 'lucide-react'

import { cn } from '@/lib/utils'
import { Alert, AlertDescription, AlertTitle } from './alert'

/**
 * Foundations reference. Swatches read live tokens. Open seams are called
 * out beside the section they belong to.
 */

type ColorToken = {
  name: string
  className: string
}

const neutrals: ColorToken[] = [
  { name: 'background', className: 'bg-background' },
  { name: 'foreground', className: 'bg-foreground' },
  { name: 'card', className: 'bg-card' },
  { name: 'popover', className: 'bg-popover' },
  { name: 'primary', className: 'bg-primary' },
  { name: 'primary-foreground', className: 'bg-primary-foreground' },
  { name: 'secondary', className: 'bg-secondary' },
  { name: 'muted', className: 'bg-muted' },
  { name: 'muted-foreground', className: 'bg-muted-foreground' },
  { name: 'accent', className: 'bg-accent' },
  { name: 'border', className: 'bg-border' },
  { name: 'border-strong', className: 'bg-border-strong' },
  { name: 'input', className: 'bg-input' },
  { name: 'ring', className: 'bg-ring' },
  { name: 'sidebar', className: 'bg-sidebar' },
  { name: 'sidebar-foreground', className: 'bg-sidebar-foreground' },
  { name: 'panel', className: 'bg-panel' },
]

const brand: ColorToken[] = [
  { name: 'brand', className: 'bg-brand' },
  { name: 'brand-2', className: 'bg-brand-2' },
  { name: 'brand-muted', className: 'bg-brand-muted' },
  { name: 'brand-2-muted', className: 'bg-brand-2-muted' },
  { name: 'brand-foreground', className: 'bg-brand-foreground' },
  { name: 'gradient-brand', className: 'bg-brand [background-image:var(--gradient-brand)]' },
  { name: 'gradient-brand-muted', className: 'bg-brand [background-image:var(--gradient-brand-muted)]' },
]

const semantic: ColorToken[] = [
  { name: 'destructive', className: 'bg-destructive' },
  { name: 'destructive-foreground', className: 'bg-destructive-foreground' },
  { name: 'success', className: 'bg-success' },
  { name: 'warning', className: 'bg-warning' },
]

const charts: ColorToken[] = [
  { name: 'chart-1', className: 'bg-chart-1' },
  { name: 'chart-2', className: 'bg-chart-2' },
  { name: 'chart-3', className: 'bg-chart-3' },
  { name: 'chart-4', className: 'bg-chart-4' },
  { name: 'chart-5', className: 'bg-chart-5' },
]

const typeTokens = ['--font-size-body', '--font-size-sm', '--font-size-xs'] as const

const radiusTokens = [
  { name: 'rounded-sm', token: '--radius-sm', role: 'Below the inner tier.' },
  { name: 'rounded-md', token: '--radius-md', role: 'Inner. Items nested in a rounded parent.' },
  { name: 'rounded-lg', token: '--radius-lg', role: 'Default atom. Buttons, inputs, badges.' },
  { name: 'rounded-xl', token: '--radius-xl', role: 'Container. Cards, menus, popovers.' },
  { name: 'rounded-2xl', token: '--radius-2xl', role: 'Hero. Modals and message bubbles.' },
  { name: 'rounded-3xl', token: '--radius-3xl', role: 'Marquee. The chat composer only.' },
] as const

const touchTokens = [
  '--touch-height-xl',
  '--touch-height-lg',
  '--touch-height-default',
  '--touch-height-sm',
  '--touch-height-control',
] as const

const iconTokens = ['--icon-size-default', '--icon-size-sm'] as const

type AsideNote = {
  icon: LucideIcon
  title: string
  description: string
}

const OpenNote = ({ icon: Icon, title, description }: AsideNote) => (
  <Alert role="note" className="max-w-3xl">
    <Icon className="size-4" />
    <AlertTitle>{title}</AlertTitle>
    <AlertDescription>{description}</AlertDescription>
  </Alert>
)

const Section = ({
  title,
  note,
  aside,
  control,
  children,
}: {
  title: string
  note?: string
  aside?: AsideNote
  control?: ReactNode
  children: ReactNode
}) => (
  <section className="flex flex-col gap-4">
    <div className="flex items-start justify-between gap-4">
      <div className="max-w-3xl">
        <h2 className="text-[length:var(--font-size-body)] font-medium">{title}</h2>
        {note && <p className="mt-1 text-[length:var(--font-size-sm)] text-muted-foreground">{note}</p>}
      </div>
      {control}
    </div>
    {aside && <OpenNote {...aside} />}
    {children}
  </section>
)

const Swatch = ({ name, className }: ColorToken) => (
  <div className="flex items-center gap-3">
    <div className={cn('size-10 shrink-0 rounded-lg border border-border', className)} />
    <span className="text-[length:var(--font-size-sm)]">{name}</span>
  </div>
)

const SwatchGrid = ({ tokens }: { tokens: readonly ColorToken[] }) => (
  <div className="grid gap-3 @min-[480px]:grid-cols-2 @min-[800px]:grid-cols-3">
    {tokens.map((token) => (
      <Swatch key={token.name} {...token} />
    ))}
  </div>
)

/** Same query as the mobile token step in src/index.css. */
const previewWidthQuery = '(width < 768px)'

/** Used value of a custom property, measured on an element so rem resolves to px. */
const useUsedValue = <T extends HTMLElement>(property: 'fontSize' | 'height' | 'borderRadius' | 'width') => {
  const ref = useRef<T | null>(null)
  const [used, setUsed] = useState('')

  useEffect(() => {
    const node = ref.current
    if (!node) {
      return
    }
    const doc = node.ownerDocument
    const read = () => setUsed(getComputedStyle(node)[property])
    let frame = 0
    const readSoon = () => {
      cancelAnimationFrame(frame)
      frame = requestAnimationFrame(read)
    }
    // Theme frames clone stylesheets into their own document. A Storybook build
    // emits those as <link> tags, so they apply after the first read, and the
    // preview never resizes when they arrive. Watch the frame document, and
    // the node, so a late sheet or a font-size change measures again.
    // force-desktop follows the preview's 768px query in its own listener;
    // reading on the next frame sees that class too.
    const boundSheets = new WeakSet<HTMLLinkElement>()
    const unbindSheets: Array<() => void> = []
    const watchSheets = () => {
      doc.querySelectorAll<HTMLLinkElement>('link[rel="stylesheet"]').forEach((link) => {
        if (boundSheets.has(link)) {
          return
        }
        boundSheets.add(link)
        link.addEventListener('load', readSoon)
        link.addEventListener('error', readSoon)
        unbindSheets.push(() => {
          link.removeEventListener('load', readSoon)
          link.removeEventListener('error', readSoon)
        })
      })
    }
    watchSheets()
    const headObserver = new MutationObserver(watchSheets)
    if (doc.head) {
      headObserver.observe(doc.head, { childList: true })
    }
    const nodeObserver = new ResizeObserver(readSoon)
    nodeObserver.observe(node)
    const viewportObserver = new ResizeObserver(readSoon)
    viewportObserver.observe(document.documentElement)
    const query = window.matchMedia(previewWidthQuery)
    query.addEventListener('change', readSoon)
    void doc.fonts?.ready.then(readSoon)
    doc.fonts?.addEventListener('loadingdone', readSoon)
    read()

    return () => {
      cancelAnimationFrame(frame)
      headObserver.disconnect()
      nodeObserver.disconnect()
      viewportObserver.disconnect()
      query.removeEventListener('change', readSoon)
      doc.fonts?.removeEventListener('loadingdone', readSoon)
      unbindSheets.forEach((unbind) => unbind())
    }
  }, [property])

  return { ref, used }
}

const TypeRow = ({ token }: { token: string }) => {
  const { ref, used } = useUsedValue<HTMLParagraphElement>('fontSize')
  return (
    <div className="flex items-baseline justify-between gap-6 border-b border-border py-3">
      <p ref={ref} style={{ fontSize: `var(${token})` }}>
        The quick brown fox
      </p>
      <div className="shrink-0 text-right">
        <div className="font-mono text-[length:var(--font-size-xs)]">{token}</div>
        <div className="text-[length:var(--font-size-xs)] text-muted-foreground">{used}</div>
      </div>
    </div>
  )
}

const RadiusRow = ({ name, token, role }: { name: string; token: string; role: string }) => {
  const { ref, used } = useUsedValue<HTMLDivElement>('borderRadius')
  return (
    <div className="flex items-center gap-4">
      <div
        ref={ref}
        className="size-14 shrink-0 border border-border bg-card"
        style={{ borderRadius: `var(${token})` }}
      />
      <div>
        <div className="text-[length:var(--font-size-sm)]">{name}</div>
        <div className="text-[length:var(--font-size-xs)] text-muted-foreground">
          {role} {used && `· ${used}`}
        </div>
      </div>
    </div>
  )
}

const Bar = ({ token, property }: { token: string; property: 'height' | 'width' }) => {
  const { ref, used } = useUsedValue<HTMLDivElement>(property)
  const style: CSSProperties =
    property === 'height' ? { height: `var(${token})` } : { width: `var(${token})`, height: `var(${token})` }
  return (
    <div className="flex items-center gap-4">
      <div ref={ref} className="w-24 shrink-0 rounded-md bg-foreground/15" style={style} />
      <div>
        <div className="font-mono text-[length:var(--font-size-xs)]">{token}</div>
        <div className="text-[length:var(--font-size-xs)] text-muted-foreground">{used}</div>
      </div>
    </div>
  )
}

const ThemeToggle = ({ theme, onChange }: { theme: 'light' | 'dark'; onChange: (theme: 'light' | 'dark') => void }) => (
  <div className="flex shrink-0 rounded-lg border border-border p-0.5" role="group" aria-label="Theme">
    {(['light', 'dark'] as const).map((value) => (
      <button
        key={value}
        type="button"
        aria-pressed={theme === value}
        onClick={() => onChange(value)}
        className={cn(
          'cursor-pointer rounded-md border-0 px-2.5 py-1 text-[length:var(--font-size-xs)]',
          theme === value ? 'bg-foreground text-background' : 'bg-transparent text-muted-foreground',
        )}
      >
        {value === 'light' ? 'Light' : 'Dark'}
      </button>
    ))}
  </div>
)

/**
 * Each theme is its own document. A wrapper cannot opt back out of `dark` on
 * the preview `<html>`, because the color tokens inherit. Shadow values are
 * also resolved on `:root`, so elevation only lifts when `dark` is on the
 * document element.
 *
 * The frame sits inside the page padding, so its viewport can drop below
 * 768px while the preview is still on the desktop step. `force-desktop`
 * follows the preview query, the same one Radius and Touch size use, and the
 * tokens themselves stay the live variables from src/index.css.
 */
const ThemeFrame = ({ theme, label, children }: { theme: 'light' | 'dark'; label: string; children: ReactNode }) => {
  const iframeRef = useRef<HTMLIFrameElement>(null)
  const [mountNode, setMountNode] = useState<HTMLElement | null>(null)

  useLayoutEffect(() => {
    const iframe = iframeRef.current
    const doc = iframe?.contentDocument
    if (!iframe || !doc) {
      return
    }

    const base = doc.createElement('base')
    base.href = document.baseURI
    doc.head.replaceChildren(base)

    const mirrorStyles = () => {
      doc.head.querySelectorAll('[data-foundations-style]').forEach((node) => node.remove())
      document.querySelectorAll('link[rel="stylesheet"], style').forEach((node) => {
        const clone = node.cloneNode(true) as HTMLElement
        clone.setAttribute('data-foundations-style', '')
        doc.head.appendChild(clone)
      })
      let frameStyle = doc.getElementById('foundations-frame')
      if (!frameStyle) {
        frameStyle = doc.createElement('style')
        frameStyle.id = 'foundations-frame'
      }
      frameStyle.textContent = 'html, body { margin: 0; height: auto !important; overflow: hidden !important; }'
      doc.head.appendChild(frameStyle)
    }
    mirrorStyles()

    doc.body.style.margin = '0'
    const mount = doc.createElement('div')
    doc.body.replaceChildren(mount)

    // Measure the content, not the body. The body grows with the iframe, so
    // measuring it feeds the height back into itself and the panel eases down
    // a few pixels on every theme change.
    const resize = () => {
      const next = Math.ceil(mount.getBoundingClientRect().height)
      if (next < 1 || iframe.style.height === `${next}px`) {
        return
      }
      iframe.style.height = `${next}px`
    }
    const observer = new ResizeObserver(resize)
    observer.observe(mount)
    const headObserver = new MutationObserver(mirrorStyles)
    headObserver.observe(document.head, { childList: true, subtree: true, characterData: true })
    void doc.fonts?.ready.then(resize)
    setMountNode(mount)

    return () => {
      observer.disconnect()
      headObserver.disconnect()
      setMountNode(null)
    }
  }, [])

  useLayoutEffect(() => {
    const query = window.matchMedia(previewWidthQuery)
    const apply = () => {
      const doc = iframeRef.current?.contentDocument
      if (!doc) {
        return
      }
      const desktop = !query.matches
      doc.documentElement.className = [theme === 'dark' ? 'dark' : '', desktop ? 'force-desktop' : '']
        .filter(Boolean)
        .join(' ')
      doc.documentElement.style.colorScheme = theme
    }
    apply()
    query.addEventListener('change', apply)
    return () => query.removeEventListener('change', apply)
  }, [theme])

  return (
    <>
      <iframe
        ref={iframeRef}
        title={`${label}, ${theme} theme`}
        tabIndex={-1}
        className="block w-full overflow-hidden rounded-xl border border-border bg-background"
      />
      {mountNode
        ? createPortal(<div className="@container bg-background p-8 text-foreground">{children}</div>, mountNode)
        : null}
    </>
  )
}

const ThemedSection = ({
  title,
  note,
  aside,
  children,
}: {
  title: string
  note?: string
  aside?: AsideNote
  children: ReactNode
}) => {
  const [theme, setTheme] = useState<'light' | 'dark'>('light')
  return (
    <Section title={title} note={note} aside={aside} control={<ThemeToggle theme={theme} onChange={setTheme} />}>
      <ThemeFrame theme={theme} label={title}>
        {children}
      </ThemeFrame>
    </Section>
  )
}

const Foundations = () => (
  <div className="min-h-screen bg-background px-6 py-10 text-foreground">
    <div className="mx-auto flex max-w-5xl flex-col gap-12">
      <header className="max-w-3xl">
        <h1 className="font-heading text-2xl font-medium">Foundations</h1>
        <p className="mt-3 text-[length:var(--font-size-body)] text-muted-foreground">
          A reference for the tokens that style the interface.
        </p>
      </header>

      <Section title="Naming" note="How a token name becomes a utility.">
        <dl className="grid gap-3 text-[length:var(--font-size-sm)] sm:grid-cols-2">
          <div className="rounded-xl border border-border bg-card px-4 py-3">
            <dt className="font-mono text-[length:var(--font-size-xs)]">bg-background text-foreground</dt>
            <dd className="mt-1 text-muted-foreground">Color, from --color-*</dd>
          </div>
          <div className="rounded-xl border border-border bg-card px-4 py-3">
            <dt className="font-mono text-[length:var(--font-size-xs)]">rounded-lg</dt>
            <dd className="mt-1 text-muted-foreground">Radius tier, from --radius-*</dd>
          </div>
          <div className="rounded-xl border border-border bg-card px-4 py-3">
            <dt className="font-mono text-[length:var(--font-size-xs)]">text-[length:var(--font-size-body)]</dt>
            <dd className="mt-1 text-muted-foreground">Responsive type</dd>
          </div>
          <div className="rounded-xl border border-border bg-card px-4 py-3">
            <dt className="font-mono text-[length:var(--font-size-xs)]">h-[var(--touch-height-default)]</dt>
            <dd className="mt-1 text-muted-foreground">Responsive control height</dd>
          </div>
        </dl>
      </Section>

      <ThemedSection title="Neutrals" note="Surfaces, text, and borders.">
        <SwatchGrid tokens={neutrals} />
      </ThemedSection>

      <ThemedSection title="Brand" note="Brand colors and gradients.">
        <SwatchGrid tokens={brand} />
      </ThemedSection>

      <ThemedSection
        title="Semantic"
        note="Status colors."
        aside={{
          icon: Palette,
          title: 'Not settled',
          description: 'success and warning are still the default values.',
        }}
      >
        <SwatchGrid tokens={semantic} />
      </ThemedSection>

      <ThemedSection
        title="Chart"
        note="Colors for charts and citations."
        aside={{
          icon: ChartColumn,
          title: 'Not settled',
          description: 'These stops are still the default chart palette.',
        }}
      >
        <SwatchGrid tokens={charts} />
      </ThemedSection>

      <ThemedSection
        title="Type"
        note="Text sizes and the display face."
        aside={{
          icon: Type,
          title: 'Sizes still split',
          description:
            "text-sm, text-xs, and text-base are still widely used and don't follow these sizes. Display has no token yet.",
        }}
      >
        <div className="rounded-xl border border-border bg-card px-4">
          {typeTokens.map((token) => (
            <TypeRow key={token} token={token} />
          ))}
          <div className="flex items-baseline justify-between gap-6 py-3">
            <p className="font-heading text-2xl font-medium">Display</p>
            <div className="shrink-0 text-right text-[length:var(--font-size-xs)] text-muted-foreground">
              font-heading · text-2xl
            </div>
          </div>
        </div>
      </ThemedSection>

      <Section title="Radius" note="Corner sizes.">
        <div className="grid gap-4 sm:grid-cols-2">
          {radiusTokens.map((tier) => (
            <RadiusRow key={tier.name} {...tier} />
          ))}
        </div>
      </Section>

      <Section
        title="Touch size"
        note="Control and icon sizes."
        aside={{
          icon: Pointer,
          title: 'Fixed sizes',
          description: "Button xs and icon-xs stay a fixed 28px and don't use these sizes.",
        }}
      >
        <div className="grid gap-6 sm:grid-cols-2">
          <div className="flex flex-col gap-3">
            {touchTokens.map((token) => (
              <Bar key={token} token={token} property="height" />
            ))}
          </div>
          <div className="flex flex-col gap-3">
            {iconTokens.map((token) => (
              <Bar key={token} token={token} property="width" />
            ))}
          </div>
        </div>
      </Section>

      <ThemedSection title="Elevation" note="Shadows that lift a surface.">
        <div className="flex flex-wrap gap-4">
          {['shadow-sm', 'shadow-md', 'shadow-lg', 'shadow-glow', 'shadow-glow-sm', 'shadow-glow-strong'].map(
            (name) => (
              <div key={name} className={cn('rounded-xl bg-card px-4 py-6 text-[length:var(--font-size-xs)]', name)}>
                {name}
              </div>
            ),
          )}
        </div>
      </ThemedSection>
    </div>
  </div>
)

const meta = {
  title: 'Foundations',
  parameters: {
    layout: 'fullscreen',
    docs: {
      description: {
        component: 'A reference for the tokens that style the interface.',
      },
    },
  },
} satisfies Meta

export default meta
type Story = StoryObj<typeof meta>

export const Reference: Story = {
  render: () => <Foundations />,
}
