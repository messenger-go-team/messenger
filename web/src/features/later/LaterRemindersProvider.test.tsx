import { useEffect } from 'react'
import { act, fireEvent, render, screen } from '@testing-library/react'
import { MemoryRouter, Route, Routes, useLocation } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { User } from '@/api/auth'
import { ApiError } from '@/api/client'
import { listLater, type LaterEntry, type LaterList } from '@/api/later'
import { AuthContext, type AuthContextValue } from '@/features/auth/auth-context'
import { LaterRemindersStore } from './LaterRemindersStore'
import { LaterRemindersProvider } from '@/features/later/LaterRemindersProvider'
import { useLaterReminders } from '@/features/later/useLaterReminders'

vi.mock('@/api/later', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/api/later')>()),
  listLater: vi.fn(),
}))

const listLaterMock = vi.mocked(listLater)

const ALICE: User = { id: 'u-alice', username: 'alice_1', created_at: '2026-01-01T00:00:00Z' }
const BOB: User = { id: 'u-bob', username: 'bob_2', created_at: '2026-01-01T00:00:00Z' }
const SERVER_TIME = '2026-11-24T12:00:00.000Z'
const CHAT_ID = '10000000-0000-4000-8000-000000000001'

function entry(id: string, overrides: Partial<LaterEntry> = {}): LaterEntry {
  return {
    id,
    status: 'unscheduled',
    message: {
      id: `m-${id}`,
      chat_id: CHAT_ID,
      seq: 1,
      sender_id: 'peer',
      body: `Текст ${id}`,
      created_at: '2026-11-24T10:00:00Z',
    },
    due_at: null,
    created_at: '2026-11-24T10:00:00Z',
    updated_at: '2026-11-24T10:00:00Z',
    ...overrides,
  }
}

function dueEntry(id: string): LaterEntry {
  return entry(id, { status: 'due', due_at: '2026-11-24T11:00:00.000Z' })
}

function scheduledEntry(id: string, inMs: number): LaterEntry {
  return entry(id, {
    status: 'scheduled',
    due_at: new Date(Date.parse(SERVER_TIME) + inMs).toISOString(),
  })
}

function list(entries: LaterEntry[]): LaterList {
  return { server_time: SERVER_TIME, entries }
}

function auth(user: User | null, token = 'token-1'): AuthContextValue {
  return {
    user,
    accessToken: user ? token : null,
    isReady: true,
    isAuthenticated: Boolean(user),
    logoutError: null,
    sessionLoadError: null,
    coordinatorEpoch: user ? 0 : null,
    retrySessionLoad: async () => undefined,
    login: async () => undefined,
    register: async () => undefined,
    logout: async () => undefined,
    updateUser: () => undefined,
  }
}

let api: ReturnType<typeof useLaterReminders> | null = null

function Probe() {
  const value = useLaterReminders()
  useEffect(() => {
    api = value
  })
  const location = useLocation()
  return (
    <div>
      <p data-testid="status">{value.status}</p>
      <p data-testid="error">{value.error ?? ''}</p>
      <p data-testid="ids">{value.entries.map((item) => item.id).join(',')}</p>
      <p data-testid="location">
        {location.pathname}|{JSON.stringify(location.state)}
      </p>
    </div>
  )
}

function tree(value: AuthContextValue, recoverAuth = vi.fn().mockResolvedValue(undefined)) {
  return (
    <AuthContext.Provider value={value}>
      <MemoryRouter initialEntries={['/']}>
        <LaterRemindersProvider recoverAuth={recoverAuth}>
          <Routes>
            <Route path="*" element={<Probe />} />
          </Routes>
        </LaterRemindersProvider>
      </MemoryRouter>
    </AuthContext.Provider>
  )
}

async function advance(ms: number) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms)
  })
}

async function flush() {
  await advance(0)
}

function setHidden(hidden: boolean) {
  Object.defineProperty(document, 'hidden', { configurable: true, value: hidden })
  document.dispatchEvent(new Event('visibilitychange'))
}

beforeEach(() => {
  vi.useFakeTimers()
  listLaterMock.mockReset()
  api = null
  Object.defineProperty(document, 'hidden', { configurable: true, value: false })
})

afterEach(() => {
  vi.useRealTimers()
})

describe('LaterRemindersProvider polling', () => {
  it('sounds once on scheduled -> due, not startup, completion, previous schedules or resume', async () => {
    const signal = vi.fn()
    const store = new LaterRemindersStore(ALICE.id, signal)
    store.setCredentials({ accessToken: 'access', recoverAuth: async () => undefined })
    const one = scheduledEntry('one', 10_000)
    const two = scheduledEntry('two', 20_000)
    const three = scheduledEntry('three', 25_000)
    const due = (value: LaterEntry): LaterEntry => ({ ...value, status: 'due' })
    listLaterMock.mockResolvedValueOnce(list([dueEntry('old'), entry('none'), one, two, three]))
    store.start()
    await flush()
    expect(signal).not.toHaveBeenCalled()
    store.removeEntry(two.id)
    listLaterMock.mockResolvedValue(list([due(one), three]))
    await store.refresh()
    await store.refresh()
    expect(signal).toHaveBeenCalledTimes(1)
    store.replaceEntry(scheduledEntry('one', 30_000), SERVER_TIME)
    await store.refresh()
    expect(signal).toHaveBeenCalledTimes(1)
    setHidden(true)
    listLaterMock.mockResolvedValue(list([due(three)]))
    setHidden(false)
    await flush()
    expect(signal).toHaveBeenCalledTimes(1)
    const next = scheduledEntry('one', 40_000)
    store.replaceEntry(next, SERVER_TIME)
    listLaterMock.mockResolvedValue(list([due(next)]))
    await store.refresh()
    expect(signal).toHaveBeenCalledTimes(2)
    store.stop()
  })
  it('loads on open and keeps polling within 30 s even when the list is empty', async () => {
    listLaterMock.mockResolvedValue(list([]))
    render(tree(auth(ALICE)))
    await flush()

    expect(listLaterMock).toHaveBeenCalledTimes(1)
    expect(listLaterMock.mock.calls.at(-1)?.[0]).toBe('token-1')
    expect(screen.getByTestId('status')).toHaveTextContent('ready')

    await advance(29_000)
    expect(listLaterMock).toHaveBeenCalledTimes(1)
    await advance(500)
    expect(listLaterMock).toHaveBeenCalledTimes(2)
    await advance(29_500)
    expect(listLaterMock).toHaveBeenCalledTimes(3)
  })

  it('polls when only unscheduled entries exist', async () => {
    listLaterMock.mockResolvedValue(list([entry('a')]))
    render(tree(auth(ALICE)))
    await flush()
    await advance(30_000)

    expect(listLaterMock).toHaveBeenCalledTimes(2)
  })

  it('wakes at the nearest due_at measured on the server clock, before the 30 s poll', async () => {
    listLaterMock.mockResolvedValueOnce(list([scheduledEntry('a', 10_000)]))
    listLaterMock.mockResolvedValue(list([dueEntry('a')]))
    render(tree(auth(ALICE)))
    await flush()

    await advance(9_000)
    expect(listLaterMock).toHaveBeenCalledTimes(1)
    await advance(1_000)
    expect(listLaterMock).toHaveBeenCalledTimes(2)
    expect(screen.getByRole('region', { name: 'Напоминание' })).toBeInTheDocument()
  })

  it('does not request while the tab is hidden and refreshes when it becomes visible', async () => {
    listLaterMock.mockResolvedValue(list([]))
    render(tree(auth(ALICE)))
    await flush()

    act(() => setHidden(true))
    await advance(120_000)
    expect(listLaterMock).toHaveBeenCalledTimes(1)

    act(() => setHidden(false))
    await flush()
    expect(listLaterMock).toHaveBeenCalledTimes(2)
  })

  it('shows an overdue reminder after returning to a tab whose due passed while hidden, even if GET is delayed', async () => {
    listLaterMock.mockResolvedValueOnce(list([scheduledEntry('a', 10_000)]))
    let resolveVisible: (value: LaterList) => void = () => undefined
    listLaterMock.mockReturnValueOnce(new Promise<LaterList>((done) => (resolveVisible = done)))
    render(tree(auth(ALICE)))
    await flush()
    expect(screen.queryByRole('region', { name: 'Напоминание' })).not.toBeInTheDocument()

    act(() => setHidden(true))
    await advance(60_000)
    expect(listLaterMock).toHaveBeenCalledTimes(1)

    act(() => setHidden(false))
    await flush()
    expect(listLaterMock).toHaveBeenCalledTimes(2)
    expect(screen.queryByRole('region', { name: 'Напоминание' })).not.toBeInTheDocument()

    await act(async () => resolveVisible(list([dueEntry('a')])))
    await flush()
    expect(screen.getByRole('region', { name: 'Напоминание' })).toBeInTheDocument()
  })

  it('refreshes when the window regains focus', async () => {
    listLaterMock.mockResolvedValue(list([]))
    render(tree(auth(ALICE)))
    await flush()

    act(() => {
      window.dispatchEvent(new Event('focus'))
    })
    await flush()
    expect(listLaterMock).toHaveBeenCalledTimes(2)
  })

  it('refreshes Later list when the browser comes back online (#152)', async () => {
    listLaterMock.mockResolvedValue(list([]))
    render(tree(auth(ALICE)))
    await flush()

    act(() => {
      window.dispatchEvent(new Event('online'))
    })
    await flush()
    expect(listLaterMock).toHaveBeenCalledTimes(2)
  })

  it('retries immediately without backoff when online fires during a failing GET (#152)', async () => {
    let rejectFirst: (err: unknown) => void = () => undefined
    listLaterMock
      .mockReturnValueOnce(new Promise<LaterList>((_res, rej) => (rejectFirst = rej)))
      .mockResolvedValueOnce(list([entry('fresh')]))

    render(tree(auth(ALICE)))
    await flush()
    expect(listLaterMock).toHaveBeenCalledTimes(1)

    act(() => {
      window.dispatchEvent(new Event('online'))
    })
    expect(listLaterMock).toHaveBeenCalledTimes(1)

    await act(async () => rejectFirst(new ApiError(0, 'network_error', 'offline')))
    await flush()
    expect(listLaterMock).toHaveBeenCalledTimes(2)
    expect(screen.getByTestId('ids')).toHaveTextContent('fresh')
    expect(screen.getByTestId('error')).toHaveTextContent('')
  })

  it('re-reads Later immediately when online fires during a stale in-flight GET (#152)', async () => {
    let resolveFirst: (value: LaterList) => void = () => undefined
    listLaterMock
      .mockReturnValueOnce(new Promise<LaterList>((done) => (resolveFirst = done)))
      .mockResolvedValueOnce(list([entry('fresh')]))

    render(tree(auth(ALICE)))
    await flush()
    expect(listLaterMock).toHaveBeenCalledTimes(1)

    act(() => {
      window.dispatchEvent(new Event('online'))
    })
    expect(listLaterMock).toHaveBeenCalledTimes(1)

    await act(async () => resolveFirst(list([entry('stale')])))
    await flush()
    expect(listLaterMock).toHaveBeenCalledTimes(2)
    expect(screen.getByTestId('ids')).toHaveTextContent('fresh')
  })

  it('coalesces concurrent refreshes into a single GET', async () => {
    let resolve: (value: LaterList) => void = () => undefined
    listLaterMock.mockReturnValue(new Promise<LaterList>((done) => (resolve = done)))
    render(tree(auth(ALICE)))
    await flush()

    act(() => {
      void api?.refresh()
      void api?.refresh()
      window.dispatchEvent(new Event('focus'))
    })
    expect(listLaterMock).toHaveBeenCalledTimes(1)

    await act(async () => resolve(list([])))
    expect(screen.getByTestId('status')).toHaveTextContent('ready')
    await advance(30_000)
    expect(listLaterMock).toHaveBeenCalledTimes(2)
  })

  it('backs off after a 503 on the due timer instead of retrying immediately', async () => {
    listLaterMock.mockResolvedValueOnce(list([scheduledEntry('a', 10_000)]))
    listLaterMock.mockRejectedValue(new ApiError(503, 'service_unavailable', 'down'))
    render(tree(auth(ALICE)))
    await flush()

    await advance(10_000)
    expect(listLaterMock).toHaveBeenCalledTimes(2)

    await advance(4_999)
    expect(listLaterMock).toHaveBeenCalledTimes(2)
    await advance(1)
    expect(listLaterMock).toHaveBeenCalledTimes(3)

    await advance(9_999)
    expect(listLaterMock).toHaveBeenCalledTimes(3)
    await advance(1)
    expect(listLaterMock).toHaveBeenCalledTimes(4)
  })

  it('retries 5 → 10 → 20 → 30 → 30 s after 503 and shows the toast after recovery', async () => {
    listLaterMock.mockRejectedValue(new ApiError(503, 'service_unavailable', 'down'))
    render(tree(auth(ALICE)))
    await flush()
    expect(screen.getByTestId('status')).toHaveTextContent('error')
    expect(screen.queryByRole('region', { name: 'Напоминание' })).not.toBeInTheDocument()

    for (const [delay, calls] of [
      [5_000, 2],
      [10_000, 3],
      [20_000, 4],
      [30_000, 5],
      [30_000, 6],
    ] as const) {
      await advance(delay - 1)
      expect(listLaterMock).toHaveBeenCalledTimes(calls - 1)
      await advance(1)
      expect(listLaterMock).toHaveBeenCalledTimes(calls)
    }

    listLaterMock.mockResolvedValue(list([dueEntry('a')]))
    await advance(30_000)
    expect(screen.getByTestId('status')).toHaveTextContent('ready')
    expect(screen.getByRole('region', { name: 'Напоминание' })).toBeInTheDocument()

    // Backoff resets and the regular poll resumes with a margin below 30 s.
    await advance(5_000)
    expect(listLaterMock).toHaveBeenCalledTimes(7)
    await advance(24_499)
    expect(listLaterMock).toHaveBeenCalledTimes(7)
    await advance(1)
    expect(listLaterMock).toHaveBeenCalledTimes(8)
  })

  it('treats a network failure like 5xx and never turns an error into an empty list', async () => {
    listLaterMock.mockResolvedValueOnce(list([entry('a')]))
    listLaterMock.mockRejectedValue(new TypeError('Failed to fetch'))
    render(tree(auth(ALICE)))
    await flush()
    await advance(30_000)

    expect(screen.getByTestId('status')).toHaveTextContent('ready')
    expect(screen.getByTestId('error')).not.toBeEmptyDOMElement()
    expect(screen.getByTestId('ids')).toHaveTextContent('a')

    await advance(5_000)
    expect(listLaterMock).toHaveBeenCalledTimes(3)
  })

  it('requests normal auth recovery on 401 without temporary backoff', async () => {
    const recoverAuth = vi.fn().mockResolvedValue(undefined)
    listLaterMock.mockRejectedValue(new ApiError(401, 'unauthorized', 'expired'))
    render(tree(auth(ALICE), recoverAuth))
    await flush()

    expect(recoverAuth).toHaveBeenCalledTimes(1)
    expect(screen.getByTestId('status')).not.toHaveTextContent('error')

    await advance(5_000)
    await advance(10_000)
    expect(listLaterMock).toHaveBeenCalledTimes(1)
  })

  it('repeats GET with the rotated access token', async () => {
    listLaterMock.mockResolvedValue(list([]))
    const view = render(tree(auth(ALICE, 'token-1')))
    await flush()

    view.rerender(tree(auth(ALICE, 'token-2')))
    await flush()

    expect(listLaterMock).toHaveBeenCalledTimes(2)
    expect(listLaterMock.mock.calls.at(-1)?.[0]).toBe('token-2')
  })
})

describe('LaterRemindersProvider reminders', () => {
  it('shows the toast with preview, due label and actions for a fresh due entry', async () => {
    listLaterMock.mockResolvedValue(list([dueEntry('a')]))
    render(tree(auth(ALICE)))
    await flush()

    const toast = screen.getByRole('region', { name: 'Напоминание' })
    expect(toast).toHaveTextContent('Текст a')
    expect(toast).toHaveTextContent(/Сегодня в |в \d{2}:\d{2}/)
    expect(toast).not.toHaveTextContent('Срок:')
    expect(screen.getByRole('button', { name: 'Позже' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Открыть' })).toBeInTheDocument()
  })

  it('«Позже» only dismisses; later polls with the same due entry stay quiet', async () => {
    listLaterMock.mockResolvedValue(list([dueEntry('a')]))
    render(tree(auth(ALICE)))
    await flush()

    fireEvent.click(screen.getByRole('button', { name: 'Позже' }))
    expect(screen.queryByRole('region', { name: 'Напоминание' })).not.toBeInTheDocument()
    expect(screen.getByTestId('ids')).toHaveTextContent('a')

    await advance(30_000)
    expect(listLaterMock).toHaveBeenCalledTimes(2)
    expect(screen.queryByRole('region', { name: 'Напоминание' })).not.toBeInTheDocument()
  })

  it('«Открыть» opens the target chat in Later', async () => {
    listLaterMock.mockResolvedValue(list([dueEntry('a')]))
    render(tree(auth(ALICE)))
    await flush()

    fireEvent.click(screen.getByRole('button', { name: 'Открыть' }))

    expect(screen.getByTestId('location')).toHaveTextContent(
      `/later|{"laterChat":{"chatId":"${CHAT_ID}","messageId":"m-a","ownerId":"${ALICE.id}"}}`,
    )
    expect(screen.queryByRole('region', { name: 'Напоминание' })).not.toBeInTheDocument()
  })

  it('removes the toast when the entry is completed', async () => {
    listLaterMock.mockResolvedValue(list([dueEntry('a')]))
    render(tree(auth(ALICE)))
    await flush()

    act(() => api?.removeEntry('a'))

    expect(screen.queryByRole('region', { name: 'Напоминание' })).not.toBeInTheDocument()
    expect(screen.getByTestId('ids')).toBeEmptyDOMElement()
  })

  it('removes the toast when the entry is rescheduled into the future', async () => {
    listLaterMock.mockResolvedValue(list([dueEntry('a')]))
    render(tree(auth(ALICE)))
    await flush()

    act(() => api?.replaceEntry(scheduledEntry('a', 3_600_000), SERVER_TIME))

    expect(screen.queryByRole('region', { name: 'Напоминание' })).not.toBeInTheDocument()
    expect(screen.getByTestId('ids')).toHaveTextContent('a')
  })

  it('refreshes immediately after saving an already-due entry so the toast can appear', async () => {
    listLaterMock.mockResolvedValueOnce(list([]))
    listLaterMock.mockResolvedValue(list([dueEntry('a')]))
    render(tree(auth(ALICE)))
    await flush()
    expect(listLaterMock).toHaveBeenCalledTimes(1)
    expect(screen.queryByRole('region', { name: 'Напоминание' })).not.toBeInTheDocument()

    act(() => api?.replaceEntry(dueEntry('a'), SERVER_TIME))
    await flush()

    expect(listLaterMock).toHaveBeenCalledTimes(2)
    expect(screen.getByRole('region', { name: 'Напоминание' })).toBeInTheDocument()
  })

  it('keeps backoff when a mutation arrives during a GET that returns 503', async () => {
    listLaterMock.mockResolvedValueOnce(list([dueEntry('a')]))
    let rejectStale: (error: unknown) => void = () => undefined
    listLaterMock.mockReturnValueOnce(
      new Promise<LaterList>((_resolve, reject) => (rejectStale = reject)),
    )
    listLaterMock.mockRejectedValue(new ApiError(503, 'service_unavailable', 'down'))
    render(tree(auth(ALICE)))
    await flush()
    expect(listLaterMock).toHaveBeenCalledTimes(1)

    await advance(30_000)
    expect(listLaterMock).toHaveBeenCalledTimes(2)

    act(() => api?.removeEntry('a'))
    await act(async () => rejectStale(new ApiError(503, 'service_unavailable', 'down')))
    await flush()

    expect(listLaterMock).toHaveBeenCalledTimes(2)
    await advance(4_999)
    expect(listLaterMock).toHaveBeenCalledTimes(2)
    await advance(1)
    expect(listLaterMock).toHaveBeenCalledTimes(3)

    await advance(9_999)
    expect(listLaterMock).toHaveBeenCalledTimes(3)
    await advance(1)
    expect(listLaterMock).toHaveBeenCalledTimes(4)
  })

  it('resets backoff on a stale 200 so the next 503 waits 5 s, not 10', async () => {
    listLaterMock.mockResolvedValueOnce(list([dueEntry('a')]))
    listLaterMock.mockRejectedValueOnce(new ApiError(503, 'service_unavailable', 'down'))
    let resolveStale: (value: LaterList) => void = () => undefined
    listLaterMock.mockReturnValueOnce(new Promise<LaterList>((done) => (resolveStale = done)))
    listLaterMock.mockRejectedValue(new ApiError(503, 'service_unavailable', 'down'))
    render(tree(auth(ALICE)))
    await flush()
    expect(listLaterMock).toHaveBeenCalledTimes(1)

    await advance(30_000)
    expect(listLaterMock).toHaveBeenCalledTimes(2)

    await advance(5_000)
    expect(listLaterMock).toHaveBeenCalledTimes(3)

    act(() => api?.removeEntry('a'))
    await act(async () => resolveStale(list([dueEntry('a')])))
    await flush()

    // Свежий GET после устаревшего 200 сразу получает 503.
    expect(listLaterMock).toHaveBeenCalledTimes(4)
    await advance(4_999)
    expect(listLaterMock).toHaveBeenCalledTimes(4)
    await advance(1)
    expect(listLaterMock).toHaveBeenCalledTimes(5)
  })

  it('keeps a local edit after a stale 200 and immediately starts a fresh GET', async () => {
    listLaterMock.mockResolvedValueOnce(list([]))
    listLaterMock.mockRejectedValueOnce(new ApiError(503, 'service_unavailable', 'down'))
    let resolveStale: (value: LaterList) => void = () => undefined
    listLaterMock.mockReturnValueOnce(new Promise<LaterList>((done) => (resolveStale = done)))
    listLaterMock.mockResolvedValue(list([dueEntry('a')]))
    render(tree(auth(ALICE)))
    await flush()
    expect(listLaterMock).toHaveBeenCalledTimes(1)

    await advance(30_000)
    expect(listLaterMock).toHaveBeenCalledTimes(2)

    // GET во время backoff (как при возврате во вкладку): pollAt ещё в будущем.
    act(() => {
      void api?.refresh()
    })
    await flush()
    expect(listLaterMock).toHaveBeenCalledTimes(3)

    act(() => api?.replaceEntry(dueEntry('a'), SERVER_TIME))
    expect(screen.getByTestId('ids')).toHaveTextContent('a')
    expect(screen.queryByRole('region', { name: 'Напоминание' })).not.toBeInTheDocument()

    await act(async () => resolveStale(list([])))
    await flush()

    expect(screen.getByTestId('ids')).toHaveTextContent('a')
    expect(listLaterMock).toHaveBeenCalledTimes(4)
    expect(screen.getByRole('region', { name: 'Напоминание' })).toBeInTheDocument()
  })

  it('keeps a local completion when an older GET resolves afterwards', async () => {
    listLaterMock.mockResolvedValueOnce(list([dueEntry('a')]))
    let resolveStale: (value: LaterList) => void = () => undefined
    listLaterMock.mockReturnValueOnce(new Promise<LaterList>((done) => (resolveStale = done)))
    listLaterMock.mockResolvedValue(list([]))
    render(tree(auth(ALICE)))
    await flush()
    expect(screen.getByTestId('ids')).toHaveTextContent('a')

    await advance(30_000)
    expect(listLaterMock).toHaveBeenCalledTimes(2)
    act(() => api?.removeEntry('a'))
    await act(async () => resolveStale(list([dueEntry('a')])))
    await flush()

    expect(screen.getByTestId('ids')).not.toHaveTextContent('a')
    expect(screen.queryByRole('region', { name: 'Напоминание' })).not.toBeInTheDocument()
    expect(listLaterMock.mock.calls.length).toBeGreaterThanOrEqual(3)
  })

  it('aborts the in-flight GET when the account session stops', async () => {
    let signal: AbortSignal | undefined
    listLaterMock.mockImplementation((_token: string, init?: { signal?: AbortSignal }) => {
      signal = init?.signal
      return new Promise<LaterList>(() => undefined)
    })
    const view = render(tree(auth(ALICE)))
    await flush()
    expect(signal?.aborted).toBe(false)

    view.rerender(tree(auth(null)))
    await flush()
    expect(signal?.aborted).toBe(true)
  })

  it('shows a rescheduled entry again once a fresh response reports it due', async () => {
    listLaterMock.mockResolvedValueOnce(list([dueEntry('a')]))
    render(tree(auth(ALICE)))
    await flush()
    fireEvent.click(screen.getByRole('button', { name: 'Позже' }))

    const later = { ...dueEntry('a'), due_at: '2026-11-24T11:30:00.000Z' }
    listLaterMock.mockResolvedValue(list([later]))
    await advance(30_000)

    expect(screen.getByRole('region', { name: 'Напоминание' })).toBeInTheDocument()
  })

  it('shows no toast for scheduled or unscheduled entries', async () => {
    listLaterMock.mockResolvedValue(list([entry('a'), scheduledEntry('b', 3_600_000)]))
    render(tree(auth(ALICE)))
    await flush()

    expect(screen.queryByRole('region', { name: 'Напоминание' })).not.toBeInTheDocument()
  })
})

describe('LaterRemindersProvider account changes', () => {
  it('clears timers, entries and the toast on logout', async () => {
    listLaterMock.mockResolvedValue(list([dueEntry('a')]))
    const view = render(tree(auth(ALICE)))
    await flush()
    expect(screen.getByRole('region', { name: 'Напоминание' })).toBeInTheDocument()

    view.rerender(tree(auth(null)))
    await flush()

    expect(screen.queryByRole('region', { name: 'Напоминание' })).not.toBeInTheDocument()
    expect(screen.getByTestId('ids')).toBeEmptyDOMElement()
    await advance(120_000)
    expect(listLaterMock).toHaveBeenCalledTimes(1)
  })

  it('drops the previous account state and ignores its late response', async () => {
    let resolveAlice: (value: LaterList) => void = () => undefined
    listLaterMock.mockReturnValueOnce(new Promise<LaterList>((done) => (resolveAlice = done)))
    const view = render(tree(auth(ALICE)))
    await flush()

    listLaterMock.mockResolvedValueOnce(list([entry('bob-entry')]))
    view.rerender(tree(auth(BOB, 'token-bob')))
    await flush()
    await act(async () => resolveAlice(list([dueEntry('alice-entry')])))

    expect(screen.getByTestId('ids')).toHaveTextContent('bob-entry')
    expect(screen.getByTestId('ids')).not.toHaveTextContent('alice-entry')
    expect(screen.queryByRole('region', { name: 'Напоминание' })).not.toBeInTheDocument()
    expect(listLaterMock.mock.calls.at(-1)?.[0]).toBe('token-bob')
  })

  it('ignores a late due toast from the previous account after the owner already switched', async () => {
    listLaterMock.mockResolvedValueOnce(list([scheduledEntry('alice-sched', 60_000)]))
    const view = render(tree(auth(ALICE)))
    await flush()

    let resolveAlicePoll: (value: LaterList) => void = () => undefined
    listLaterMock.mockReturnValueOnce(new Promise<LaterList>((done) => (resolveAlicePoll = done)))
    await advance(30_000)
    expect(listLaterMock).toHaveBeenCalledTimes(2)

    listLaterMock.mockResolvedValue(list([entry('bob-only')]))
    view.rerender(tree(auth(BOB, 'token-bob')))
    await flush()
    expect(screen.getByTestId('ids')).toHaveTextContent('bob-only')

    await act(async () => resolveAlicePoll(list([dueEntry('alice-sched')])))
    await flush()
    expect(screen.getByTestId('ids')).toHaveTextContent('bob-only')
    expect(screen.getByTestId('ids')).not.toHaveTextContent('alice-sched')
    expect(screen.queryByRole('region', { name: 'Напоминание' })).not.toBeInTheDocument()
  })

  it('does not carry dismissed reminders over to another account', async () => {
    listLaterMock.mockResolvedValue(list([dueEntry('a')]))
    const view = render(tree(auth(ALICE)))
    await flush()
    fireEvent.click(screen.getByRole('button', { name: 'Позже' }))

    view.rerender(tree(auth(BOB, 'token-bob')))
    await flush()

    expect(screen.getByRole('region', { name: 'Напоминание' })).toBeInTheDocument()
  })
})
