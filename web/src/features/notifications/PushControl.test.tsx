import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { PushControl } from './PushControl'
import type { PushStatus } from './push'

const mocks = vi.hoisted(() => ({
  enable: vi.fn(),
  disable: vi.fn(),
  retry: vi.fn(),
  status: vi.fn(),
}))

vi.mock('@/features/auth/useAuth', () => ({
  useAuth: () => ({ user: { id: 'alice' }, coordinatorEpoch: 5, accessToken: 'current-token' }),
}))
vi.mock('./push', () => ({
  enablePush: mocks.enable,
  disablePush: mocks.disable,
  retryPushCleanup: mocks.retry,
  pushStatus: mocks.status,
  supportsPush: () => true,
  PushCleanupPendingError: class extends Error {},
}))

const manager = {} as PushManager
const configured = {
  config: { enabled: true, endpoint_hashes: [], public_key: 'test-vapid-key' },
  manager,
}
const session = { owner: 'alice', epoch: 5 }

function showState(state: () => PushStatus) {
  mocks.status.mockImplementation(
    async (_session, _token, _signal, onLocal?: (status: PushStatus) => void) => {
      const current = state()
      onLocal?.({ ...current, config: null })
      return current
    },
  )
}

beforeEach(() => {
  vi.resetAllMocks()
  mocks.retry.mockResolvedValue(false)
  vi.stubGlobal('Notification', { permission: 'granted' })
  vi.stubGlobal('navigator', { serviceWorker: new EventTarget() })
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

describe('push cleanup control', () => {
  it('displays saved pending cleanup and retries without turning push back on', async () => {
    let pending = true
    let finish!: () => void
    showState(() => ({
      ...configured,
      active: false,
      cleanupPending: pending,
      cleanupBlocksEnable: pending,
    }))
    mocks.retry.mockResolvedValue(true)
    render(<PushControl />)

    const checkbox = screen.getByRole('checkbox', { name: 'Push на этом устройстве' })
    const button = await screen.findByRole('button', { name: 'Повторить удаление' })
    expect(checkbox).not.toBeChecked()
    expect(checkbox).toBeDisabled()
    expect(screen.getByRole('status')).toHaveTextContent(
      'Удаление старой подписки ещё не завершено.',
    )

    mocks.retry.mockClear().mockImplementationOnce(
      () =>
        new Promise<boolean>((resolve) => {
          finish = () => {
            pending = false
            resolve(false)
          }
        }),
    )
    fireEvent.click(button)
    expect(mocks.retry).toHaveBeenCalledExactlyOnceWith(session, 'current-token')
    expect(button).toBeDisabled()
    finish()

    await waitFor(() => {
      expect(screen.queryByRole('button', { name: 'Повторить удаление' })).not.toBeInTheDocument()
      expect(checkbox).toBeEnabled()
      expect(checkbox).not.toBeChecked()
    })
    expect(mocks.enable).not.toHaveBeenCalled()
  })

  it('refreshes the saved status after the automatic cleanup finishes', async () => {
    let pending = true
    let finish!: () => void
    showState(() => ({
      ...configured,
      active: false,
      cleanupPending: pending,
      cleanupBlocksEnable: pending,
    }))
    mocks.retry.mockImplementationOnce(
      () =>
        new Promise<boolean>((resolve) => {
          finish = () => {
            pending = false
            resolve(false)
          }
        }),
    )
    render(<PushControl />)
    const checkbox = screen.getByRole('checkbox', { name: 'Push на этом устройстве' })
    expect(await screen.findByRole('button', { name: 'Повторить удаление' })).toBeVisible()
    expect(checkbox).toBeDisabled()
    finish()

    await waitFor(() => {
      expect(screen.queryByRole('button', { name: 'Повторить удаление' })).not.toBeInTheDocument()
      expect(checkbox).toBeEnabled()
      expect(checkbox).not.toBeChecked()
    })
    expect(mocks.enable).not.toHaveBeenCalled()
  })

  it('allows enabling a fresh endpoint while only remote cleanup of the old one remains', async () => {
    let active = false
    showState(() => ({
      ...configured,
      active,
      cleanupPending: true,
      cleanupBlocksEnable: false,
    }))
    mocks.retry.mockResolvedValue(true)
    mocks.enable.mockImplementation(async () => {
      active = true
      return true
    })
    render(<PushControl />)

    const checkbox = screen.getByRole('checkbox', { name: 'Push на этом устройстве' })
    await waitFor(() => expect(checkbox).toBeEnabled())
    expect(await screen.findByRole('button', { name: 'Повторить удаление' })).toBeVisible()
    fireEvent.click(checkbox)

    await waitFor(() => expect(checkbox).toBeChecked())
    expect(mocks.enable).toHaveBeenCalledExactlyOnceWith(
      session,
      'current-token',
      configured.config.public_key,
      manager,
    )
    expect(mocks.disable).not.toHaveBeenCalled()
  })
})
