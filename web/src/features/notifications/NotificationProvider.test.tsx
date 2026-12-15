import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { NotificationProvider } from './NotificationProvider'

const mocks = vi.hoisted(() => ({
  auth: {
    user: null as { id: string } | null,
    coordinatorEpoch: null as number | null,
    accessToken: null as string | null,
  },
  retry: vi.fn(),
  supported: vi.fn(),
}))

vi.mock('@/features/auth/useAuth', () => ({ useAuth: () => mocks.auth }))
vi.mock('./push', () => ({
  retryPushCleanup: mocks.retry,
  supportsPush: mocks.supported,
}))
vi.mock('./usePushNavigation', () => ({ usePushNavigation: () => undefined }))
vi.mock('./sounds', () => ({
  createForegroundSounds: () => ({ listen: () => undefined }),
}))

function AppContent() {
  return (
    <NotificationProvider>
      <main>Chats</main>
    </NotificationProvider>
  )
}

beforeEach(() => {
  Object.assign(mocks.auth, {
    user: { id: 'alice' },
    coordinatorEpoch: 5,
    accessToken: 'alice-token',
  })
  mocks.retry.mockReset().mockResolvedValue(false)
  mocks.supported.mockReset().mockReturnValue(true)
  vi.stubGlobal('navigator', { serviceWorker: new EventTarget() })
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

describe('push cleanup lifecycle', () => {
  it('retries at authenticated startup after reload and on reconnect outside Profile', async () => {
    mocks.retry
      .mockRejectedValueOnce(new Error('Offline'))
      .mockRejectedValueOnce(new Error('Offline'))
    const first = render(<AppContent />)
    expect(screen.getByRole('main')).toHaveTextContent('Chats')
    expect(mocks.retry).toHaveBeenCalledExactlyOnceWith({ owner: 'alice', epoch: 5 }, 'alice-token')

    first.unmount()
    render(<AppContent />)
    expect(mocks.retry).toHaveBeenCalledTimes(2)
    window.dispatchEvent(new Event('online'))
    expect(mocks.retry).toHaveBeenCalledTimes(3)
    expect(mocks.retry).toHaveBeenLastCalledWith({ owner: 'alice', epoch: 5 }, 'alice-token', true)
    await vi.waitFor(() => expect(mocks.retry.mock.results[2].value).resolves.toBe(false))
  })

  it('uses the current authenticated session for a worker update and stops on logout', () => {
    const { rerender } = render(<AppContent />)
    Object.assign(mocks.auth, {
      user: { id: 'bob' },
      coordinatorEpoch: 6,
      accessToken: 'bob-token',
    })
    rerender(<AppContent />)
    navigator.serviceWorker.dispatchEvent(new Event('controllerchange'))
    expect(mocks.retry.mock.calls).toEqual([
      [{ owner: 'alice', epoch: 5 }, 'alice-token'],
      [{ owner: 'bob', epoch: 6 }, 'bob-token'],
      [{ owner: 'bob', epoch: 6 }, 'bob-token', true],
    ])

    Object.assign(mocks.auth, { user: null, coordinatorEpoch: null, accessToken: null })
    rerender(<AppContent />)
    navigator.serviceWorker.dispatchEvent(new Event('controllerchange'))
    window.dispatchEvent(new Event('online'))
    expect(mocks.retry).toHaveBeenCalledTimes(3)
  })

  it('does not attempt cleanup in a browser without push support', () => {
    mocks.supported.mockReturnValue(false)
    render(<AppContent />)
    window.dispatchEvent(new Event('online'))
    expect(mocks.retry).not.toHaveBeenCalled()
  })
})
