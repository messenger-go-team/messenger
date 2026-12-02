import { act, render, screen } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { NetworkStatusBanner } from '@/components/NetworkStatusBanner'
import type { TransportState } from '@/ws'

const useWsMock = vi.fn()

vi.mock('@/features/ws/useWs', () => ({
  useWs: () => useWsMock(),
}))

function mockTransport(transport: TransportState) {
  useWsMock.mockReturnValue({
    snapshot: { transport },
  })
}

describe('NetworkStatusBanner', () => {
  beforeEach(() => {
    vi.stubGlobal('navigator', { onLine: true })
    mockTransport('connected')
  })

  it('hides while online and WS connected', () => {
    render(<NetworkStatusBanner />)
    expect(screen.queryByTestId('network-status-banner')).not.toBeInTheDocument()
  })

  it('shows offline copy when navigator is offline', () => {
    vi.stubGlobal('navigator', { onLine: false })
    render(<NetworkStatusBanner />)
    expect(screen.getByTestId('network-status-banner')).toHaveTextContent(
      'Нет соединения. Проверьте сеть.',
    )
  })

  it('shows reconnecting label from WS transport', () => {
    mockTransport('reconnecting')
    render(<NetworkStatusBanner />)
    expect(screen.getByTestId('network-status-banner')).toHaveTextContent(
      'Нет соединения. Переподключение…',
    )
  })

  it('reacts to window offline/online events', () => {
    render(<NetworkStatusBanner />)
    expect(screen.queryByTestId('network-status-banner')).not.toBeInTheDocument()

    act(() => {
      window.dispatchEvent(new Event('offline'))
    })
    expect(screen.getByTestId('network-status-banner')).toBeInTheDocument()

    act(() => {
      window.dispatchEvent(new Event('online'))
    })
    expect(screen.queryByTestId('network-status-banner')).not.toBeInTheDocument()
  })
})
