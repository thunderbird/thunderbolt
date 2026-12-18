/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/* global window, crypto, getComputedStyle, innerHeight, innerWidth, document, clearTimeout, setTimeout,
   CSS, Element, location, HTMLInputElement, HTMLTextAreaElement, scrollX, scrollY,
   Event, InputEvent, KeyboardEvent, MouseEvent, PointerEvent, getSelection */

// Evaluated inside an untrusted page by the privileged native adapter. This
// exposes observations and synthetic (isTrusted: false) input; it grants the page no IPC or native capabilities.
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
  const highlight = document.createElement('div')
  highlight.style.cssText =
    'display:none;position:fixed;box-sizing:border-box;border:2px solid #7965ff;background:#7965ff22;border-radius:3px;pointer-events:none;'
  shadow.append(highlight, pointer)
  const mount = () => {
    if (!overlay.isConnected) document.documentElement.append(overlay)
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
    holdSelection(false)
    clearTimeout(highlightTimer)
    // A tap commits the pick the moment the finger lifts, so keep the box up long enough to see what was taken.
    if (confirmed) {
      highlightTimer = setTimeout(() => (highlight.style.display = 'none'), 600)
      return
    }
    highlight.style.display = 'none'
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
    mount()
    const rect = rectOf(element)
    Object.assign(highlight.style, {
      display: 'block',
      left: `${rect.x}px`,
      top: `${rect.y}px`,
      width: `${rect.width}px`,
      height: `${rect.height}px`,
    })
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
  const isTextField = (element) =>
    (element instanceof HTMLInputElement &&
      ['text', 'search', 'tel', 'url', 'email', 'password', 'number'].includes(element.type)) ||
    element instanceof HTMLTextAreaElement ||
    Boolean(element?.isContentEditable)
  const isLocked = (element) =>
    element.readOnly || element.matches(':disabled') || element.getAttribute('aria-disabled') === 'true'
  // Focus moves through the caller's tracker; null clears focus.
  const defaultFocus = (element) => {
    if (element) element.focus({ preventScroll: true })
    else deepActive(() => document.activeElement)?.blur?.()
  }
  const prepare = (action, focus = defaultFocus, activeElement = () => document.activeElement) => {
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
        if (!isTextField(element)) throw new Error('Focus an editable element before typing.')
        if (isLocked(element)) throw new Error('Element is not editable.')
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
  const snapshot = () => {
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
  const focusableSelector =
    'a[href],button,input:not([type=hidden]),textarea,select,[tabindex]:not([tabindex="-1"]),[contenteditable=true]'
  const mouseInit = (x, y, extra = {}) => ({
    bubbles: true,
    cancelable: true,
    composed: true,
    view: window,
    clientX: x,
    clientY: y,
    ...extra,
  })
  const pointerEvent = (type, x, y, extra = {}) =>
    new (typeof PointerEvent === 'function' ? PointerEvent : MouseEvent)(
      type,
      mouseInit(x, y, { pointerId: 1, pointerType: 'mouse', isPrimary: true, ...extra }),
    )
  const deepActive = (activeElement) => {
    let element = activeElement()
    while (element?.shadowRoot?.activeElement) element = element.shadowRoot.activeElement
    return element
  }
  // Whether an element can move further in the direction asked. Checked per axis from layout, not by reading the
  // position after scrolling, because `scroll-behavior: smooth` animates instead of moving at once.
  const canScroll = (element, dx, dy) => {
    const room = (offset, client, scroll, delta) => (delta > 0 ? offset + client < scroll - 1 : delta < 0 && offset > 0)
    const { overflowY, overflowX } = getComputedStyle(element)
    return (
      (dy !== 0 &&
        /auto|scroll/.test(overflowY) &&
        room(element.scrollTop, element.clientHeight, element.scrollHeight, dy)) ||
      (dx !== 0 &&
        /auto|scroll/.test(overflowX) &&
        room(element.scrollLeft, element.clientWidth, element.scrollWidth, dx))
    )
  }
  // The container under the point that can scroll the requested way (a horizontal carousel must not swallow a
  // vertical scroll), else the page itself.
  const scrollerFor = (start, dx, dy) => {
    for (
      let element = start;
      element && element !== document.documentElement && element !== document.body;
      element = element.parentElement || element.getRootNode()?.host
    ) {
      if (canScroll(element, dx, dy)) return element
    }
    return window
  }
  const scrollBy = (target, dx, dy) => {
    try {
      target.scrollBy({ left: dx, top: dy, behavior: 'instant' })
    } catch {
      /* WebKit before 15.4 rejects the 'instant' behavior. */
      target.scrollBy(dx, dy)
    }
  }
  // Replace [start, end) with text the way typing would, using the prototype setter so a framework that
  // tracks `value` on the instance (React) still sees the change on the input event.
  const edit = (element, text, { clear = false, key = '' } = {}) => {
    if (element.isContentEditable) {
      const selection = getSelection()
      if (clear) {
        const range = document.createRange()
        range.selectNodeContents(element)
        selection.removeAllRanges()
        selection.addRange(range)
      }
      if (text) document.execCommand('insertText', false, text)
      else if (clear || key) document.execCommand(key === 'Delete' ? 'forwardDelete' : 'delete')
      return
    }
    const proto = element instanceof HTMLInputElement ? HTMLInputElement.prototype : HTMLTextAreaElement.prototype
    const setter = Object.getOwnPropertyDescriptor(proto, 'value').set
    let start = clear ? 0 : (element.selectionStart ?? element.value.length)
    let end = clear ? element.value.length : (element.selectionEnd ?? start)
    // Only a delete key removes the neighbor of a bare caret; typing empty text changes nothing.
    if (!text && key && start === end) {
      if (key === 'Backspace') start = Math.max(0, start - 1)
      else end = Math.min(element.value.length, end + 1)
    }
    if (!text && start === end) return
    const inputType = text ? 'insertText' : key === 'Delete' ? 'deleteContentForward' : 'deleteContentBackward'
    const before = new InputEvent('beforeinput', {
      bubbles: true,
      cancelable: true,
      composed: true,
      inputType,
      data: text || null,
    })
    if (!element.dispatchEvent(before)) throw new Error('The page rejected the input.')
    setter.call(element, element.value.slice(0, start) + text + element.value.slice(end))
    try {
      element.setSelectionRange(start + text.length, start + text.length)
    } catch {
      /* Numeric and email inputs have no selection API. */
    }
    element.dispatchEvent(new InputEvent('input', { bubbles: true, composed: true, inputType, data: text || null }))
  }
  const focusables = () =>
    Array.from(document.querySelectorAll(focusableSelector)).filter(
      (element) => visible(element) && !element.matches(':disabled') && element.tabIndex >= 0,
    )
  const chord = (key) => {
    const parts = key.split('+')
    const name = parts.pop() || '+'
    const flags = new Set(parts.map((part) => part.toLowerCase()))
    return {
      key: name,
      ctrlKey: flags.has('control') || flags.has('ctrl'),
      metaKey: flags.has('meta') || flags.has('command'),
      altKey: flags.has('alt') || flags.has('option'),
      shiftKey: flags.has('shift'),
    }
  }
  // Default scrolling for keys on a page with nothing editable focused: [dx, dy] in CSS pixels.
  const scrollKeys = {
    ArrowDown: () => [0, 40],
    ArrowUp: () => [0, -40],
    PageDown: () => [0, innerHeight * 0.9],
    PageUp: () => [0, -innerHeight * 0.9],
    End: () => [0, 1],
    Home: () => [0, -1],
  }
  // A synthetic key event never triggers the browser's own key behavior, so the common defaults are done here.
  const keyDefault = (element, init, focus) => {
    const { key } = init
    const editable = isTextField(element) && !isLocked(element)
    if ((init.ctrlKey || init.metaKey) && key.toLowerCase() === 'a' && editable) {
      if (element.select) element.select()
      else getSelection().selectAllChildren(element)
    } else if (key === 'Enter') {
      const multiline = element instanceof HTMLTextAreaElement || element.isContentEditable
      if (multiline) {
        if (editable) edit(element, '\n')
      } else if (element instanceof HTMLInputElement && element.form && isTextField(element)) {
        // Implicit submission activates the form's default button, so its click handler and name/value take part.
        const button = Array.from(element.form.elements).find((control) =>
          control.matches('button:not([type]),button[type=submit],input[type=submit]'),
        )
        if (!button) element.form.requestSubmit()
        else if (!button.disabled) button.click()
      } else element.closest('a[href],button,input,[role=button]')?.click()
    } else if (key === ' ' && !editable) element.closest('button,input,[role=button]')?.click()
    else if ((key === 'Backspace' || key === 'Delete') && editable) edit(element, '', { key })
    else if (!editable && scrollKeys[key]) {
      const [dx, dy] = scrollKeys[key](init.shiftKey)
      const target = scrollerFor(element, dx, dy)
      if (key === 'Home' || key === 'End') {
        const root = target === window ? document.scrollingElement : target
        scrollBy(target, 0, (dy < 0 ? -1 : 1) * root.scrollHeight)
      } else scrollBy(target, dx, dy)
    } else if (key === 'Tab') {
      const order = focusables()
      const next = order[(order.indexOf(element) + (init.shiftKey ? -1 : 1) + order.length) % order.length]
      if (next) focus(next)
    }
  }
  const act = (action, focus = defaultFocus, activeElement = () => document.activeElement) => {
    const point = prepare(action, focus, activeElement)
    cursor(point.x, point.y, action.type === 'click')
    if (action.type === 'move') {
      const target = elementAt(point.x, point.y)
      target?.dispatchEvent(pointerEvent('pointermove', point.x, point.y))
      target?.dispatchEvent(new MouseEvent('mousemove', mouseInit(point.x, point.y)))
      return true
    }
    if (action.type === 'scroll') {
      const dx = action.deltaX || 0
      scrollBy(scrollerFor(elementAt(point.x, point.y), dx, action.deltaY), dx, action.deltaY)
      return true
    }
    if (action.type === 'click') {
      if (action.button === 'right') throw new Error('Context-menu input requires a native browser.')
      const target = elementAt(point.x, point.y)
      if (!target) throw new Error('No element at this position.')
      if (target.matches(':disabled') || target.closest('[aria-disabled=true]')) throw new Error('Element is disabled.')
      const press = { button: 0, buttons: 1 }
      const release = { button: 0, buttons: 0 }
      const down = target.dispatchEvent(pointerEvent('pointerdown', point.x, point.y, press))
      const pressed = target.dispatchEvent(new MouseEvent('mousedown', mouseInit(point.x, point.y, press)))
      // Default of a mousedown is to focus the nearest focusable ancestor, or blur the current focus;
      // an editor toolbar cancels it to keep its selection.
      if (down && pressed) focus(target.closest(focusableSelector))
      target.dispatchEvent(pointerEvent('pointerup', point.x, point.y, release))
      target.dispatchEvent(new MouseEvent('mouseup', mouseInit(point.x, point.y, release)))
      target.dispatchEvent(new MouseEvent('click', mouseInit(point.x, point.y, { button: 0, detail: 1 })))
      return true
    }
    const element = deepActive(activeElement) || document.body
    if (action.type === 'type') {
      if (!(element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement || element.isContentEditable))
        throw new Error('Synthetic typing supports text fields, text areas and editable regions only.')
      edit(element, action.text, { clear: Boolean(action.clear) })
      element.dispatchEvent(new Event('change', { bubbles: true }))
      return true
    }
    if (action.type === 'key') {
      const init = { bubbles: true, cancelable: true, composed: true, ...chord(action.key) }
      const proceed = element.dispatchEvent(new KeyboardEvent('keydown', init))
      if (proceed && init.key.length === 1 && !init.ctrlKey && !init.metaKey) {
        element.dispatchEvent(new KeyboardEvent('keypress', init))
      }
      if (proceed) keyDefault(element, init, focus)
      element.dispatchEvent(new KeyboardEvent('keyup', init))
      return true
    }
    throw new Error('Unsupported page action.')
  }
  window.__thunderboltBrowserDriver = {
    snapshot,
    prepare,
    act,
    cursor,
    setPicker: (enabled, requestId) => {
      if (enabled) {
        picker = requestId
        picked = null
        // A confirmed pick's delayed hide must not take down the box of the selection that follows it.
        clearTimeout(highlightTimer)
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
