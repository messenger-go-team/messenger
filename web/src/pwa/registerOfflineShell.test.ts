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
    }
    const register = vi.fn().mockResolvedValue(registration)
    vi.stubGlobal('navigator', { serviceWorker: { register } })
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => false })

    await registerOfflineShell({ DEV: false, BASE_URL: '/app/', VITE_API_MOCK: 'false' })
    document.dispatchEvent(new Event('visibilitychange'))
    await Promise.resolve()
    expect(registration.update).toHaveBeenCalled()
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
