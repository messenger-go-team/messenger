import { act, render, screen } from '@testing-library/react'
import { MemoryRouter, useLocation } from 'react-router'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { usePushNavigation } from './usePushNavigation'

const session = vi.hoisted(() => ({
  user: null as { id: string } | null,
  isReady: false,
  sessionLoadError: null,
}))
vi.mock('@/features/auth/useAuth', () => ({ useAuth: () => session }))

const owner = 'b0000000-0000-4000-8000-000000000002'
const chat = 'c0000000-0000-4000-8000-000000000003'
const message = 'd0000000-0000-4000-8000-000000000004'
const launch = '/?notification=1#notification/later/' + [owner, chat, message].join('/')

function Probe() {
  usePushNavigation()
  const location = useLocation()
  return (
    <output>
      {JSON.stringify({
        url: location.pathname + location.search + location.hash,
        state: location.state,
      })}
    </output>
  )
}

function Root({ initial = launch }: { initial?: string }) {
  return (
    <MemoryRouter initialEntries={[initial]}>
      <Probe />
    </MemoryRouter>
  )
}

function locationOutput() {
  return JSON.parse(screen.getByRole('status').textContent ?? '{}')
}

afterEach(() => vi.unstubAllGlobals())

describe('launch URL during authentication', () => {
  it('durably retains the target through session bootstrap and opens the original Later message', () => {
    session.isReady = false
    session.user = null
    const { rerender } = render(<Root />)
    expect(locationOutput()).toEqual({ url: launch, state: null })
    session.isReady = true
    session.user = { id: owner }
    rerender(<Root />)
    expect(locationOutput()).toEqual({
      url: '/later',
      state: { laterChat: { chatId: chat, messageId: message, ownerId: owner } },
    })
  })

  it('strips the fragment and does not open private context for a different login', () => {
    session.isReady = true
    session.user = { id: '00000000-0000-4000-8000-000000000000' }
    render(<Root />)
    expect(locationOutput()).toEqual({ url: '/', state: null })
  })
  it('only acknowledges a live controller offer after validating the account and opening the route', () => {
    session.isReady = true
    session.user = { id: owner }
    const sw = Object.assign(new EventTarget(), { controller: {} })
    vi.stubGlobal('navigator', { serviceWorker: sw })
    render(<Root initial="/profile" />)
    const port = { postMessage: vi.fn(), close: vi.fn() }
    const hash = launch.slice(launch.indexOf('#'))
    function send(expiresAt: number, target = hash, source = sw.controller) {
      act(() => {
        sw.dispatchEvent(
          Object.assign(new Event('message'), {
            source,
            ports: [port],
            data: { type: 'tiding:open-notification', hash: target, expiresAt },
          }),
        )
      })
    }
    send(Date.now() - 10)
    send(Date.now() + 250, hash.replace(owner, chat))
    send(Date.now() + 250, hash, {})
    expect(port.postMessage).not.toHaveBeenCalled()
    expect(locationOutput().url).toBe('/profile')
    send(Date.now() + 250)
    expect(port.postMessage).toHaveBeenCalledExactlyOnceWith('tiding:notification-opened')
    expect(locationOutput().url).toBe('/later')
  })
})
