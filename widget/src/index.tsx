// Entry point: window.Chadder.init({ siteKey, getIdentityToken }) (FR-1).
// The widget renders into a Shadow DOM, isolated from the website's CSS.
import { render } from 'preact'
import { ChadderClient } from './api.js'
import { App } from './App.js'
import { styles } from './styles.js'
import type { InitOptions } from './types.js'

// Where this script was loaded from = where Chadder runs. Read it now: currentScript is
// only set while the script executes.
const scriptOrigin = (() => {
  const src = (document.currentScript as HTMLScriptElement | null)?.src
  return src ? new URL(src).origin : location.origin
})()

/** The widget on the page now, if any. */
let current: { host: HTMLElement; container: HTMLElement; client: ChadderClient } | null = null

function init(options: InitOptions): void {
  if (!options?.siteKey) {
    console.error('Chadder.init needs { siteKey } (and getIdentityToken on websites with a login)')
    return
  }
  // FR-35: init() again (for the next user) first does what logout() does.
  if (current) logout()
  const mount = () => {
    if (current) return
    const host = document.createElement('div')
    host.id = 'chadder-widget'
    document.body.appendChild(host)
    const shadow = host.attachShadow({ mode: 'open' })
    const style = document.createElement('style')
    style.textContent = styles
    shadow.appendChild(style)
    const container = document.createElement('div')
    shadow.appendChild(container)
    const client = new ChadderClient(options, options.baseUrl ?? scriptOrigin)
    // A fresh session belongs to someone else: start over, so nothing of the previous user stays.
    client.onUserChanged = () => queueMicrotask(() => init(options))
    current = { host, container, client }
    render(<App client={client} />, container)
  }
  if (document.body) mount()
  else document.addEventListener('DOMContentLoaded', mount, { once: true })
}

/**
 * FR-35: the user logged out. Closes the connection, forgets the session, the messages and the
 * unread count, and removes the widget. Call init() again for the next user.
 */
function logout(): void {
  if (!current) return
  const { host, container, client } = current
  current = null
  client.onUserChanged = null
  client.stop()
  client.forget()
  render(null, container)
  host.remove()
}

;(window as unknown as { Chadder: { init: typeof init; logout: typeof logout } }).Chadder = { init, logout }
