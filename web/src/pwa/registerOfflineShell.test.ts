import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  canRegisterOfflineShell,
  clearOfflineShellCaches,
  registerOfflineShell,
} from './registerOfflineShell.ts'

describe('registerOfflineShell (#152)', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('disables registration in DEV and mock mode', () => {
    expect(canRegisterOfflineShell({ DEV: true, BASE_URL: '/app/', VITE_API_MOCK: 'false' })).toBe(
      false,
    )
    expect(canRegisterOfflineShell({ DEV: false, BASE_URL: '/app/', VITE_API_MOCK: 'true' })).toBe(
      false,
    )
    expect(canRegisterOfflineShell({ DEV: false, BASE_URL: '/app/', VITE_API_MOCK: 'false' })).toBe(
      true,
    )
  })

  it('registers sw.js under BASE_URL scope when allowed', async () => {
    const registration = { update: vi.fn().mockResolvedValue(undefined) }
    const register = vi.fn().mockResolvedValue(registration)
    vi.stubGlobal('navigator', { serviceWorker: { register } })
    const addEventListener = vi.spyOn(document, 'addEventListener')

    await expect(
      registerOfflineShell({ DEV: false, BASE_URL: '/app/', VITE_API_MOCK: 'false' }),
    ).resolves.toBe(registration)
    expect(register).toHaveBeenCalledWith('/app/sw.js', { scope: '/app/' })
    expect(addEventListener).toHaveBeenCalledWith('visibilitychange', expect.any(Function))
  })

  it('swallows rejected update() on visibilitychange while offline', async () => {
    const registration = {
      update: vi.fn().mockRejectedValue(new TypeError('Failed to update')),
      unregister: vi.fn().mockResolvedValue(true),
    }
    const register = vi.fn().mockResolvedValue(registration)
    vi.stubGlobal('navigator', { serviceWorker: { register } })
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError('offline')))
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => false })

    await registerOfflineShell({ DEV: false, BASE_URL: '/app/', VITE_API_MOCK: 'false' })
    document.dispatchEvent(new Event('visibilitychange'))
    await Promise.resolve()
    await Promise.resolve()
    expect(registration.update).toHaveBeenCalled()
    expect(registration.unregister).not.toHaveBeenCalled()
  })

  it('unregisters and clears caches on visibilitychange when /app/sw.js is 404 after rollback (#152)', async () => {
    const deleteFn = vi.fn().mockResolvedValue(true)
    const registration = {
      update: vi.fn().mockRejectedValue(new TypeError('404')),
      unregister: vi.fn().mockResolvedValue(true),
    }
    const register = vi.fn().mockResolvedValue(registration)
    vi.stubGlobal('navigator', { serviceWorker: { register } })
    vi.stubGlobal('caches', {
      keys: vi.fn().mockResolvedValue(['tiding-shell-old', 'other-cache']),
      delete: deleteFn,
    })
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({ ok: false, status: 404, headers: new Headers() }),
    )
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => false })

    await registerOfflineShell({ DEV: false, BASE_URL: '/app/', VITE_API_MOCK: 'false' })
    document.dispatchEvent(new Event('visibilitychange'))
    await vi.waitFor(() => {
      expect(registration.unregister).toHaveBeenCalledTimes(1)
    })
    expect(deleteFn).toHaveBeenCalledWith('tiding-shell-old')
    expect(deleteFn).not.toHaveBeenCalledWith('other-cache')
  })

  it('clears only tiding-shell caches', async () => {
    const deleteFn = vi.fn().mockResolvedValue(true)
    vi.stubGlobal('caches', {
      keys: vi.fn().mockResolvedValue(['tiding-shell-aaa', 'other-cache', 'tiding-shell-bbb']),
      delete: deleteFn,
    })
    await clearOfflineShellCaches()
    expect(deleteFn).toHaveBeenCalledTimes(2)
    expect(deleteFn).toHaveBeenCalledWith('tiding-shell-aaa')
    expect(deleteFn).toHaveBeenCalledWith('tiding-shell-bbb')
  })
})
