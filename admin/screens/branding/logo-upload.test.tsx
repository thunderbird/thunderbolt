/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import '@testing-library/jest-dom'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, mock } from 'bun:test'
import { getFormatters } from '@/i18n/format'
import { brandingLogoMaxBytes } from '@shared/branding'
import { logoAccept, LogoUpload } from './logo-upload'

describe('LogoUpload', () => {
  afterEach(() => {
    cleanup()
  })

  it('invites a drop or browse when empty, limited to the logo types', () => {
    render(<LogoUpload id="logo" label="Light logo" mode="light" />)
    expect(
      screen.getByText(`SVG, PNG, WebP or JPEG, up to ${getFormatters('en').fileSize(brandingLogoMaxBytes)}`),
    ).toBeInTheDocument()
    expect(document.getElementById('logo')).toHaveAttribute('accept', logoAccept)
    expect(logoAccept).toBe('image/svg+xml,image/png,image/webp,image/jpeg')
  })

  it('previews a chosen file with Replace and Remove', () => {
    const onRemove = mock(() => {})
    render(
      <LogoUpload
        id="logo"
        label="Light logo"
        mode="light"
        file={{ src: 'data:image/png;base64,', name: 'acme.png', size: 2048 }}
        onRemove={onRemove}
      />,
    )
    expect(screen.getByAltText('Light logo')).toBeInTheDocument()
    expect(screen.getByText('acme.png')).toBeInTheDocument()
    expect(screen.getByText('Replace')).toBeInTheDocument()
    expect(screen.getByLabelText('Upload Light logo')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Remove Light logo' }))
    expect(onRemove).toHaveBeenCalled()
  })

  it('hands over the chosen file', () => {
    const onSelect = mock((_file: File) => {})
    render(<LogoUpload id="logo" label="Light logo" mode="light" onSelect={onSelect} />)
    const file = new File(['<svg/>'], 'acme.svg', { type: 'image/svg+xml' })
    fireEvent.change(document.getElementById('logo') as HTMLInputElement, { target: { files: [file] } })
    expect(onSelect).toHaveBeenCalledWith(file)
  })

  it('takes a dropped file', () => {
    const onSelect = mock((_file: File) => {})
    render(<LogoUpload id="logo" label="Light logo" mode="light" onSelect={onSelect} />)
    const file = new File(['<svg/>'], 'acme.svg', { type: 'image/svg+xml' })
    const target = document.getElementById('logo')!.closest('label') as HTMLElement
    fireEvent.drop(target, { dataTransfer: { files: [file] } })
    expect(onSelect).toHaveBeenCalledWith(file)
  })
})
