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

let started = false

function init(options: InitOptions): void {
  if (started) return
  if (!options?.siteKey || typeof options.getIdentityToken !== 'function') {
    console.error('Chadder.init needs { siteKey, getIdentityToken }')
    return
  }
  started = true
  const mount = () => {
    const host = document.createElement('div')
    host.id = 'chadder-widget'
    document.body.appendChild(host)
    const shadow = host.attachShadow({ mode: 'open' })
    const style = document.createElement('style')
    style.textContent = styles
    shadow.appendChild(style)
    const container = document.createElement('div')
    shadow.appendChild(container)
    render(<App client={new ChadderClient(options, options.baseUrl ?? scriptOrigin)} />, container)
  }
  if (document.body) mount()
  else document.addEventListener('DOMContentLoaded', mount, { once: true })
}

;(window as unknown as { Chadder: { init: typeof init } }).Chadder = { init }
