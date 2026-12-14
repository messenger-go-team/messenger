import { act, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { http, HttpResponse } from 'msw'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ChatSearchPanel } from '@/features/chats/ChatSearchPanel'
import { reportAttachment } from '@/test/attachmentFixtures'
import { server } from '../../../mocks/server'

const FIRST_CHAT_ID = '00000000-0000-4000-8000-000000000101'
const SECOND_CHAT_ID = '00000000-0000-4000-8000-000000000102'
const MESSAGE_ID = '20000000-0000-4000-8000-000000000101'
const MESSAGE_CREATED_AT = new Date(2026, 11, 7, 12).toISOString()

function resultPage(body: string) {
  return {
    messages: [
      {
        id: MESSAGE_ID,
        chat_id: FIRST_CHAT_ID,
        seq: 12,
        sender_id: '00000000-0000-4000-8000-000000000001',
        body,
        created_at: MESSAGE_CREATED_AT,
      },
    ],
    next_after_seq: 12,
    has_more: false,
  }
}

describe('ChatSearchPanel', () => {
  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  it('retains mobile navigation and retries the same cursor after a page fails', async () => {
    const user = userEvent.setup()
    const onOpenMessage = vi.fn()
    const cursors: (string | null)[] = []
    const secondId = '20000000-0000-4000-8000-000000000102'
    vi.stubGlobal('matchMedia', () => ({ matches: true }))
    server.use(
      http.get('/chats/:chatId/messages/search', ({ request }) => {
        const cursor = new URL(request.url).searchParams.get('after_seq')
        cursors.push(cursor)
        if (!cursor) return HttpResponse.json({ ...resultPage('Первое'), has_more: true })
        if (cursors.length === 2) return new HttpResponse(null, { status: 503 })
        const page = resultPage('Второе')
        return HttpResponse.json({
          ...page,
          messages: [{ ...page.messages[0], id: secondId, seq: 13 }],
          next_after_seq: 13,
        })
      }),
    )
    render(
      <ChatSearchPanel
        chatId={FIRST_CHAT_ID}
        accessToken="test-token"
        currentUserId="00000000-0000-4000-8000-000000000001"
        currentUsername="alice_1"
        peerUsername="bob_2"
        onOpenMessage={onOpenMessage}
        onAccessDenied={vi.fn()}
        onClose={vi.fn()}
      />,
    )
    await user.type(screen.getByRole('textbox', { name: 'Поиск по сообщениям' }), 'текст')
    const count = await screen.findByTestId('chat-search-mobile-count')
    await waitFor(() => expect(count).toHaveTextContent('Найдено 1/1+'))
    const navigation = count.parentElement as HTMLElement
    const next = within(navigation).getByRole('button', { name: 'Следующее совпадение' })
    await user.click(next)
    expect(await screen.findByRole('alert')).toHaveTextContent('Ошибка поиска. Обновите страницу')
    expect(count).toHaveTextContent('Найдено 1/1+')
    expect(next).toBeEnabled()
    await user.click(next)
    await waitFor(() => expect(onOpenMessage).toHaveBeenLastCalledWith(secondId))
    expect(count).toHaveTextContent('Найдено 2/2')
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(cursors).toEqual([null, '12', '12'])
  })

  it('shows that the matching caption has an attachment and opens its message context', async () => {
    const user = userEvent.setup()
    const onOpenMessage = vi.fn()
    const page = resultPage('Найденное сообщение')
    server.use(
      http.get('/chats/:chatId/messages/search', () =>
        HttpResponse.json({
          ...page,
          messages: [{ ...page.messages[0], attachments: [reportAttachment] }],
        }),
      ),
    )

    render(
      <ChatSearchPanel
        chatId={FIRST_CHAT_ID}
        accessToken="test-token"
        currentUserId="00000000-0000-4000-8000-000000000001"
        currentUsername="alice_1"
        peerUsername="bob_2"
        onOpenMessage={onOpenMessage}
        onAccessDenied={vi.fn()}
        onClose={vi.fn()}
      />,
    )

    await user.type(screen.getByRole('textbox', { name: 'Поиск по сообщениям' }), 'сообщение')
    const result = await screen.findByRole('option', { name: /Файл · Найденное сообщение/ })
    expect(within(result).getByText('7.12.2026')).toHaveAttribute('datetime', MESSAGE_CREATED_AT)
    await user.click(result)

    expect(onOpenMessage).toHaveBeenCalledWith(MESSAGE_ID)
  })

  it('shows loading and empty states for a query with no matches', async () => {
    const user = userEvent.setup()
    let releaseResponse!: () => void
    let markStarted!: () => void
    const responseGate = new Promise<void>((resolve) => {
      releaseResponse = resolve
    })
    const requestStarted = new Promise<void>((resolve) => {
      markStarted = resolve
    })
    server.use(
      http.get('/chats/:chatId/messages/search', async () => {
        markStarted()
        await responseGate
        return HttpResponse.json({ messages: [], next_after_seq: null, has_more: false })
      }),
    )
    render(
      <ChatSearchPanel
        key={FIRST_CHAT_ID}
        chatId={FIRST_CHAT_ID}
        accessToken="test-token"
        currentUserId="00000000-0000-4000-8000-000000000001"
        currentUsername="alice_1"
        peerUsername="bob_2"
        onOpenMessage={vi.fn()}
        onAccessDenied={vi.fn()}
        onClose={vi.fn()}
      />,
    )

    await user.type(screen.getByRole('textbox', { name: 'Поиск по сообщениям' }), 'нет совпадений')
    await requestStarted
    expect(screen.getByTestId('chat-search-loading')).toBeInTheDocument()
    await act(async () => releaseResponse())

    expect(await screen.findByTestId('chat-search-empty')).toBeInTheDocument()
  })

  it('shows the search error without a retry button and clears it on a new query', async () => {
    const user = userEvent.setup()
    server.use(
      http.get('/chats/:chatId/messages/search', ({ request }) => {
        const query = new URL(request.url).searchParams.get('q')
        return query === 'попробуй'
          ? HttpResponse.json(
              { code: 'history_unavailable', message: 'Unavailable' },
              { status: 503 },
            )
          : HttpResponse.json(resultPage('Найденное сообщение'))
      }),
    )
    render(
      <ChatSearchPanel
        chatId={FIRST_CHAT_ID}
        accessToken="test-token"
        currentUserId="00000000-0000-4000-8000-000000000001"
        currentUsername="alice_1"
        peerUsername="bob_2"
        onOpenMessage={vi.fn()}
        onAccessDenied={vi.fn()}
        onClose={vi.fn()}
      />,
    )

    const input = screen.getByRole('textbox', { name: 'Поиск по сообщениям' })
    await user.type(input, 'попробуй')
    const error = await screen.findByRole('alert')
    expect(error).toHaveTextContent(/^Ошибка поиска\. Обновите страницу$/)
    expect(within(error).queryByRole('button')).not.toBeInTheDocument()

    await user.clear(input)
    await user.type(input, 'сообщение')
    expect(await screen.findByRole('option', { name: /Найденное сообщение/ })).toBeInTheDocument()
    expect(error).not.toBeInTheDocument()
  })

  it('discards an in-flight result after the chat changes', async () => {
    const user = userEvent.setup()
    let releaseResponse!: () => void
    let markStarted!: () => void
    const responseGate = new Promise<void>((resolve) => {
      releaseResponse = resolve
    })
    const requestStarted = new Promise<void>((resolve) => {
      markStarted = resolve
    })
    server.use(
      http.get('/chats/:chatId/messages/search', async ({ params }) => {
        if (params.chatId === FIRST_CHAT_ID) {
          markStarted()
          await responseGate
          return HttpResponse.json(resultPage('Старое совпадение'))
        }
        return HttpResponse.json({ messages: [], next_after_seq: null, has_more: false })
      }),
    )

    const view = render(
      <ChatSearchPanel
        key={FIRST_CHAT_ID}
        chatId={FIRST_CHAT_ID}
        accessToken="test-token"
        currentUserId="00000000-0000-4000-8000-000000000001"
        currentUsername="alice_1"
        peerUsername="bob_2"
        onOpenMessage={vi.fn()}
        onAccessDenied={vi.fn()}
        onClose={vi.fn()}
      />,
    )

    await user.type(screen.getByRole('textbox', { name: 'Поиск по сообщениям' }), 'старое')
    await requestStarted
    view.rerender(
      <ChatSearchPanel
        key={SECOND_CHAT_ID}
        chatId={SECOND_CHAT_ID}
        accessToken="test-token"
        currentUserId="00000000-0000-4000-8000-000000000001"
        currentUsername="alice_1"
        peerUsername="bob_2"
        onOpenMessage={vi.fn()}
        onAccessDenied={vi.fn()}
        onClose={vi.fn()}
      />,
    )
    await act(async () => releaseResponse())

    expect(screen.getByRole('textbox', { name: 'Поиск по сообщениям' })).toHaveValue('')
    await waitFor(() => expect(screen.queryByText('Старое совпадение')).not.toBeInTheDocument())
  })

  it('keeps the query and refetches results after the session token changes', async () => {
    const user = userEvent.setup()
    let releaseOldResponse!: () => void
    let markOldStarted!: () => void
    const oldResponseGate = new Promise<void>((resolve) => {
      releaseOldResponse = resolve
    })
    const oldRequestStarted = new Promise<void>((resolve) => {
      markOldStarted = resolve
    })
    server.use(
      http.get('/chats/:chatId/messages/search', async ({ request }) => {
        const token = request.headers.get('authorization')
        if (token === 'Bearer old-session-token') {
          markOldStarted()
          await oldResponseGate
          return HttpResponse.json(resultPage('Результат старой сессии'))
        }
        return HttpResponse.json(resultPage('Результат новой сессии'))
      }),
    )
    const panel = (token: string) => (
      <ChatSearchPanel
        chatId={FIRST_CHAT_ID}
        accessToken={token}
        currentUserId="00000000-0000-4000-8000-000000000001"
        currentUsername="alice_1"
        peerUsername="bob_2"
        onOpenMessage={vi.fn()}
        onAccessDenied={vi.fn()}
        onClose={vi.fn()}
      />
    )
    const view = render(panel('old-session-token'))
    const input = screen.getByRole('textbox', { name: 'Поиск по сообщениям' })

    await user.type(input, 'старый')
    await oldRequestStarted
    view.rerender(panel('new-session-token'))
    await act(async () => releaseOldResponse())

    expect(screen.getByRole('textbox', { name: 'Поиск по сообщениям' })).toHaveValue('старый')
    expect(await screen.findByText('Результат новой сессии')).toBeInTheDocument()
    expect(screen.queryByText('Результат старой сессии')).not.toBeInTheDocument()
  })

  it('discards an older query response when a newer query completes first', async () => {
    const user = userEvent.setup()
    let releaseResponse!: () => void
    let markStarted!: () => void
    const responseGate = new Promise<void>((resolve) => {
      releaseResponse = resolve
    })
    const oldRequestStarted = new Promise<void>((resolve) => {
      markStarted = resolve
    })
    server.use(
      http.get('/chats/:chatId/messages/search', async ({ request }) => {
        const query = new URL(request.url).searchParams.get('q')
        if (query === 'старый') {
          markStarted()
          await responseGate
          return HttpResponse.json(resultPage('Совпадение старого запроса'))
        }
        return HttpResponse.json(resultPage('Совпадение нового запроса'))
      }),
    )
    render(
      <ChatSearchPanel
        chatId={FIRST_CHAT_ID}
        accessToken="test-token"
        currentUserId="00000000-0000-4000-8000-000000000001"
        currentUsername="alice_1"
        peerUsername="bob_2"
        onOpenMessage={vi.fn()}
        onAccessDenied={vi.fn()}
        onClose={vi.fn()}
      />,
    )
    const input = screen.getByRole('textbox', { name: 'Поиск по сообщениям' })

    await user.type(input, 'старый')
    await oldRequestStarted
    await user.clear(input)
    await user.type(input, 'новый')
    expect(await screen.findByText('Совпадение нового запроса')).toBeInTheDocument()
    await act(async () => releaseResponse())

    expect(screen.queryByText('Совпадение старого запроса')).not.toBeInTheDocument()
  })
})
