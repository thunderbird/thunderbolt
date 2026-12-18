/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { createContext, useContext, type ReactNode } from 'react'

/**
 * How a `DetailPanel` draws itself: as the slide-in panel beside its list (the default), or as a page in
 * the list's place, headed by a back link to it — how Settings shows an item inside its modal.
 */
export type DetailPresentation =
  | { kind: 'panel' }
  /** `onBack` replaces the panel's own close as the back link's action, for a step inside a flow. */
  | { kind: 'page'; backLabel: string; onBack?: () => void }

const DetailPresentationContext = createContext<DetailPresentation>({ kind: 'panel' })

/** Draw the `DetailPanel`s below as pages; `backLabel` names the list their back link returns to. */
export const DetailPageScope = ({ backLabel, children }: { backLabel: string; children: ReactNode }) => (
  <DetailPresentationContext value={{ kind: 'page', backLabel }}>{children}</DetailPresentationContext>
)

/** The presentation the nearest `DetailPageScope` asks for, or the panel outside one. */
export const useDetailPresentation = () => useContext(DetailPresentationContext)

/**
 * Mark the `DetailPanel`s below as a step inside a flow (a provider's form, reached from the new-connection
 * picker). Drawn as pages, their back link goes one step up, to `label` via `onBack`, instead of leaving the
 * flow, and the form footer's own step-back arrow steps aside (see `DetailStepBack`). Panels are unaffected:
 * they have no back link, so the footer arrow is their way back.
 */
export const DetailParentScope = ({
  label,
  onBack,
  children,
}: {
  label: string
  onBack: () => void
  children: ReactNode
}) => {
  const presentation = useDetailPresentation()
  if (presentation.kind !== 'page') {
    return <>{children}</>
  }
  return (
    <DetailPresentationContext value={{ kind: 'page', backLabel: label, onBack }}>{children}</DetailPresentationContext>
  )
}
