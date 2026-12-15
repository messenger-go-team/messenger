import { afterEach, describe, expect, it, vi } from 'vitest'
import { initializeAndroidTwa, isAndroidTwa } from './twa'

function launch(path: string, mode = 'staging', base = '/app/') {
  history.replaceState({ preserved: true }, '', path)
  initializeAndroidTwa(mode, base)
}

afterEach(() => {
  vi.restoreAllMocks()
  sessionStorage.clear()
  document.documentElement.removeAttribute('data-android-pilot')
  history.replaceState(null, '', '/')
})

describe('Android TWA presentation mode', () => {
  it('accepts a staging launch without depending on the browser platform UA', () => {
    launch('/app/?android=twa')
    expect(isAndroidTwa()).toBe(true)
    expect(location.search).toBe('')
    expect(history.state).toEqual({ preserved: true })
  })

  it('retains the presentation across authentication, refresh and deep links in the same tab', () => {
    launch('/app/chats/test?android=twa&view=details#message')
    expect(isAndroidTwa()).toBe(true)
    expect(location.pathname + location.search + location.hash).toBe(
      '/app/chats/test?view=details#message',
    )
    for (const pathname of ['/app/login', '/app/register', '/app/later']) {
      document.documentElement.removeAttribute('data-android-pilot')
      launch(pathname)
      expect(isAndroidTwa()).toBe(true)
    }
    sessionStorage.clear()
    launch('/app/later')
    expect(isAndroidTwa()).toBe(false)
  })

  it.each([
    ['/app/', 'staging', '/app/'],
    ['/app/?android=other', 'staging', '/app/'],
    ['/app/?android=twa', 'production', '/app/'],
    ['/app/?android=twa', 'staging', '/'],
    ['/app-copy/?android=twa', 'staging', '/app/'],
  ])('does not activate normal or out-of-scope browsing: %s (%s, %s)', (url, mode, base) => {
    launch(url, mode, base)
    expect(isAndroidTwa()).toBe(false)
    expect(sessionStorage.length).toBe(0)
  })

  it('renders the explicit launch even if storage is not available', () => {
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('storage disabled')
    })
    launch('/app/?android=twa')
    expect(isAndroidTwa()).toBe(true)
    expect(location.search).toBe('?android=twa')
  })
})
