import { describe, expect, it, vi } from 'vitest'
import { buildOfflineShellSw } from './offlineShellSwSource'
import { openNotification } from '../features/notifications/usePushNavigation'

const event = {
  type: 'message',
  event_id: 'a0000000-0000-4000-8000-000000000001',
  user_id: 'b0000000-0000-4000-8000-000000000002',
  chat_id: 'c0000000-0000-4000-8000-000000000003',
  message_id: 'd0000000-0000-4000-8000-000000000004',
}
const scope = 'https://staging.tidingm.ru/app/'

function worker(owner: string | null = event.user_id) {
  const listeners = new Map<string, (input: unknown) => void>()
  const showNotification = vi.fn(async (title: string, options: NotificationOptions) => {
    void title
    void options
  })
  const openWindow = vi.fn(async (url: string) => {
    void url
  })
  const tab = {
    url: scope + 'profile',
    visibilityState: 'visible',
    focused: true,
    focus: vi.fn(async (...args: unknown[]) => {
      void args
    }),
    postMessage: vi.fn(),
  }
  const matchAll = vi.fn(async () => [tab])
  const fake = {
    indexedDB: {
      open() {
        const req = {
          onsuccess: () => {},
          result: {
            close() {},
            transaction() {
              const tx = {
                oncomplete: () => {},
                objectStore: () => ({ get: () => ({ result: owner ? { owner } : undefined }) }),
              }
              queueMicrotask(() => tx.oncomplete())
              return tx
            },
          },
        }
        queueMicrotask(() => req.onsuccess())
        return req
      },
    },
    addEventListener(type: string, handler: (event: unknown) => void) {
      listeners.set(type, handler)
    },
    clients: { matchAll, openWindow },
    registration: { scope, showNotification },
  }
  const source = buildOfflineShellSw({
    precacheUrls: ['/app/index.html'],
    cacheName: 'test',
    shellUrl: '/app/index.html',
  })
  new Function('self', source)(fake)
  async function dispatch(type: string, input: unknown) {
    const promises: Promise<unknown>[] = []
    listeners.get(type)!({
      waitUntil: (promise: Promise<unknown>) => promises.push(promise),
      data: { json: () => input },
      notification: { data: input, close: vi.fn() },
    })
    await Promise.all(promises)
  }
  return {
    showNotification,
    openWindow,
    matchAll,
    tab,
    push: (input: unknown) => dispatch('push', input),
    click: (input: unknown) => dispatch('notificationclick', input),
  }
}

describe('generated Tiding push worker and authenticated navigation', () => {
  it('shows only generic copy and prevents a second sound in a focused tab', async () => {
    const sw = worker()
    await sw.push({
      ...event,
      body: 'private text',
      name: 'private sender',
      url: 'https://elsewhere.test',
    })
    expect(sw.showNotification).toHaveBeenCalledExactlyOnceWith('Tiding', {
      body: 'Новое сообщение',
      tag: 'tiding:' + event.event_id,
      icon: scope + 'icons/icon-192.png',
      data: event,
      silent: true,
    })
    await sw.click(event)
    expect(sw.tab.focus).toHaveBeenCalledOnce()
    expect(sw.openWindow).not.toHaveBeenCalled()
    const navigate = vi.fn()
    const { hash } = sw.tab.postMessage.mock.calls[0][0]
    expect(openNotification(hash, event.user_id, navigate, false)).toBe(true)
    expect(navigate).toHaveBeenCalledExactlyOnceWith('/chats/' + event.chat_id, { replace: false })
  })
  it('opens the original later message on a cold start; ignores external targets', async () => {
    const sw = worker()
    sw.matchAll.mockResolvedValue([])
    const reminder = { ...event, type: 'later', url: 'https://elsewhere.test/token' }
    await sw.push(reminder)
    expect(sw.showNotification).toHaveBeenCalledWith(
      'Tiding',
      expect.objectContaining({ body: 'Пора вернуться к сообщению' }),
    )
    expect(sw.showNotification.mock.calls[0][1]).not.toHaveProperty('silent')
    await sw.click(reminder)
    const url = new URL(sw.openWindow.mock.calls[0][0])
    expect(url.origin + url.pathname + url.search).toBe(scope)
    const navigate = vi.fn()
    expect(openNotification(url.hash, 'another-user', navigate, true)).toBe(false)
    expect(openNotification(url.hash, event.user_id, navigate, true)).toBe(true)
    expect(navigate).toHaveBeenCalledExactlyOnceWith('/later', {
      replace: true,
      state: {
        laterChat: {
          chatId: event.chat_id,
          messageId: event.message_id,
          ownerId: event.user_id,
        },
      },
    })
  })
  it.each([null, 'another-user'])(
    'drops payload and click after logout or account switch (%s)',
    async (owner) => {
      const sw = worker(owner)
      await sw.push(event)
      await sw.click(event)
      expect(sw.showNotification).not.toHaveBeenCalled()
      expect(sw.openWindow).not.toHaveBeenCalled()
      expect(sw.tab.postMessage).not.toHaveBeenCalled()
    },
  )
  it('rejects invalid IDs, unknown types and malformed links', async () => {
    const sw = worker()
    await sw.push({ ...event, chat_id: '../../admin' })
    await sw.push({ ...event, type: 'other' })
    await sw.click({ ...event, event_id: 'invalid' })
    expect(sw.showNotification).not.toHaveBeenCalled()
    expect(sw.tab.postMessage).not.toHaveBeenCalled()
    const navigate = vi.fn()
    expect(
      openNotification(
        '#notification/later/' + event.user_id + '/not-uuid/' + event.message_id,
        event.user_id,
        navigate,
        true,
      ),
    ).toBe(false)
    expect(navigate).not.toHaveBeenCalled()
  })
})
