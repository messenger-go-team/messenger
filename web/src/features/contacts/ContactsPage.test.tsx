import { act, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { http, HttpResponse } from 'msw'
import { MemoryRouter, Route, Routes } from 'react-router'
import { describe, expect, it, vi } from 'vitest'
import type { AccessTokenResponse, User, UserSummary } from '@/api/auth'
import { login, refresh, searchUsers } from '@/api/auth'
import { AuthContext, type AuthContextValue } from '@/features/auth/auth-context'
import { AuthProvider } from '@/features/auth/AuthProvider'
import { getSharedRefreshCoordinator } from '@/features/auth/refreshCoordinator'
import { idleSnapshot, WsContext } from '@/features/ws/ws-context'
import { createChatListReader } from '@/features/ws/chatListReader'
import { WsProvider } from '@/features/ws/WsProvider'
import { ContactsPage } from '@/features/contacts/ContactsPage'
import { expectScrollChainWithinViewport } from '@/test/scrollChain'
import { expectMainTabs } from '@/test/mainTabs'
import { MockWebSocketServer } from '@/ws/mock/server'
import { server } from '../../../mocks/server'
import { addUser } from '../../../mocks/data/auth'

const ALICE: User = {
  id: '00000000-0000-4000-8000-000000000001',
  username: 'alice_1',
  created_at: '2026-01-01T00:00:00Z',
}

const CHARLIE_ID = '00000000-0000-4000-8000-000000000003'
const BOB_ID = '00000000-0000-4000-8000-000000000002'
const CHARLIE: UserSummary = { id: CHARLIE_ID, username: 'charlie_3' }
/** Общая эпоха refresh-координатора в localStorage; запись имитирует вход в соседней вкладке. */
const EPOCH_STORAGE_KEY = 'messenger:auth-refresh-epoch'

function addCharlie() {
  addUser({
    id: CHARLIE_ID,
    username: 'charlie_3',
    password: 'test-password',
    created_at: '2026-11-01T10:10:00Z',
  })
}

function tokenResponse(accessToken: string): AccessTokenResponse {
  return { token_type: 'Bearer', access_token: accessToken, expires_in: 900 }
}

function unauthorized() {
  return HttpResponse.json({ code: 'unauthorized', message: 'expired' }, { status: 401 })
}

function bearerOf(request: Request): string {
  return request.headers.get('Authorization')?.replace(/^Bearer /, '') ?? ''
}

function createdChat() {
  return {
    id: '10000000-0000-4000-8000-000000000099',
    type: 'personal',
    created_at: '2026-11-19T12:00:00Z',
    members: [
      { id: ALICE.id, username: 'alice_1' },
      { id: CHARLIE_ID, username: 'charlie_3' },
    ],
    last_seq: 0,
  }
}

async function authValue(): Promise<AuthContextValue> {
  const session = await login({ username: 'alice_1', password: 'correct-horse-battery' })
  return {
    user: ALICE,
    accessToken: session.access_token,
    isReady: true,
    isAuthenticated: true,
    logoutError: null,
    sessionLoadError: null,
    coordinatorEpoch: 0,
    retrySessionLoad: async () => undefined,
    login: async () => undefined,
    register: async () => undefined,
    logout: async () => undefined,
    updateUser: () => undefined,
  }
}

function renderContacts(auth?: AuthContextValue, socketServer?: MockWebSocketServer) {
  const routes = (
    <MemoryRouter initialEntries={['/contacts']}>
      <Routes>
        <Route
          path="/contacts"
          element={
            socketServer ? (
              <WsProvider webSocketFactory={socketServer.webSocketFactory} disableApiMockSocket>
                <ContactsPage />
              </WsProvider>
            ) : (
              <WsContext.Provider
                value={{ client: null, snapshot: idleSnapshot, chatList: createChatListReader() }}
              >
                <ContactsPage />
              </WsContext.Provider>
            )
          }
        />
        <Route path="/chats/:chatId" element={<h1>Чат</h1>} />
        <Route path="/profile" element={<h1>Профиль</h1>} />
      </Routes>
    </MemoryRouter>
  )
  return render(
    auth ? (
      <AuthContext.Provider value={auth}>{routes}</AuthContext.Provider>
    ) : (
      <AuthProvider>{routes}</AuthProvider>
    ),
  )
}

describe('ContactsPage', () => {
  it('keeps the selected contact and shows peer activity in the desktop thread', async () => {
    vi.stubGlobal('innerWidth', 1440)
    try {
      const chat = createdChat()
      server.use(
        http.get('/contacts', () => HttpResponse.json({ contacts: [CHARLIE] })),
        http.post('/chats/personal', () => HttpResponse.json(chat)),
        http.get(`/chats/${chat.id}/messages`, () =>
          HttpResponse.json({
            messages: [],
            next_before_seq: null,
            next_after_seq: null,
            has_more_before: false,
            has_more_after: false,
          }),
        ),
      )
      const user = userEvent.setup()
      const socketServer = new MockWebSocketServer({ senderId: ALICE.id })
      renderContacts(await authValue(), socketServer)

      const search = await screen.findByRole('searchbox')
      await user.type(search, 'char')
      const write = await screen.findByRole('button', { name: 'Написать charlie_3' })
      await user.click(write)

      const thread = await screen.findByRole('region', { name: 'Чат с charlie_3' })
      expect(thread).toBeVisible()
      expect(screen.getByRole('heading', { name: 'Контакты' })).toBeVisible()
      expect(search).toHaveValue('char')
      expect(write.closest('li')).toHaveAttribute('aria-current', 'true')

      const socket = await waitFor(() => {
        const current = [...socketServer.connections][0]
        expect(current?.readyState).toBe(1)
        return current!
      })
      act(() => {
        socket.serverMessage(
          JSON.stringify({
            type: 'presence',
            id: crypto.randomUUID(),
            ts: new Date().toISOString(),
            payload: { user_id: CHARLIE_ID, status: 'online', last_seen_at: null },
          }),
        )
      })
      expect(within(thread).getByText('online')).toBeVisible()
      act(() => {
        socket.serverMessage(
          JSON.stringify({
            type: 'typing',
            id: crypto.randomUUID(),
            ts: new Date().toISOString(),
            payload: {
              chat_id: chat.id,
              user_id: CHARLIE_ID,
              is_typing: true,
              expires_at: new Date(Date.now() + 5_000).toISOString(),
            },
          }),
        )
      })
      expect(within(thread).getByText('печатает…')).toBeVisible()
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('opens profile from the navigation link', async () => {
    server.use(http.get('/contacts', () => HttpResponse.json({ contacts: [] })))
    const auth = await authValue()
    const user = userEvent.setup()
    renderContacts(auth)

    await user.click(await screen.findByRole('link', { name: 'Профиль' }))
    expect(await screen.findByRole('heading', { name: 'Профиль' })).toBeInTheDocument()
  })

  it('shows all main tabs including Важно with Контакты current', async () => {
    server.use(http.get('/contacts', () => HttpResponse.json({ contacts: [] })))
    const auth = await authValue()
    renderContacts(auth)
    await screen.findByRole('heading', { name: 'Контакты' })
    expectMainTabs('Контакты')
  })

  it('keeps the contacts list scrollable inside the viewport on mobile (min-h-0 chain)', async () => {
    server.use(http.get('/contacts', () => HttpResponse.json({ contacts: [] })))
    const auth = await authValue()
    renderContacts(auth)

    const pane = (await screen.findByRole('heading', { name: 'Контакты' })).closest('section')!
    expectScrollChainWithinViewport(pane.querySelector('.overflow-y-auto')!)
  })

  it('shows empty state when there are no contacts', async () => {
    server.use(http.get('/contacts', () => HttpResponse.json({ contacts: [] })))
    const auth = await authValue()
    renderContacts(auth)
    expect(await screen.findByText('Пока нет контактов')).toBeInTheDocument()
  })

  it('requests GET /contacts on direct open and reload of /app/contacts', async () => {
    const paths: string[] = []
    server.use(
      http.get('/contacts', ({ request }) => {
        paths.push(new URL(request.url).pathname)
        return HttpResponse.json({ contacts: [] })
      }),
    )
    const auth = await authValue()
    const screenAtAppContacts = () =>
      render(
        <AuthContext.Provider value={auth}>
          <MemoryRouter basename="/app" initialEntries={['/app/contacts']}>
            <Routes>
              <Route
                path="/contacts"
                element={
                  <WsContext.Provider
                    value={{
                      client: null,
                      snapshot: idleSnapshot,
                      chatList: createChatListReader(),
                    }}
                  >
                    <ContactsPage />
                  </WsContext.Provider>
                }
              />
            </Routes>
          </MemoryRouter>
        </AuthContext.Provider>,
      )

    const opened = screenAtAppContacts()
    expect(await screen.findByText('Пока нет контактов')).toBeInTheDocument()
    opened.unmount()

    screenAtAppContacts()
    expect(await screen.findByText('Пока нет контактов')).toBeInTheDocument()
    expect(paths).toEqual(['/contacts', '/contacts'])
  })

  it('lists contacts and opens a chat', async () => {
    addUser({
      id: CHARLIE_ID,
      username: 'charlie_3',
      password: 'test-password',
      created_at: '2026-11-01T10:10:00Z',
    })
    server.use(
      http.get('/contacts', () =>
        HttpResponse.json({
          contacts: [{ id: CHARLIE_ID, username: 'charlie_3' }],
        }),
      ),
      http.post('/chats/personal', async () =>
        HttpResponse.json(
          {
            id: '10000000-0000-4000-8000-000000000099',
            type: 'personal',
            created_at: '2026-11-19T12:00:00Z',
            members: [
              { id: ALICE.id, username: 'alice_1' },
              { id: CHARLIE_ID, username: 'charlie_3' },
            ],
            last_seq: 0,
          },
          { status: 201 },
        ),
      ),
    )
    const auth = await authValue()
    const user = userEvent.setup()
    renderContacts(auth)

    expect(await screen.findByText('charlie_3')).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: /Написать charlie_3/i }))
    expect(await screen.findByRole('heading', { name: 'Чат' })).toBeInTheDocument()
  })

  it('marks only the contact being opened until navigation or a failed request', async () => {
    let finishWrite!: () => void
    const writeGate = new Promise<void>((resolve) => {
      finishWrite = resolve
    })
    let openAttempts = 0
    server.use(
      http.get('/contacts', () =>
        HttpResponse.json({ contacts: [CHARLIE, { id: BOB_ID, username: 'bob_2' }] }),
      ),
      http.post('/chats/personal', async () => {
        openAttempts += 1
        await writeGate
        return HttpResponse.json({ code: 'unavailable', message: 'down' }, { status: 503 })
      }),
    )
    const user = userEvent.setup()
    renderContacts(await authValue())

    const write = await screen.findByRole('button', { name: 'Написать charlie_3' })
    const otherWrite = screen.getByRole('button', { name: 'Написать bob_2' })
    const row = write.closest('li')
    await user.click(write)
    await waitFor(() => expect(openAttempts).toBe(1))
    expect(write).toHaveAttribute('aria-busy', 'true')
    expect(write).toBeDisabled()
    expect(write).toHaveClass('max-lg:bg-[#B2E8EC]', 'max-lg:text-[#38BDF8]')
    expect(row).toHaveClass('max-lg:bg-[#E2E8F0]')
    expect(otherWrite).not.toHaveAttribute('aria-busy')
    expect(otherWrite.closest('li')).not.toHaveClass('max-lg:bg-[#E2E8F0]')
    expect(screen.getByRole('heading', { name: 'Контакты' })).toBeInTheDocument()

    finishWrite()
    expect(await screen.findByRole('alert')).toHaveTextContent('Не удалось начать чат')
    expect(write).not.toHaveAttribute('aria-busy')
    expect(write).not.toBeDisabled()
    expect(row).not.toHaveClass('max-lg:bg-[#E2E8F0]')
  })

  it('centers a failed full contacts load and keeps the original retry', async () => {
    let attempts = 0
    server.use(
      http.get('/contacts', () => {
        attempts += 1
        return attempts === 1
          ? HttpResponse.json({ code: 'unavailable', message: 'down' }, { status: 503 })
          : HttpResponse.json({ contacts: [CHARLIE] })
      }),
    )
    const user = userEvent.setup()
    renderContacts(await authValue())

    const panel = await screen.findByRole('alert')
    expect(panel.parentElement).toHaveClass(
      'place-items-center',
      'max-lg:items-center-safe',
      'max-lg:overflow-y-auto',
    )
    expect(panel.parentElement).not.toHaveClass('max-md:items-end-safe')
    await user.click(within(panel).getByRole('button', { name: 'Повторить' }))
    expect(await screen.findByRole('button', { name: 'Написать charlie_3' })).toBeInTheDocument()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it('shows an action error when create chat fails and allows retry', async () => {
    addUser({
      id: CHARLIE_ID,
      username: 'charlie_3',
      password: 'test-password',
      created_at: '2026-11-01T10:10:00Z',
    })
    let attempts = 0
    server.use(
      http.get('/contacts', () =>
        HttpResponse.json({
          contacts: [{ id: CHARLIE_ID, username: 'charlie_3' }],
        }),
      ),
      http.post('/chats/personal', () => {
        attempts += 1
        if (attempts === 1)
          return HttpResponse.json({ code: 'unavailable', message: 'down' }, { status: 503 })
        return HttpResponse.json(
          {
            id: '10000000-0000-4000-8000-000000000099',
            type: 'personal',
            created_at: '2026-11-19T12:00:00Z',
            members: [
              { id: ALICE.id, username: 'alice_1' },
              { id: CHARLIE_ID, username: 'charlie_3' },
            ],
            last_seq: 0,
          },
          { status: 201 },
        )
      }),
    )
    const auth = await authValue()
    const user = userEvent.setup()
    renderContacts(auth)

    expect(await screen.findByText('charlie_3')).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: /Написать charlie_3/i }))
    expect(await screen.findByRole('alert')).toHaveTextContent(/не удалось начать чат/i)
    await user.click(screen.getByRole('button', { name: /Повторить действие/i }))
    expect(await screen.findByRole('heading', { name: 'Чат' })).toBeInTheDocument()
  })

  it('refreshes and retries «Написать» after 401 without a manual repeat', async () => {
    addUser({
      id: CHARLIE_ID,
      username: 'charlie_3',
      password: 'test-password',
      created_at: '2026-11-01T10:10:00Z',
    })
    const chatBodies: Array<{ authorization: string | null }> = []
    let personalAttempts = 0
    let refreshCalls = 0
    server.use(
      http.get('/contacts', () =>
        HttpResponse.json({
          contacts: [{ id: CHARLIE_ID, username: 'charlie_3' }],
        }),
      ),
      http.post('/auth/refresh', () => {
        refreshCalls += 1
        return HttpResponse.json({
          token_type: 'Bearer',
          access_token: 'access-after-refresh',
          expires_in: 900,
        })
      }),
      http.post('/chats/personal', ({ request }) => {
        personalAttempts += 1
        chatBodies.push({ authorization: request.headers.get('Authorization') })
        if (personalAttempts === 1) {
          return HttpResponse.json({ code: 'unauthorized', message: 'expired' }, { status: 401 })
        }
        return HttpResponse.json(
          {
            id: '10000000-0000-4000-8000-000000000099',
            type: 'personal',
            created_at: '2026-11-19T12:00:00Z',
            members: [
              { id: ALICE.id, username: 'alice_1' },
              { id: CHARLIE_ID, username: 'charlie_3' },
            ],
            last_seq: 0,
          },
          { status: 201 },
        )
      }),
    )
    const auth = await authValue()
    const user = userEvent.setup()
    renderContacts(auth)

    expect(await screen.findByText('charlie_3')).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: /Написать charlie_3/i }))

    expect(await screen.findByRole('heading', { name: 'Чат' })).toBeInTheDocument()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /Повторить действие/i })).not.toBeInTheDocument()
    expect(personalAttempts).toBe(2)
    expect(refreshCalls).toBeGreaterThanOrEqual(1)
    expect(chatBodies[0]?.authorization).toMatch(/^Bearer /)
    expect(chatBodies[1]?.authorization).toBe('Bearer access-after-refresh')
    expect(chatBodies[1]?.authorization).not.toBe(chatBodies[0]?.authorization)
  })

  it('does not refresh or retry when another tab switched account before the 401 arrived', async () => {
    addCharlie()
    let personalAttempts = 0
    let refreshCalls = 0
    server.use(
      http.get('/contacts', () => HttpResponse.json({ contacts: [CHARLIE] })),
      http.post('/auth/refresh', () => {
        refreshCalls += 1
        return HttpResponse.json(tokenResponse('access-account-b'))
      }),
      http.post('/chats/personal', () => {
        personalAttempts += 1
        // Запрос A уже отправлен; до ответа соседняя вкладка вошла под B.
        localStorage.setItem(EPOCH_STORAGE_KEY, '1')
        return unauthorized()
      }),
    )
    const auth = await authValue()
    const user = userEvent.setup()
    renderContacts(auth)

    expect(await screen.findByText('charlie_3')).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: /Написать charlie_3/i }))

    expect(await screen.findByRole('alert')).toHaveTextContent(/не удалось начать чат/i)
    expect(screen.queryByRole('heading', { name: 'Чат' })).not.toBeInTheDocument()
    expect(personalAttempts).toBe(1)
    expect(refreshCalls).toBe(0)
  })

  it('does not retry when the account changes after refresh but before the retry is sent', async () => {
    addCharlie()
    let personalAttempts = 0
    let refreshCalls = 0
    const coordinator = getSharedRefreshCoordinator((signal) => refresh({ signal }))
    const requestRefreshForEpoch = coordinator.requestRefreshForEpoch
    const spy = vi
      .spyOn(coordinator, 'requestRefreshForEpoch')
      .mockImplementation(async (...args) => {
        const session = await requestRefreshForEpoch(...args)
        // Refresh сессии A завершён, повтор ещё не отправлен — вход под B в соседней вкладке.
        localStorage.setItem(EPOCH_STORAGE_KEY, '1')
        return session
      })
    server.use(
      http.get('/contacts', () => HttpResponse.json({ contacts: [CHARLIE] })),
      http.post('/auth/refresh', () => {
        refreshCalls += 1
        return HttpResponse.json(tokenResponse('access-a-rotated'))
      }),
      http.post('/chats/personal', () => {
        personalAttempts += 1
        return unauthorized()
      }),
    )
    const auth = await authValue()
    const user = userEvent.setup()
    renderContacts(auth)

    expect(await screen.findByText('charlie_3')).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: /Написать charlie_3/i }))

    expect(await screen.findByRole('alert')).toHaveTextContent(/не удалось начать чат/i)
    expect(spy).toHaveBeenCalledTimes(1)
    expect(spy).toHaveBeenCalledWith(0, { rejectedAccessToken: auth.accessToken })
    expect(refreshCalls).toBe(1)
    expect(personalAttempts).toBe(1)
    spy.mockRestore()
  })

  it('with the real AuthProvider refreshes once and retries once with a new Bearer when the cache holds the rejected token', async () => {
    addCharlie()
    const revoked = new Set<string>()
    let refreshCalls = 0
    const chatBearers: string[] = []
    const meBearers: string[] = []
    server.use(
      http.post('/auth/refresh', () => {
        refreshCalls += 1
        return HttpResponse.json(tokenResponse(`access-${refreshCalls}`))
      }),
      http.get('/me', ({ request }) => {
        meBearers.push(bearerOf(request))
        return revoked.has(bearerOf(request)) ? unauthorized() : HttpResponse.json(ALICE)
      }),
      http.get('/contacts', () => HttpResponse.json({ contacts: [CHARLIE] })),
      http.post('/chats/personal', ({ request }) => {
        const token = bearerOf(request)
        chatBearers.push(token)
        if (chatBearers.length === 1) revoked.add(token)
        if (revoked.has(token)) return unauthorized()
        return HttpResponse.json(createdChat(), { status: 201 })
      }),
    )
    const user = userEvent.setup()
    renderContacts()

    expect(await screen.findByText('charlie_3')).toBeInTheDocument()
    // Bootstrap refresh оставил access-1 в 5-секундном кэше координатора.
    await expect(
      getSharedRefreshCoordinator((signal) => refresh({ signal })).requestRefresh(),
    ).resolves.toMatchObject({ access_token: 'access-1' })
    expect(refreshCalls).toBe(1)

    await user.click(screen.getByRole('button', { name: /Написать charlie_3/i }))

    expect(await screen.findByRole('heading', { name: 'Чат' })).toBeInTheDocument()
    expect(refreshCalls).toBe(2)
    expect(chatBearers).toEqual(['access-1', 'access-2'])
    // Обработчик 401 в AuthProvider тоже не применяет отклонённый токен из кэша.
    await waitFor(() => expect(meBearers).toEqual(['access-1', 'access-2']))
  })

  it('recovers once with the same JWT when reading the first 401 body is delayed', async () => {
    addCharlie()
    let refreshCalls = 0
    const chatBearers: string[] = []
    server.use(
      http.post('/auth/refresh', () => {
        refreshCalls += 1
        // Auth может вернуть тот же JWT, если выдаёт оба токена в одну секунду.
        return HttpResponse.json(tokenResponse('access-same-second'))
      }),
      http.get('/me', () => HttpResponse.json(ALICE)),
      http.get('/contacts', () => HttpResponse.json({ contacts: [CHARLIE] })),
      http.post('/chats/personal', ({ request }) => {
        chatBearers.push(bearerOf(request))
        if (chatBearers.length === 1) return unauthorized()
        return HttpResponse.json(createdChat())
      }),
    )
    const user = userEvent.setup()
    renderContacts()
    expect(await screen.findByText('charlie_3')).toBeInTheDocument()
    expect(refreshCalls).toBe(1)

    const coordinator = getSharedRefreshCoordinator((signal) => refresh({ signal }))
    const readingBody = vi.fn()
    let releaseBody: () => void = () => undefined
    const bodyGate = new Promise<void>((resolve) => {
      releaseBody = resolve
    })
    const fetch = globalThis.fetch
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const response = await fetch(input, init)
      if (
        typeof input === 'string' &&
        input.endsWith('/chats/personal') &&
        response.status === 401
      ) {
        const json = response.json.bind(response)
        response.json = async () => {
          readingBody()
          await bodyGate
          return json()
        }
      }
      return response
    })

    try {
      await user.click(screen.getByRole('button', { name: /Написать charlie_3/i }))
      await waitFor(() => expect(readingBody).toHaveBeenCalledTimes(1))
      // Если глобальный обработчик уже начал refresh, ждём его завершения до чтения тела 401.
      // При локальном обработчике здесь возвращается кэш bootstrap без нового POST.
      await coordinator.requestRefresh()
      expect(chatBearers).toHaveLength(1)
      releaseBody()

      expect(await screen.findByRole('heading', { name: 'Чат' })).toBeInTheDocument()
      expect(refreshCalls).toBe(2)
      expect(chatBearers).toEqual(['access-same-second', 'access-same-second'])
    } finally {
      releaseBody()
      fetchSpy.mockRestore()
    }
  })

  it('reuses the AuthProvider recovery that finished while the 401 body was delayed', async () => {
    addCharlie()
    let refreshCalls = 0
    let searchCalls = 0
    const chatBearers: string[] = []
    server.use(
      http.post('/auth/refresh', () => {
        refreshCalls += 1
        return HttpResponse.json(tokenResponse('access-same-second'))
      }),
      http.get('/me', () => HttpResponse.json(ALICE)),
      http.get('/contacts', () => HttpResponse.json({ contacts: [CHARLIE] })),
      http.get('/users/search', () => {
        searchCalls += 1
        return unauthorized()
      }),
      http.post('/chats/personal', ({ request }) => {
        chatBearers.push(bearerOf(request))
        if (chatBearers.length === 1) return unauthorized()
        return HttpResponse.json(createdChat(), { status: 201 })
      }),
    )
    const user = userEvent.setup()
    renderContacts()
    expect(await screen.findByText('charlie_3')).toBeInTheDocument()
    expect(refreshCalls).toBe(1)

    const coordinator = getSharedRefreshCoordinator((signal) => refresh({ signal }))
    const readingBody = vi.fn()
    let releaseBody: () => void = () => undefined
    const bodyGate = new Promise<void>((resolve) => {
      releaseBody = resolve
    })
    const fetch = globalThis.fetch
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const response = await fetch(input, init)
      if (
        typeof input === 'string' &&
        input.endsWith('/chats/personal') &&
        response.status === 401
      ) {
        const json = response.json.bind(response)
        response.json = async () => {
          readingBody()
          await bodyGate
          return json()
        }
      }
      return response
    })

    try {
      await user.click(screen.getByRole('button', { name: /Написать charlie_3/i }))
      await waitFor(() => expect(readingBody).toHaveBeenCalledTimes(1))

      // Параллельный запрос с тем же Bearer уведомляет AuthProvider; его refresh завершается
      // до того, как Contacts прочитает тело своего 401.
      await expect(searchUsers('char', 'access-same-second')).rejects.toMatchObject({
        status: 401,
      })
      await waitFor(() => expect(refreshCalls).toBe(2))
      await coordinator.requestRefresh()
      expect(chatBearers).toHaveLength(1)
      releaseBody()

      expect(await screen.findByRole('heading', { name: 'Чат' })).toBeInTheDocument()
      await coordinator.requestRefresh()
      expect(refreshCalls).toBe(2)
      expect(searchCalls).toBe(1)
      expect(chatBearers).toEqual(['access-same-second', 'access-same-second'])
    } finally {
      releaseBody()
      fetchSpy.mockRestore()
    }
  })

  it.each([
    {
      action: 'write',
      route: http.post,
      path: '/chats/personal',
      contacts: [CHARLIE],
      button: /Написать charlie_3/i,
      error: /не удалось начать чат/i,
    },
    {
      action: 'add',
      route: http.put,
      path: `/contacts/${CHARLIE_ID}`,
      contacts: [],
      button: /Добавить charlie_3/i,
      error: /не удалось обновить контакт/i,
    },
    {
      action: 'remove',
      route: http.delete,
      path: `/contacts/${CHARLIE_ID}`,
      contacts: [CHARLIE],
      button: /Удалить charlie_3/i,
      error: /не удалось обновить контакт/i,
    },
  ])(
    'does not refresh or execute $action again when the automatic retry gets 401',
    async ({ route, path, contacts, button, error }) => {
      addCharlie()
      const bearers: string[] = []
      let refreshCalls = 0
      server.use(
        http.get('/contacts', () => HttpResponse.json({ contacts })),
        http.get('/users/search', () => HttpResponse.json({ users: [CHARLIE] })),
        http.get('/me', () => HttpResponse.json(ALICE)),
        http.post('/auth/refresh', () => {
          refreshCalls += 1
          return HttpResponse.json(tokenResponse('access-same-second'))
        }),
        route(path, ({ request }) => {
          bearers.push(bearerOf(request))
          return unauthorized()
        }),
      )
      const user = userEvent.setup()
      renderContacts()
      if (contacts.length === 0) {
        expect(await screen.findByText('Пока нет контактов')).toBeInTheDocument()
        await user.type(screen.getByRole('searchbox'), 'char')
      }
      const actionButton = await screen.findByRole('button', { name: button })
      expect(refreshCalls).toBe(1)
      await user.click(actionButton)

      expect(await screen.findByRole('alert')).toHaveTextContent(error)
      // Присоединяемся к любому уже запущенному refresh перед проверкой счётчика.
      await getSharedRefreshCoordinator((signal) => refresh({ signal })).requestRefresh()
      expect(screen.queryByRole('heading', { name: 'Чат' })).not.toBeInTheDocument()
      expect(bearers).toEqual(['access-same-second', 'access-same-second'])
      expect(refreshCalls).toBe(2)
    },
  )

  it('clears the session when recovery for a contact action receives a final 401', async () => {
    addCharlie()
    let refreshCalls = 0
    let personalAttempts = 0
    server.use(
      http.get('/contacts', () => HttpResponse.json({ contacts: [CHARLIE] })),
      http.get('/me', () => HttpResponse.json(ALICE)),
      http.post('/auth/refresh', () => {
        refreshCalls += 1
        if (refreshCalls === 1) return HttpResponse.json(tokenResponse('access-before-refresh'))
        return unauthorized()
      }),
      http.post('/chats/personal', () => {
        personalAttempts += 1
        return unauthorized()
      }),
    )
    const user = userEvent.setup()
    render(
      <AuthProvider>
        <AuthContext.Consumer>
          {(auth) => <span data-testid="session-state">{String(auth?.isAuthenticated)}</span>}
        </AuthContext.Consumer>
        <MemoryRouter initialEntries={['/contacts']}>
          <Routes>
            <Route
              path="/contacts"
              element={
                <WsContext.Provider
                  value={{ client: null, snapshot: idleSnapshot, chatList: createChatListReader() }}
                >
                  <ContactsPage />
                </WsContext.Provider>
              }
            />
            <Route path="/chats/:chatId" element={<h1>Чат</h1>} />
          </Routes>
        </MemoryRouter>
      </AuthProvider>,
    )

    const button = await screen.findByRole('button', { name: /Написать charlie_3/i })
    expect(screen.getByTestId('session-state')).toHaveTextContent('true')
    await user.click(button)
    await waitFor(() => expect(screen.getByTestId('session-state')).toHaveTextContent('false'))
    expect(personalAttempts).toBe(1)
    expect(refreshCalls).toBe(2)
  })

  it.each([
    {
      action: 'add',
      method: 'PUT',
      contacts: [] as UserSummary[],
      button: /Добавить charlie_3/i,
    },
    {
      action: 'remove',
      method: 'DELETE',
      contacts: [CHARLIE],
      button: /Удалить charlie_3/i,
    },
  ])(
    'refreshes and retries $action contact once after 401 with a new Bearer',
    async ({ method, contacts, button }) => {
      addCharlie()
      const bearers: string[] = []
      let refreshCalls = 0
      let contactsCalls = 0
      const handle = ({ request }: { request: Request }) => {
        bearers.push(bearerOf(request))
        if (bearers.length === 1) return unauthorized()
        return new HttpResponse(null, { status: 204 })
      }
      server.use(
        http.get('/contacts', () => {
          contactsCalls += 1
          return HttpResponse.json({ contacts })
        }),
        http.get('/users/search', () => HttpResponse.json({ users: [CHARLIE] })),
        http.post('/auth/refresh', () => {
          refreshCalls += 1
          return HttpResponse.json(tokenResponse('access-after-refresh'))
        }),
        method === 'PUT'
          ? http.put(`/contacts/${CHARLIE_ID}`, handle)
          : http.delete(`/contacts/${CHARLIE_ID}`, handle),
      )
      const auth = await authValue()
      const user = userEvent.setup()
      renderContacts(auth)

      if (contacts.length === 0) {
        expect(await screen.findByText('Пока нет контактов')).toBeInTheDocument()
        await user.type(screen.getByRole('searchbox'), 'char')
      }
      await user.click(await screen.findByRole('button', { name: button }))

      // Успех повтора перезагружает список.
      await waitFor(() => expect(contactsCalls).toBe(2))
      expect(bearers).toEqual([auth.accessToken, 'access-after-refresh'])
      expect(refreshCalls).toBe(1)
      expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    },
  )

  it('shows an action error when add contact fails', async () => {
    addUser({
      id: CHARLIE_ID,
      username: 'charlie_3',
      password: 'test-password',
      created_at: '2026-11-01T10:10:00Z',
    })
    server.use(
      http.get('/contacts', () => HttpResponse.json({ contacts: [] })),
      http.get('/users/search', () =>
        HttpResponse.json({ users: [{ id: CHARLIE_ID, username: 'charlie_3' }] }),
      ),
      http.put(`/contacts/${CHARLIE_ID}`, () =>
        HttpResponse.json({ code: 'not_found', message: 'missing' }, { status: 404 }),
      ),
    )
    const auth = await authValue()
    const user = userEvent.setup()
    renderContacts(auth)

    expect(await screen.findByText('Пока нет контактов')).toBeInTheDocument()
    await user.type(screen.getByRole('searchbox'), 'char')
    expect(await screen.findByRole('button', { name: /Добавить charlie_3/i })).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: /Добавить charlie_3/i }))
    expect(await screen.findByRole('alert')).toHaveTextContent(/не удалось обновить контакт/i)
  })

  it('ignores a stale contacts GET after a newer reload', async () => {
    addUser({
      id: CHARLIE_ID,
      username: 'charlie_3',
      password: 'test-password',
      created_at: '2026-11-01T10:10:00Z',
    })
    addUser({
      id: BOB_ID,
      username: 'bob_2',
      password: 'test-password',
      created_at: '2026-11-01T10:00:00Z',
    })

    let releaseFirst!: () => void
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve
    })
    let contactsCalls = 0

    server.use(
      http.get('/contacts', async () => {
        contactsCalls += 1
        if (contactsCalls === 1) {
          await firstGate
          return HttpResponse.json({ contacts: [] })
        }
        return HttpResponse.json({
          contacts: [{ id: CHARLIE_ID, username: 'charlie_3' }],
        })
      }),
      http.get('/users/search', () =>
        HttpResponse.json({ users: [{ id: CHARLIE_ID, username: 'charlie_3' }] }),
      ),
      http.put(`/contacts/${CHARLIE_ID}`, () => new HttpResponse(null, { status: 204 })),
    )

    const auth = await authValue()
    const user = userEvent.setup()
    renderContacts(auth)

    await user.type(screen.getByRole('searchbox'), 'char')
    expect(await screen.findByRole('button', { name: /Добавить charlie_3/i })).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: /Добавить charlie_3/i }))
    expect(await screen.findByRole('button', { name: /Удалить charlie_3/i })).toBeInTheDocument()

    releaseFirst()
    await waitFor(() => expect(contactsCalls).toBeGreaterThanOrEqual(2))
    expect(screen.getByRole('button', { name: /Удалить charlie_3/i })).toBeInTheDocument()
    expect(screen.queryByText('Пока нет контактов')).not.toBeInTheDocument()
  })

  it('shows list retry after add when refresh fails on empty contacts', async () => {
    addUser({
      id: CHARLIE_ID,
      username: 'charlie_3',
      password: 'test-password',
      created_at: '2026-11-01T10:10:00Z',
    })
    let contactsCalls = 0
    let putCalls = 0
    server.use(
      http.get('/contacts', () => {
        contactsCalls += 1
        if (contactsCalls === 1) return HttpResponse.json({ contacts: [] })
        if (contactsCalls === 2) {
          return HttpResponse.json({ code: 'unavailable', message: 'down' }, { status: 503 })
        }
        return HttpResponse.json({
          contacts: [{ id: CHARLIE_ID, username: 'charlie_3' }],
        })
      }),
      http.get('/users/search', () =>
        HttpResponse.json({ users: [{ id: CHARLIE_ID, username: 'charlie_3' }] }),
      ),
      http.put(`/contacts/${CHARLIE_ID}`, () => {
        putCalls += 1
        return new HttpResponse(null, { status: 204 })
      }),
    )

    const auth = await authValue()
    const user = userEvent.setup()
    renderContacts(auth)

    expect(await screen.findByText('Пока нет контактов')).toBeInTheDocument()
    await user.type(screen.getByRole('searchbox'), 'char')
    expect(await screen.findByRole('button', { name: /Добавить charlie_3/i })).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: /Добавить charlie_3/i }))

    expect(await screen.findByRole('alert')).toHaveTextContent(/сервис временно недоступен/i)
    expect(screen.getByRole('button', { name: 'Повторить' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /Добавить charlie_3/i })).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'Повторить' }))
    expect(await screen.findByRole('button', { name: /Удалить charlie_3/i })).toBeInTheDocument()
    expect(putCalls).toBe(1)
  })

  it('keeps the last contacts list and shows retry when reload fails', async () => {
    addUser({
      id: CHARLIE_ID,
      username: 'charlie_3',
      password: 'test-password',
      created_at: '2026-11-01T10:10:00Z',
    })
    let contactsCalls = 0
    server.use(
      http.get('/contacts', () => {
        contactsCalls += 1
        if (contactsCalls === 1) {
          return HttpResponse.json({
            contacts: [{ id: CHARLIE_ID, username: 'charlie_3' }],
          })
        }
        return HttpResponse.json({ code: 'unavailable', message: 'down' }, { status: 503 })
      }),
      http.delete(`/contacts/${CHARLIE_ID}`, () => new HttpResponse(null, { status: 204 })),
    )

    const auth = await authValue()
    const user = userEvent.setup()
    renderContacts(auth)

    expect(await screen.findByText('charlie_3')).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: /Удалить charlie_3/i }))

    expect(await screen.findByRole('alert')).toHaveTextContent(/сервис временно недоступен/i)
    expect(screen.getByRole('button', { name: 'Повторить' })).toBeInTheDocument()
    expect(screen.getByText('charlie_3')).toBeInTheDocument()
  })

  it('does not keep previous empty search while a new prefix is loading', async () => {
    addUser({
      id: CHARLIE_ID,
      username: 'charlie_3',
      password: 'test-password',
      created_at: '2026-11-01T10:10:00Z',
    })
    server.use(
      http.get('/contacts', () => HttpResponse.json({ contacts: [] })),
      http.get('/users/search', ({ request }) => {
        const prefix = new URL(request.url).searchParams.get('prefix')
        if (prefix === 'zzzz') return HttpResponse.json({ users: [] })
        return HttpResponse.json({ users: [{ id: CHARLIE_ID, username: 'charlie_3' }] })
      }),
    )
    const auth = await authValue()
    const user = userEvent.setup()
    renderContacts(auth)

    await user.type(screen.getByRole('searchbox'), 'zzzz')
    expect(await screen.findByText('Никого не нашли')).toBeInTheDocument()

    await user.clear(screen.getByRole('searchbox'))
    await user.type(screen.getByRole('searchbox'), 'char')
    expect(screen.queryByText('Никого не нашли')).not.toBeInTheDocument()
    expect(await screen.findByText('charlie_3')).toBeInTheDocument()
  })

  it('retries only the global search after a network error', async () => {
    addUser({
      id: CHARLIE_ID,
      username: 'charlie_3',
      password: 'test-password',
      created_at: '2026-11-01T10:10:00Z',
    })
    let searchCalls = 0
    server.use(
      http.get('/contacts', () =>
        HttpResponse.json({
          contacts: [{ id: BOB_ID, username: 'bob_2' }],
        }),
      ),
      http.get('/users/search', () => {
        searchCalls += 1
        if (searchCalls === 1) {
          return HttpResponse.json({ code: 'unavailable', message: 'down' }, { status: 503 })
        }
        return HttpResponse.json({ users: [{ id: CHARLIE_ID, username: 'charlie_3' }] })
      }),
    )
    const auth = await authValue()
    const user = userEvent.setup()
    renderContacts(auth)

    expect(await screen.findByText('bob_2')).toBeInTheDocument()
    await user.type(screen.getByRole('searchbox'), 'bob')
    expect(await screen.findByRole('alert')).toHaveTextContent(/не удалось найти пользователей/i)
    // Локальный фильтр сохраняет контакт при ошибке глобального поиска.
    expect(screen.getByText('bob_2')).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: /Повторить поиск/i }))
    expect(await screen.findByText('charlie_3')).toBeInTheDocument()
    expect(screen.getByText('bob_2')).toBeInTheDocument()
  })
})
