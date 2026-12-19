/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/* global window, crypto, getComputedStyle, innerHeight, innerWidth, document, clearTimeout, setTimeout,
   CSS, Element, location, HTMLInputElement, HTMLTextAreaElement, scrollX, scrollY */

// Evaluated inside an untrusted page by the privileged native adapter. This
// exposes observations only; it grants the page no IPC or native capabilities.
;(() => {
  if (window.__thunderboltBrowserDriver) return
  // getRandomValues also works on plain HTTP pages, where randomUUID is unavailable.
  const documentId = Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) =>
    byte.toString(16).padStart(2, '0'),
  ).join('')
  const refs = new Map()
  const ids = new WeakMap()
  let sequence = 0
  let picker = null
  /** The app's words for naming an element while picking; null when the app sent none, and no tag is drawn. */
  let pickerLabels = null
  let picked = null
  let cursorTimer
  let highlightTimer
  const compact = (value, limit = 500) =>
    String(value || '')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, limit)
  const rectOf = (element) => {
    const rect = element.getBoundingClientRect()
    return { x: rect.x, y: rect.y, width: rect.width, height: rect.height }
  }
  const visible = (element) => {
    const rect = element.getBoundingClientRect()
    const style = getComputedStyle(element)
    return (
      rect.width > 0 &&
      rect.height > 0 &&
      rect.bottom > 0 &&
      rect.right > 0 &&
      rect.top < innerHeight &&
      rect.left < innerWidth &&
      style.visibility !== 'hidden' &&
      style.display !== 'none'
    )
  }
  const refOf = (element) => {
    if (!ids.has(element)) {
      const ref = `${documentId}:${++sequence}`
      ids.set(element, ref)
      refs.set(ref, element)
    }
    const ref = ids.get(element)
    // A framework can detach a node during one snapshot and reattach it before the next.
    refs.set(ref, element)
    return ref
  }
  const nameOf = (element) => {
    const root = element.getRootNode()
    const labelledBy = element
      .getAttribute('aria-labelledby')
      ?.split(/\s+/)
      .map((id) => root.getElementById?.(id)?.textContent)
      .join(' ')
    const labels = element.labels
      ? Array.from(element.labels)
          .map((label) => label.textContent)
          .join(' ')
      : ''
    return compact(
      element.getAttribute('aria-label') ||
        labelledBy ||
        labels ||
        element.getAttribute('alt') ||
        element.getAttribute('placeholder') ||
        element.innerText ||
        element.getAttribute('title'),
    )
  }
  const roleOf = (element) =>
    element.getAttribute('role') ||
    {
      a: 'link',
      button: 'button',
      textarea: 'textbox',
      select: 'combobox',
      option: 'option',
      img: 'img',
      h1: 'heading',
      h2: 'heading',
      h3: 'heading',
      iframe: 'iframe',
    }[element.localName] ||
    (element.localName === 'input'
      ? { checkbox: 'checkbox', radio: 'radio', button: 'button', submit: 'button' }[element.type] || 'textbox'
      : element.localName)
  const describe = (element) => ({
    ref: refOf(element),
    tag: element.localName,
    role: roleOf(element),
    name: nameOf(element),
    text: compact(element.innerText, 1000),
    rect: rectOf(element),
    ...('value' in element && element.type !== 'password' ? { value: compact(element.value, 1000) } : {}),
  })
  const overlay = document.createElement('div')
  overlay.setAttribute('data-thunderbolt-browser-overlay', '')
  overlay.style.cssText =
    'all:initial!important;position:fixed!important;inset:0!important;pointer-events:none!important;z-index:2147483647!important;'
  const shadow = overlay.attachShadow({ mode: 'closed' })
  const pointer = document.createElement('div')
  pointer.style.cssText =
    'display:none;position:fixed;width:24px;height:30px;margin-left:-2px;margin-top:-2px;transform-origin:2px 2px;pointer-events:none;filter:drop-shadow(0 1px 2px #1118);transition:left .12s ease,top .12s ease;'
  // Brand purple, raspberry, and amber stay visible against both light and dark pages.
  pointer.innerHTML = `<svg width="24" height="30" viewBox="0 0 24 30" aria-hidden="true">
    <defs><linearGradient id="thunderbolt-agent-cursor" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0" stop-color="#6a00b1"/>
      <stop offset=".5" stop-color="#c12d6c"/>
      <stop offset="1" stop-color="#ab5e17"/>
    </linearGradient></defs>
    <path d="M3.5 2.6Q2 1.5 2 3.4V22.6Q2 24.5 3.4 23.2L8.1 18.8Q8.7 18.2 9.1 19L13.1 26.6Q13.7 27.8 14.9 27.2L16.3 26.5Q17.5 25.9 16.9 24.7L13.1 17.6Q12.7 16.8 13.6 16.8H20Q21.9 16.8 20.4 15.6Z" fill="url(#thunderbolt-agent-cursor)" stroke="white" stroke-width="1.7" stroke-linejoin="round" stroke-linecap="round"/>
  </svg>`
  // The app's agent indigo (`--color-agent` in index.css): the outline and its tag read on both light and dark pages.
  const agentColor = '#4b4fd0'
  const highlight = document.createElement('div')
  highlight.style.cssText = `display:none;position:fixed;box-sizing:border-box;border:2px solid ${agentColor};background:${agentColor}1f;border-radius:3px;pointer-events:none;`
  const tag = document.createElement('div')
  tag.style.cssText = `display:none;position:fixed;box-sizing:border-box;max-width:calc(100vw - 8px);padding:2px 7px;border-radius:4px;background:${agentColor};color:#fff;font:600 11px/16px system-ui,-apple-system,sans-serif;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;pointer-events:none;`
  shadow.append(highlight, pointer, tag)
  const mount = () => {
    if (!overlay.isConnected) document.documentElement.append(overlay)
  }
  // The page chooses the tag and role strings looked up here, so the tables carry no inherited keys like `constructor`.
  const lookup = (entries) => Object.assign(Object.create(null), entries)
  const kindByTag = lookup({
    p: 'paragraph',
    h1: 'heading',
    h2: 'heading',
    h3: 'heading',
    h4: 'heading',
    h5: 'heading',
    h6: 'heading',
    a: 'link',
    button: 'button',
    img: 'image',
    picture: 'image',
    svg: 'image',
    canvas: 'image',
    video: 'image',
    ul: 'list',
    ol: 'list',
    li: 'listItem',
    table: 'table',
    input: 'field',
    textarea: 'field',
    select: 'field',
    span: 'text',
    strong: 'text',
    em: 'text',
    b: 'text',
    i: 'text',
    small: 'text',
    code: 'text',
    label: 'text',
    section: 'section',
    article: 'section',
    main: 'section',
    nav: 'section',
    header: 'section',
    footer: 'section',
    aside: 'section',
    form: 'section',
  })
  const kindByRole = lookup({
    heading: 'heading',
    link: 'link',
    button: 'button',
    img: 'image',
    list: 'list',
    listitem: 'listItem',
    table: 'table',
    textbox: 'field',
    combobox: 'field',
    checkbox: 'field',
    radio: 'field',
  })
  /** Which word names an element to the user: what it is, by its role or tag, not how the page styles it. */
  const kindOf = (element) =>
    kindByRole[element.getAttribute('role')] ||
    (element.localName === 'input' && ['button', 'submit', 'reset'].includes(element.type)
      ? 'button'
      : kindByTag[element.localName]) ||
    'element'
  /** Outline an element and, given words for it, name it in a tag above its corner. */
  const mark = (element, text) => {
    mount()
    const rect = rectOf(element)
    Object.assign(highlight.style, {
      display: 'block',
      left: `${rect.x}px`,
      top: `${rect.y}px`,
      width: `${rect.width}px`,
      height: `${rect.height}px`,
    })
    if (!text) {
      tag.style.display = 'none'
      return
    }
    tag.textContent = text
    tag.style.display = 'block'
    const { width, height } = tag.getBoundingClientRect()
    // Above the box when there is room, else inside its top edge; never off the screen.
    const above = rect.y - height - 2
    tag.style.left = `${Math.min(Math.max(0, rect.x), Math.max(0, innerWidth - width))}px`
    tag.style.top = `${above >= 0 ? above : Math.min(rect.y + 2, Math.max(0, innerHeight - height))}px`
  }
  const unmark = () => {
    highlight.style.display = 'none'
    tag.style.display = 'none'
  }
  const cursor = (x, y, click = false) => {
    mount()
    clearTimeout(cursorTimer)
    pointer.style.display = 'block'
    pointer.style.left = `${x}px`
    pointer.style.top = `${y}px`
    pointer.style.transform = click ? 'scale(.8)' : 'none'
    cursorTimer = setTimeout(() => {
      pointer.style.display = 'none'
    }, 2200)
  }
  const selectorOf = (element) =>
    element.id
      ? `#${CSS.escape(element.id)}`
      : `${element.localName}${element.getAttribute('name') ? `[name=${JSON.stringify(element.getAttribute('name'))}]` : ''}`
  const selectionProperties = ['user-select', '-webkit-user-select', '-webkit-touch-callout']
  /** What the page itself had set on its root, so ending a pick puts it back rather than clearing it. */
  let heldSelection = null
  /** Holding a finger on text starts Android's text selection; while picking, a press must not select anything. */
  const holdSelection = (hold) => {
    const root = document.documentElement.style
    if (hold && !heldSelection) {
      heldSelection = selectionProperties.map((property) => [
        property,
        root.getPropertyValue(property),
        root.getPropertyPriority(property),
      ])
      for (const property of selectionProperties) root.setProperty(property, 'none', 'important')
    } else if (!hold && heldSelection) {
      for (const [property, value, priority] of heldSelection) {
        if (value) root.setProperty(property, value, priority)
        else root.removeProperty(property)
      }
      heldSelection = null
    }
  }
  const stopPicker = (confirmed = false) => {
    picker = null
    pickerLabels = null
    holdSelection(false)
    clearTimeout(highlightTimer)
    // A tap commits the pick the moment the finger lifts, so keep the box up long enough to see what was taken.
    if (confirmed) {
      highlightTimer = setTimeout(unmark, 600)
      return
    }
    unmark()
  }
  const targetOf = (event) => {
    const path = event.composedPath().filter((entry) => entry instanceof Element && entry !== overlay)
    // A press near text can land on an element with no box of its own; take the closest ancestor that has one.
    return (
      path.find((entry) => {
        const rect = entry.getBoundingClientRect()
        return rect.width > 0 && rect.height > 0
      }) ?? path[0]
    )
  }
  const pointerMove = (event) => {
    if (!picker) return
    const element = targetOf(event)
    if (!element) return
    mark(element, pickerLabels && (pickerLabels[kindOf(element)] || pickerLabels.element))
  }
  const preventPickAction = (event) => {
    if (!picker) return
    event.preventDefault()
    event.stopImmediatePropagation()
  }
  const pickClick = (event) => {
    if (!picker) return
    const element = targetOf(event)
    preventPickAction(event)
    if (!element) return
    const info = describe(element)
    picked = {
      requestId: picker,
      url: location.href.slice(0, 8192),
      title: compact(document.title, 500),
      element: {
        id: info.ref,
        label: info.name || info.role,
        text: info.text || info.name,
        rect: info.rect,
        data: {
          selector: selectorOf(element),
          tag: info.tag,
          role: info.role,
          ...(element.href ? { href: compact(element.href, 2048) } : {}),
        },
      },
    }
    stopPicker(true)
  }
  document.addEventListener('pointermove', pointerMove, true)
  // A finger has no hover, so its touch-down is the only moment before the pick that can show the target.
  document.addEventListener('pointerdown', pointerMove, true)
  for (const event of ['pointerdown', 'mousedown', 'mouseup', 'pointerup', 'dblclick', 'contextmenu', 'selectstart']) {
    document.addEventListener(event, preventPickAction, true)
  }
  document.addEventListener('click', pickClick, true)
  document.addEventListener(
    'keydown',
    (event) => {
      if (picker && event.key === 'Escape') {
        preventPickAction(event)
        picked = { requestId: picker, cancelled: true }
        stopPicker()
      }
    },
    true,
  )
  const elementAt = (x, y) => {
    let hit = document.elementFromPoint(x, y)
    while (hit?.shadowRoot?.elementFromPoint) {
      const inner = hit.shadowRoot.elementFromPoint(x, y)
      if (!inner || inner === hit) break
      hit = inner
    }
    return hit
  }
  const prepare = (
    action,
    focus = (element) => element.focus({ preventScroll: true }),
    activeElement = () => document.activeElement,
  ) => {
    if (picker) throw new Error('Finish or cancel element selection before controlling the browser.')
    let element
    if (action.ref) {
      element = refs.get(action.ref)
      if (!element?.isConnected) throw new Error('Stale element reference. Take a new browser snapshot.')
      element.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' })
      if (!visible(element)) throw new Error('Element is not visible.')
      if (element.matches(':disabled') || element.getAttribute('aria-disabled') === 'true')
        throw new Error('Element is disabled.')
    }
    if (action.type === 'type') {
      element ||= activeElement()
      while (element?.shadowRoot?.activeElement) element = element.shadowRoot.activeElement
      const focusedFrame = !action.ref && (element?.localName === 'iframe' || element?.localName === 'frame')
      // A coordinate click can focus an editable field inside a cross-origin frame. Preserve that
      // native focus: focusing the outer frame again can blur the field we cannot inspect from here.
      if (!focusedFrame) {
        if (
          !(
            (element instanceof HTMLInputElement &&
              ['text', 'search', 'tel', 'url', 'email', 'password', 'number'].includes(element.type)) ||
            element instanceof HTMLTextAreaElement ||
            element?.isContentEditable
          )
        ) {
          throw new Error('Focus an editable element before typing.')
        }
        if (element.readOnly || element.matches(':disabled') || element.getAttribute('aria-disabled') === 'true')
          throw new Error('Element is not editable.')
        focus(element)
      }
    }
    if (element) {
      const rect = rectOf(element)
      const x = Math.max(0, rect.x) + (Math.min(innerWidth, rect.x + rect.width) - Math.max(0, rect.x)) / 2
      const y = Math.max(0, rect.y) + (Math.min(innerHeight, rect.y + rect.height) - Math.max(0, rect.y)) / 2
      const hit = elementAt(x, y)
      if (
        action.type === 'click' &&
        (!hit || (hit !== element && !element.contains(hit) && hit.getRootNode()?.host !== element))
      ) {
        throw new Error('Element is covered by another element. Take a new snapshot or click a visible coordinate.')
      }
      return { x, y }
    }
    const x = action.x ?? innerWidth / 2
    const y = action.y ?? innerHeight / 2
    if (!Number.isFinite(x) || !Number.isFinite(y) || x < 0 || y < 0 || x >= innerWidth || y >= innerHeight) {
      throw new Error('Coordinates must be inside the current viewport.')
    }
    return { x, y }
  }
  /** The first heading on screen: snapshots read the whole page, so this stands in for the place the agent starts. */
  const readingTarget = () => {
    for (const selector of ['h1', 'h2']) {
      const heading = Array.from(document.querySelectorAll(selector)).find(visible)
      if (heading) return heading
    }
  }
  /** Flash the agent's reading note where the page begins; it never competes with the user's own selection. */
  const markReading = (text) => {
    const heading = picker ? null : readingTarget()
    if (!heading) return
    mark(heading, text)
    clearTimeout(highlightTimer)
    highlightTimer = setTimeout(unmark, 1800)
  }
  const snapshot = (labels) => {
    const elements = []
    const query =
      'a[href],button,input:not([type=hidden]),textarea,select,[role],[tabindex],[contenteditable=true],h1,h2,h3,img[alt],iframe'
    const visit = (root) => {
      for (const element of root.querySelectorAll(query)) {
        if (elements.length >= 250) return
        if (element !== overlay && visible(element)) elements.push(describe(element))
      }
      for (const element of root.querySelectorAll('*')) {
        if (elements.length >= 250) return
        if (element.shadowRoot) visit(element.shadowRoot)
      }
    }
    visit(document)
    for (const [ref, element] of refs) if (!element.isConnected) refs.delete(ref)
    if (labels?.reading) markReading(labels.reading)
    return {
      url: location.href.slice(0, 8192),
      title: compact(document.title, 500),
      documentId,
      viewport: { width: innerWidth, height: innerHeight, scrollX, scrollY },
      text: (document.body?.innerText || '').slice(0, 24000),
      elements,
      warnings: document.querySelector('iframe')
        ? ['Frame contents are not included in DOM references. Use a screenshot and coordinates for frames.']
        : [],
    }
  }
  window.__thunderboltBrowserDriver = {
    snapshot,
    prepare,
    cursor,
    setPicker: (enabled, requestId, labels = null) => {
      if (enabled) {
        picker = requestId
        pickerLabels = labels
        picked = null
        // A confirmed pick's delayed hide must not take down the box of the selection that follows it.
        clearTimeout(highlightTimer)
        unmark()
        holdSelection(true)
        mount()
      } else if (picker === requestId) stopPicker()
      return true
    },
    takePick: (requestId) => {
      if (!picked || picked.requestId !== requestId) return picker === requestId ? null : { cancelled: true }
      const result = picked
      picked = null
      return result
    },
  }
})()
