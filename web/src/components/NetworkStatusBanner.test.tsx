import { act, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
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

  afterEach(() => vi.unstubAllGlobals())

  it('hides while online and WS connected', () => {
    render(<NetworkStatusBanner />)
    expect(screen.queryByTestId('network-status-banner')).not.toBeInTheDocument()
  })

  it('shows offline copy when navigator is offline', () => {
    vi.stubGlobal('navigator', { onLine: false })
    render(<NetworkStatusBanner />)
    const banner = screen.getByTestId('network-status-banner')
    expect(banner).toHaveTextContent('Нет соединения. Проверьте сеть.')
    expect(banner).toHaveClass(
      'max-md:group-has-[[data-slot=mobile-chat-offline-status]]/app-shell:hidden',
    )
  })

  it.each([
    ['reconnecting', 'Нет соединения. Переподключение…'],
    ['disconnected', 'Соединение потеряно. Переподключение…'],
  ] as const)(
    'keeps global %s fallback unless a phone route owns the notice',
    (transport, text) => {
      mockTransport(transport)
      render(<NetworkStatusBanner />)
      const banner = screen.getByTestId('network-status-banner')
      expect(banner).toHaveTextContent(text)
      expect(banner).toHaveClass(
        'max-md:group-has-[[data-slot=mobile-chat-offline-status]]/app-shell:hidden',
      )
    },
  )

  it.each([
    ['auth_failed', 'Сессия истекла. Войдите снова.'],
    ['stopped', 'Соединение остановлено'],
  ] as const)('keeps online %s independent from compact connection notices', (transport, text) => {
    mockTransport(transport)
    render(<NetworkStatusBanner />)
    const banner = screen.getByTestId('network-status-banner')
    expect(banner).toHaveTextContent(text)
    expect(banner).not.toHaveClass(
      'max-md:group-has-[[data-slot=mobile-chat-offline-status]]/app-shell:hidden',
    )
  })

  it('reacts to window offline/online events', () => {
    render(<NetworkStatusBanner />)
    expect(screen.queryByTestId('network-status-banner')).not.toBeInTheDocument()

    act(() => {
      vi.stubGlobal('navigator', { onLine: false })
      window.dispatchEvent(new Event('offline'))
    })
    expect(screen.getByTestId('network-status-banner')).toBeInTheDocument()

    act(() => {
      vi.stubGlobal('navigator', { onLine: true })
      window.dispatchEvent(new Event('online'))
    })
    expect(screen.queryByTestId('network-status-banner')).not.toBeInTheDocument()
  })
})
