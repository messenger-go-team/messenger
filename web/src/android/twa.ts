const SESSION_KEY = 'tiding:android-twa'
const PARAM = 'android'
const VALUE = 'twa'

/** Presentation only. This marker is not a trusted app identity or permission. */
export function initializeAndroidTwa(mode: string, base: string): void {
  const url = new URL(window.location.href)
  const inApp = url.pathname === '/app' || url.pathname.startsWith('/app/')
  let enabled = false
  if (mode === 'staging' && base === '/app/' && inApp) {
    const marked = url.searchParams.get(PARAM) === VALUE
    enabled = marked
    try {
      if (marked) window.sessionStorage.setItem(SESSION_KEY, VALUE)
      enabled ||= window.sessionStorage.getItem(SESSION_KEY) === VALUE
      if (marked) {
        url.searchParams.delete(PARAM)
        window.history.replaceState(window.history.state, '', url.href)
      }
    } catch {
      // Storage disabled: the launch marker still applies to this document.
    }
  }
  document.documentElement.toggleAttribute('data-android-pilot', enabled)
}

export function isAndroidTwa(): boolean {
  return (
    typeof document !== 'undefined' && document.documentElement.hasAttribute('data-android-pilot')
  )
}
