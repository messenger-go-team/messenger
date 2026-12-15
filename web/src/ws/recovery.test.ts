import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { MessengerWebSocketClient } from './client'
import { MockWebSocketServer } from './mock/server'
import type { HistoryAdapter, HistoryMessage, HistoryPage, MessageNewEvent } from './types'

const USER_ID = '60000000-0000-4000-8000-000000000001'
const OTHER_USER_ID = '60000000-0000-4000-8000-000000000002'
const CHAT_ID = '20000000-0000-4000-8000-000000000001'
const CLIENT_ID = '30000000-0000-4000-8000-000000000001'

function message(seq: number): HistoryMessage {
  return {
    id: `40000000-0000-4000-8000-${String(seq).padStart(12, '0')}`,
    chat_id: CHAT_ID,
    seq,
    sender_id: OTHER_USER_ID,
    body: `message ${seq}`,
    created_at: `2026-11-08T12:00:${String(seq).padStart(2, '0')}Z`,
  }
}

function wsMessage(seq: number): MessageNewEvent {
  const value = message(seq)
  return {
    type: 'message.new',
    id: `50000000-0000-4000-8000-${String(seq).padStart(12, '0')}`,
    ts: value.created_at,
    payload: {
      chat_id: value.chat_id,
      client_msg_id: `30000000-0000-4000-8000-${String(seq).padStart(12, '0')}`,
      message_id: value.id,
      sender_id: value.sender_id,
      seq: value.seq,
      body: value.body,
      created_at: value.created_at,
    },
  }
}

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise
    reject = rejectPromise
  })
  return { promise, resolve, reject }
}

async function flushMicrotasks() {
  for (let index = 0; index < 6; index++) await Promise.resolve()
}

function createClient(history: HistoryAdapter, server: MockWebSocketServer) {
  return new MessengerWebSocketClient({
    wsOrigin: 'ws://localhost',
    accessToken: 'access',
    currentUserId: USER_ID,
    webSocketFactory: server.webSocketFactory,
    history,
  })
}

function rateLimitNextMessage(server: MockWebSocketServer, retryAfterMs?: number): void {
  server.failNextCommand({
    code: 'rate_limited',
    message: 'retry later',
    retryable: true,
    request_type: 'message.send',
    client_msg_id: null,
    retry_after_ms: retryAfterMs,
  })
}

describe('history recovery', () => {
  it('only signals a new live incoming message once, never History, replay or my own', async () => {
    const server = new MockWebSocketServer({ senderId: USER_ID })
    const incoming = vi.fn()
    const history: HistoryAdapter = {
      listChats: async () => [{ id: CHAT_ID }],
      getMessages: async () => ({
        messages: [message(1)],
        next_after_seq: 1,
        has_more_after: false,
      }),
    }
    const client = new MessengerWebSocketClient({
      accessToken: 'access',
      currentUserId: USER_ID,
      webSocketFactory: server.webSocketFactory,
      history,
      onNewIncoming: incoming,
    })
    client.start()
    await flushMicrotasks()
    expect(client.getSnapshot().history).toBe('ready')
    const connection = Array.from(server.connections)[0]
    const own = wsMessage(2)
    own.payload.sender_id = USER_ID
    for (const event of [wsMessage(1), own, wsMessage(3), wsMessage(3)]) {
      connection.serverMessage(JSON.stringify(event))
    }
    expect(incoming).toHaveBeenCalledExactlyOnceWith(CHAT_ID)
    client.stop()
  })
  it('sounds once for each live frame before, during and after a routine History sync', async () => {
    const server = new MockWebSocketServer({ senderId: USER_ID })
    const incoming = vi.fn()
    const first = deferred<HistoryPage>()
    const last = deferred<HistoryPage>()
    const history: HistoryAdapter = {
      listChats: async () => [{ id: CHAT_ID }],
      getMessages: vi
        .fn()
        .mockResolvedValueOnce({ messages: [message(1)], next_after_seq: 1, has_more_after: false })
        .mockReturnValueOnce(first.promise)
        .mockReturnValueOnce(last.promise),
    }
    const client = new MessengerWebSocketClient({
      accessToken: 'access',
      currentUserId: USER_ID,
      webSocketFactory: server.webSocketFactory,
      history,
      onNewIncoming: incoming,
    })
    client.start()
    await flushMicrotasks()
    expect(client.getSnapshot().history).toBe('ready')
    const connection = Array.from(server.connections)[0]
    const sync = client.synchronizeHistory()
    await flushMicrotasks()
    // Incoming live frame arrives before History. Its duplicate later in the
    // same sync has a different envelope id but describes the same message.
    connection.serverMessage(JSON.stringify(wsMessage(2)))
    first.resolve({ messages: [message(2), message(3)], next_after_seq: 3, has_more_after: true })
    await flushMicrotasks()
    expect(history.getMessages).toHaveBeenLastCalledWith(CHAT_ID, 'access', {
      afterSeq: 3,
      limit: 100,
    })
    connection.serverMessage(JSON.stringify({ ...wsMessage(2), id: CLIENT_ID }))
    connection.serverMessage(JSON.stringify(wsMessage(3)))
    connection.serverMessage(JSON.stringify(wsMessage(3)))
    connection.serverMessage(JSON.stringify(wsMessage(1)))
    last.resolve({ messages: [message(4)], next_after_seq: 4, has_more_after: false })
    await sync
    expect(client.getSnapshot().history).toBe('ready')
    expect(client.getSyncedCursor(CHAT_ID)).toBe(4)
    expect(incoming.mock.calls).toEqual([[CHAT_ID], [CHAT_ID]])
    // History completed, advanced the cursor, and did not play a sound by itself.
    connection.serverMessage(JSON.stringify(wsMessage(4)))
    connection.serverMessage(JSON.stringify({ ...wsMessage(4), id: CLIENT_ID }))
    expect(incoming.mock.calls).toEqual([[CHAT_ID], [CHAT_ID], [CHAT_ID]])
    expect(client.getSnapshot().messages.map((message) => message.seq)).toEqual([1, 2, 3, 4])
    client.stop()
  })

  it('plays live frames while the first replacement GET is held, not on initial History or replay', async () => {
    vi.useFakeTimers()
    const chat = '2a000000-0000-4000-8000-000000000001'
    const owner = '6a000000-0000-4000-8000-000000000001'
    const row = (seq: number) => ({
      ...message(seq),
      chat_id: chat,
      id: '4a' + message(seq).id.slice(2),
    })
    const frame = (seq: number): MessageNewEvent => ({
      ...wsMessage(seq),
      payload: { ...wsMessage(seq).payload, chat_id: chat, message_id: row(seq).id },
    })
    const duplicate = (seq: number): MessageNewEvent => ({
      ...frame(seq),
      id: CLIENT_ID,
      payload: {
        ...frame(seq).payload,
        chat_id: chat.toUpperCase(),
        message_id: row(seq).id.toUpperCase(),
      },
    })
    const server = new MockWebSocketServer({ senderId: owner })
    const incoming = vi.fn()
    const initial = deferred<HistoryPage>()
    const recovered = deferred<HistoryPage>()
    const recoveredLast = deferred<HistoryPage>()
    const nextRecovery = deferred<HistoryPage>()
    const history: HistoryAdapter = {
      listChats: vi.fn().mockResolvedValue([{ id: chat }]),
      getMessages: vi
        .fn()
        .mockReturnValueOnce(initial.promise)
        .mockReturnValueOnce(recovered.promise)
        .mockReturnValueOnce(recoveredLast.promise)
        .mockReturnValueOnce(nextRecovery.promise),
    }
    const client = new MessengerWebSocketClient({
      accessToken: 'access',
      currentUserId: owner,
      webSocketFactory: server.webSocketFactory,
      history,
      onNewIncoming: incoming,
      random: () => 0,
    })
    try {
      client.start()
      await flushMicrotasks()
      Array.from(server.connections)[0].serverMessage(JSON.stringify(frame(1)))
      initial.resolve({ messages: [], next_after_seq: null, has_more_after: false })
      await flushMicrotasks()
      expect(incoming).not.toHaveBeenCalled()

      server.disconnectAll(1013)
      await vi.advanceTimersByTimeAsync(2000)
      const connection = Array.from(server.connections)[0]
      expect(history.listChats).toHaveBeenLastCalledWith('access', 'reconnect')
      expect(client.getSnapshot()).toMatchObject({ transport: 'connected', history: 'syncing' })
      connection.serverMessage(JSON.stringify(frame(2)))
      expect(incoming.mock.calls).toEqual([[chat]])
      connection.serverMessage(JSON.stringify(duplicate(2)))
      recovered.resolve({
        messages: [row(1), row(2), row(3), row(4)],
        next_after_seq: 4,
        has_more_after: true,
      })
      await flushMicrotasks()
      expect(client.getSnapshot().history).toBe('syncing')
      expect(incoming.mock.calls).toEqual([[chat]]) // the GET alone cannot sound
      connection.serverMessage(JSON.stringify(frame(3)))
      connection.serverMessage(JSON.stringify(duplicate(3)))
      const own = frame(5)
      own.payload.sender_id = owner.toUpperCase()
      connection.serverMessage(JSON.stringify(own))
      expect(incoming.mock.calls).toEqual([[chat], [chat]])
      recoveredLast.resolve({ messages: [], next_after_seq: null, has_more_after: false })
      await flushMicrotasks()
      expect(client.getSnapshot().history).toBe('ready')
      expect(client.getSyncedCursor(chat)).toBe(4)
      connection.serverMessage(JSON.stringify(frame(4)))
      expect(incoming.mock.calls).toEqual([[chat], [chat], [chat]])

      // A replacement connection must not allow a second sound for previously
      // observed messages, even while the next History request is again pending.
      const staleHandler = connection.onmessage
      server.disconnectAll(1013)
      await vi.advanceTimersByTimeAsync(2000)
      const next = Array.from(server.connections)[0]
      staleHandler?.({ data: JSON.stringify(frame(7)) })
      for (const seq of [1, 2, 3, 4, 5]) next.serverMessage(JSON.stringify(duplicate(seq)))
      expect(client.getSnapshot().history).toBe('syncing')
      expect(incoming).toHaveBeenCalledTimes(3)
      await vi.advanceTimersByTimeAsync(61_000) // independent of the History candidate TTL
      expect(client.getSnapshot().history).toBe('syncing')
      next.serverMessage(JSON.stringify(frame(6)))
      expect(incoming).toHaveBeenCalledTimes(4)
      const stoppedHandler = next.onmessage
      client.stop()
      stoppedHandler?.({ data: JSON.stringify(frame(8)) })
      expect(incoming).toHaveBeenCalledTimes(4)
    } finally {
      client.stop()
      vi.useRealTimers()
    }
  })

  it('keeps the first working socket audible after the initial History request fails', async () => {
    const server = new MockWebSocketServer({ senderId: USER_ID })
    const incoming = vi.fn()
    const retry = deferred<HistoryPage>()
    const client = new MessengerWebSocketClient({
      accessToken: 'access',
      currentUserId: USER_ID,
      webSocketFactory: server.webSocketFactory,
      history: {
        listChats: async () => [{ id: CHAT_ID }],
        getMessages: vi
          .fn()
          .mockRejectedValueOnce(new Error('initial History is unavailable'))
          .mockReturnValueOnce(retry.promise),
      },
      onNewIncoming: incoming,
    })
    try {
      client.start()
      await flushMicrotasks()
      expect(client.getSnapshot()).toMatchObject({ transport: 'connected', history: 'error' })
      const connection = Array.from(server.connections)[0]
      connection.serverMessage(JSON.stringify(wsMessage(1)))
      expect(incoming).toHaveBeenCalledExactlyOnceWith(CHAT_ID)
      const resync = client.synchronizeHistory()
      await flushMicrotasks()
      retry.resolve({
        messages: [message(1), message(2)],
        next_after_seq: 2,
        has_more_after: false,
      })
      await resync
      expect(incoming).toHaveBeenCalledTimes(1)
      connection.serverMessage(JSON.stringify(wsMessage(1)))
      connection.serverMessage(JSON.stringify(wsMessage(2)))
      connection.serverMessage(JSON.stringify({ ...wsMessage(2), id: CLIENT_ID }))
      expect(incoming.mock.calls).toEqual([[CHAT_ID], [CHAT_ID]])
    } finally {
      client.stop()
    }
  })

  it('expires a History-first candidate without confusing it with the next live frame', async () => {
    const clock = vi.spyOn(performance, 'now').mockReturnValue(0)
    const server = new MockWebSocketServer({ senderId: USER_ID })
    const incoming = vi.fn()
    const history: HistoryAdapter = {
      listChats: async () => [{ id: CHAT_ID }],
      getMessages: vi
        .fn()
        .mockResolvedValueOnce({ messages: [message(1)], next_after_seq: 1, has_more_after: false })
        .mockResolvedValueOnce({
          messages: [message(2)],
          next_after_seq: 2,
          has_more_after: false,
        }),
    }
    const client = new MessengerWebSocketClient({
      accessToken: 'access',
      currentUserId: USER_ID,
      webSocketFactory: server.webSocketFactory,
      history,
      onNewIncoming: incoming,
    })
    try {
      client.start()
      await flushMicrotasks()
      await client.synchronizeHistory()
      clock.mockReturnValue(60_001)
      const connection = Array.from(server.connections)[0]
      connection.serverMessage(JSON.stringify(wsMessage(2)))
      expect(incoming).not.toHaveBeenCalled()
      connection.serverMessage(JSON.stringify(wsMessage(3)))
      expect(incoming).toHaveBeenCalledExactlyOnceWith(CHAT_ID)
    } finally {
      client.stop()
      clock.mockRestore()
    }
  })

  it('caps History-first candidates across pages and allows out-of-order first WS frames', async () => {
    const server = new MockWebSocketServer({ senderId: USER_ID })
    const incoming = vi.fn()
    const lastSeq = 2050
    const history: HistoryAdapter = {
      listChats: async () => [{ id: CHAT_ID }],
      getMessages: async (_chat, _token, { afterSeq, limit }) => {
        if (afterSeq === 0)
          return { messages: [message(1)], next_after_seq: 1, has_more_after: false }
        const end = Math.min(afterSeq + limit, lastSeq)
        return {
          messages: Array.from({ length: end - afterSeq }, (_, i) => message(afterSeq + i + 1)),
          next_after_seq: end,
          has_more_after: end < lastSeq,
        }
      },
    }
    const client = new MessengerWebSocketClient({
      accessToken: 'access',
      currentUserId: USER_ID,
      webSocketFactory: server.webSocketFactory,
      history,
      onNewIncoming: incoming,
    })
    try {
      client.start()
      await flushMicrotasks()
      await client.synchronizeHistory()
      expect(client.getSyncedCursor(CHAT_ID)).toBe(lastSeq)
      expect(incoming).not.toHaveBeenCalled()
      const connection = Array.from(server.connections)[0]
      connection.serverMessage(JSON.stringify(wsMessage(2))) // the oldest candidate was evicted
      expect(incoming).not.toHaveBeenCalled()
      for (const seq of [lastSeq, 3, lastSeq, 3]) {
        const frame = wsMessage(seq)
        frame.payload.created_at = frame.ts = message(1).created_at
        connection.serverMessage(JSON.stringify(frame))
      }
      expect(incoming.mock.calls).toEqual([[CHAT_ID], [CHAT_ID]])
    } finally {
      client.stop()
    }
  })

  it('does not mute the replacement socket after History fails and does not replay known messages', async () => {
    vi.useFakeTimers()
    const server = new MockWebSocketServer({ senderId: USER_ID })
    const pendingRetry = deferred<HistoryPage>()
    const incoming = vi.fn()
    const getMessages = vi
      .fn()
      .mockResolvedValueOnce({ messages: [message(1)], next_after_seq: 1, has_more_after: false })
      .mockResolvedValueOnce({ messages: [message(2)], next_after_seq: 2, has_more_after: false })
      .mockRejectedValueOnce(new Error('recovering History unavailable'))
      .mockReturnValueOnce(pendingRetry.promise)
    const history: HistoryAdapter = {
      listChats: vi.fn().mockResolvedValue([{ id: CHAT_ID }]),
      getMessages,
    }
    const client = new MessengerWebSocketClient({
      accessToken: 'access',
      currentUserId: USER_ID,
      webSocketFactory: server.webSocketFactory,
      history,
      onNewIncoming: incoming,
      random: () => 0,
    })
    try {
      client.start()
      await flushMicrotasks()
      const prior = Array.from(server.connections)[0]
      await client.synchronizeHistory()
      prior.serverMessage(JSON.stringify(wsMessage(3)))
      expect(incoming).toHaveBeenCalledTimes(1)
      server.disconnectAll(1013)
      await vi.advanceTimersByTimeAsync(900)
      expect(history.listChats).toHaveBeenLastCalledWith('access', 'reconnect')
      expect(client.getSnapshot()).toMatchObject({ transport: 'connected', history: 'error' })
      const connection = Array.from(server.connections)[0]
      for (const seq of [1, 3]) connection.serverMessage(JSON.stringify(wsMessage(seq)))
      expect(incoming).toHaveBeenCalledTimes(1)
      // The GET on the old socket won the race, but only the replacement
      // received this first live fanout. It is not a replay of a heard frame.
      connection.serverMessage(JSON.stringify(wsMessage(2)))
      connection.serverMessage(JSON.stringify({ ...wsMessage(2), id: CLIENT_ID }))
      expect(incoming).toHaveBeenCalledTimes(2)
      // Even if History keeps retrying, the already recovered socket is live.
      const sync = client.synchronizeHistory()
      await flushMicrotasks()
      expect(client.getSnapshot().history).toBe('syncing')
      for (const seq of [4, 4, 5]) connection.serverMessage(JSON.stringify(wsMessage(seq)))
      expect(incoming.mock.calls).toEqual([[CHAT_ID], [CHAT_ID], [CHAT_ID], [CHAT_ID]])
      pendingRetry.resolve({
        messages: [message(3), message(4), message(5), message(6)],
        next_after_seq: 6,
        has_more_after: false,
      })
      await sync
      expect(client.getSyncedCursor(CHAT_ID)).toBe(6)
      expect(incoming).toHaveBeenCalledTimes(4)
      connection.serverMessage(JSON.stringify(wsMessage(6)))
      connection.serverMessage(JSON.stringify({ ...wsMessage(6), id: CLIENT_ID }))
      expect(incoming).toHaveBeenCalledTimes(5)
    } finally {
      client.stop()
      vi.useRealTimers()
    }
  })

  it('does not carry an unconsumed History hint into a new account after stop', async () => {
    const server = new MockWebSocketServer({ senderId: USER_ID })
    const incoming = vi.fn()
    const history: HistoryAdapter = {
      listChats: async () => [{ id: CHAT_ID }],
      getMessages: vi
        .fn()
        .mockResolvedValueOnce({ messages: [], next_after_seq: null, has_more_after: false })
        .mockResolvedValueOnce({ messages: [message(1)], next_after_seq: 1, has_more_after: false })
        .mockResolvedValueOnce({
          messages: [message(1)],
          next_after_seq: 1,
          has_more_after: false,
        }),
    }
    const makeClient = (currentUserId: string) =>
      new MessengerWebSocketClient({
        accessToken: 'access',
        currentUserId,
        webSocketFactory: server.webSocketFactory,
        history,
        onNewIncoming: incoming,
      })
    const before = makeClient(USER_ID)
    const after = makeClient('60000000-0000-4000-8000-000000000003')
    try {
      before.start()
      await flushMicrotasks()
      await before.synchronizeHistory()
      expect(before.getSyncedCursor(CHAT_ID)).toBe(1)
      const staleHandler = Array.from(server.connections)[0].onmessage
      before.stop()
      staleHandler?.({ data: JSON.stringify(wsMessage(1)) })
      after.start()
      await flushMicrotasks()
      expect(after.getSyncedCursor(CHAT_ID)).toBe(1)
      const fresh = Array.from(server.connections)[0]
      fresh.serverMessage(JSON.stringify(wsMessage(1)))
      expect(incoming).not.toHaveBeenCalled()
      fresh.serverMessage(JSON.stringify(wsMessage(2)))
      expect(incoming).toHaveBeenCalledExactlyOnceWith(CHAT_ID)
    } finally {
      before.stop()
      after.stop()
    }
  })

  it('completes an empty history without advancing a cursor', async () => {
    const server = new MockWebSocketServer({ senderId: USER_ID })
    const history: HistoryAdapter = {
      listChats: vi.fn().mockResolvedValue([]),
      getMessages: vi.fn(),
    }
    const client = createClient(history, server)
    client.start()
    await flushMicrotasks()
    expect(client.getSnapshot().history).toBe('ready')
    expect(client.getSyncedCursor(CHAT_ID)).toBe(0)
    expect(history.getMessages).not.toHaveBeenCalled()
  })

  it('uses next_after_seq until has_more_after is false', async () => {
    const server = new MockWebSocketServer({ senderId: USER_ID })
    const getMessages = vi
      .fn()
      .mockResolvedValueOnce({
        messages: [message(1), message(2)],
        next_after_seq: 2,
        has_more_after: true,
      })
      .mockResolvedValueOnce({ messages: [message(3)], next_after_seq: 3, has_more_after: false })
    const history: HistoryAdapter = {
      listChats: vi.fn().mockResolvedValue([{ id: CHAT_ID }]),
      getMessages,
    }
    const client = createClient(history, server)
    client.start()
    await flushMicrotasks()
    expect(getMessages).toHaveBeenNthCalledWith(1, CHAT_ID, 'access', { afterSeq: 0, limit: 100 })
    expect(getMessages).toHaveBeenNthCalledWith(2, CHAT_ID, 'access', { afterSeq: 2, limit: 100 })
    expect(client.getSnapshot().messages.map((item) => item.seq)).toEqual([1, 2, 3])
    expect(client.getSyncedCursor(CHAT_ID)).toBe(3)
  })

  it('accepts an empty final page and keeps its last safe cursor', async () => {
    const server = new MockWebSocketServer({ senderId: USER_ID })
    const history: HistoryAdapter = {
      listChats: vi.fn().mockResolvedValue([{ id: CHAT_ID }]),
      getMessages: vi
        .fn()
        .mockResolvedValueOnce({ messages: [message(1)], next_after_seq: 1, has_more_after: true })
        .mockResolvedValueOnce({ messages: [], next_after_seq: null, has_more_after: false }),
    }
    const client = createClient(history, server)
    client.start()
    await flushMicrotasks()
    expect(client.getSnapshot().history).toBe('ready')
    expect(client.getSyncedCursor(CHAT_ID)).toBe(1)
  })

  it('buffers WebSocket messages during loading and merges without gaps or duplicates', async () => {
    const page = deferred<HistoryPage>()
    const server = new MockWebSocketServer({ senderId: USER_ID })
    const history: HistoryAdapter = {
      listChats: vi.fn().mockResolvedValue([{ id: CHAT_ID }]),
      getMessages: vi.fn().mockReturnValue(page.promise),
    }
    const client = createClient(history, server)
    client.start()
    await flushMicrotasks()
    const connection = Array.from(server.connections)[0]
    if (!connection) throw new Error('Expected a connection')
    connection.serverMessage(JSON.stringify(wsMessage(2)))
    connection.serverMessage(JSON.stringify(wsMessage(3)))
    page.resolve({ messages: [message(1), message(3)], next_after_seq: 3, has_more_after: false })
    await flushMicrotasks()
    expect(client.getSnapshot().messages.map((item) => item.seq)).toEqual([1, 2, 3])
    expect(client.getSnapshot().messages).toHaveLength(3)
    expect(client.getSyncedCursor(CHAT_ID)).toBe(3)
  })

  it('does not advance the synchronized cursor after a failed sync', async () => {
    const server = new MockWebSocketServer({ senderId: USER_ID })
    const getMessages = vi
      .fn()
      .mockResolvedValueOnce({ messages: [message(1)], next_after_seq: 1, has_more_after: false })
      .mockRejectedValueOnce(new Error('history unavailable'))
    const history: HistoryAdapter = {
      listChats: vi.fn().mockResolvedValue([{ id: CHAT_ID }]),
      getMessages,
    }
    const client = createClient(history, server)
    client.start()
    await flushMicrotasks()
    expect(client.getSyncedCursor(CHAT_ID)).toBe(1)
    await client.synchronizeHistory()
    expect(client.getSnapshot().history).toBe('error')
    expect(client.getSyncedCursor(CHAT_ID)).toBe(1)
    client.stop()
  })

  it('preserves existing, partial and buffered messages after a History error', async () => {
    const failedPage = deferred<HistoryPage>()
    const server = new MockWebSocketServer({ senderId: USER_ID })
    const getMessages = vi
      .fn()
      .mockResolvedValueOnce({ messages: [message(1)], next_after_seq: 1, has_more_after: false })
      .mockResolvedValueOnce({ messages: [message(3)], next_after_seq: 3, has_more_after: true })
      .mockReturnValueOnce(failedPage.promise)
    const history: HistoryAdapter = {
      listChats: vi.fn().mockResolvedValue([{ id: CHAT_ID }]),
      getMessages,
    }
    const client = createClient(history, server)
    client.start()
    await flushMicrotasks()
    expect(client.getSnapshot().messages.map((item) => item.seq)).toEqual([1])

    const sync = client.synchronizeHistory()
    await flushMicrotasks()
    const connection = Array.from(server.connections)[0]
    if (!connection) throw new Error('Expected a connection')
    connection.serverMessage(JSON.stringify(wsMessage(2)))
    failedPage.reject(new Error('history unavailable'))
    await sync

    expect(client.getSnapshot().history).toBe('error')
    expect(client.getSnapshot().messages.map((item) => item.seq)).toEqual([1, 2, 3])
    expect(client.getSyncedCursor(CHAT_ID)).toBe(1)
    client.stop()
  })

  it('rejects a non-advancing page instead of looping forever', async () => {
    const server = new MockWebSocketServer({ senderId: USER_ID })
    const history: HistoryAdapter = {
      listChats: vi.fn().mockResolvedValue([{ id: CHAT_ID }]),
      getMessages: vi
        .fn()
        .mockResolvedValue({ messages: [], next_after_seq: null, has_more_after: true }),
    }
    const client = createClient(history, server)
    client.start()
    await flushMicrotasks()
    expect(client.getSnapshot().history).toBe('error')
    expect(client.getSyncedCursor(CHAT_ID)).toBe(0)
    expect(history.getMessages).toHaveBeenCalledOnce()
    client.stop()
  })
})

describe('automatic history retry', () => {
  beforeEach(() => vi.useFakeTimers())
  afterEach(() => {
    vi.restoreAllMocks()
    vi.clearAllTimers()
    vi.useRealTimers()
  })

  it('recovers History in a hidden tab and sends pending on the same WebSocket', async () => {
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden')
    const listChats = vi
      .fn()
      .mockResolvedValueOnce([])
      .mockRejectedValueOnce(new Error('503 service unavailable'))
      .mockResolvedValueOnce([])
    const history: HistoryAdapter = { listChats, getMessages: vi.fn() }
    const server = new MockWebSocketServer({ senderId: USER_ID })
    const webSocketFactory = vi.fn(server.webSocketFactory)
    const client = new MessengerWebSocketClient({
      wsOrigin: 'ws://localhost',
      accessToken: 'access',
      currentUserId: USER_ID,
      webSocketFactory,
      history,
      random: () => 0.5,
    })

    client.start()
    await flushMicrotasks()
    expect(client.getSnapshot().history).toBe('ready')

    server.disconnectAll(1013, 'temporary disconnect')
    client.sendMessage(CHAT_ID, 'pending body', CLIENT_ID)
    expect(client.getSnapshot().pending[0]).toMatchObject({
      clientMsgId: CLIENT_ID,
      body: 'pending body',
      status: 'pending',
      attempts: 0,
    })

    await vi.advanceTimersByTimeAsync(1_000)
    await flushMicrotasks()

    expect(webSocketFactory).toHaveBeenCalledTimes(2)
    expect(client.getSnapshot().history).toBe('error')
    expect(client.getSnapshot().pending[0]?.attempts).toBe(0)
    expect(server.received).toHaveLength(0)

    await vi.advanceTimersByTimeAsync(1_000)
    await flushMicrotasks()
    await vi.advanceTimersByTimeAsync(0)

    expect(listChats).toHaveBeenCalledTimes(3)
    expect(client.getSnapshot().history).toBe('ready')
    expect(client.getSnapshot().transport).toBe('connected')
    expect(client.getSnapshot().pending[0]).toMatchObject({
      clientMsgId: CLIENT_ID,
      body: 'pending body',
      attempts: 1,
    })
    expect(server.received).toHaveLength(1)
    expect(server.received[0]?.payload).toEqual({
      chat_id: CHAT_ID,
      client_msg_id: CLIENT_ID,
      body: 'pending body',
    })
    expect(webSocketFactory).toHaveBeenCalledTimes(2)

    client.stop()
  })

  it('queues messages sent after reconnect until History has caught up', async () => {
    const delayed = deferred<HistoryPage>()
    const getMessages = vi.fn().mockReturnValueOnce(delayed.promise)
    const listChats = vi
      .fn()
      .mockResolvedValueOnce([])
      .mockResolvedValue([{ id: CHAT_ID }])
    const server = new MockWebSocketServer({ senderId: USER_ID })
    const client = new MessengerWebSocketClient({
      wsOrigin: 'ws://localhost',
      accessToken: 'access',
      currentUserId: USER_ID,
      webSocketFactory: server.webSocketFactory,
      history: { listChats, getMessages },
      random: () => 0.5,
    })
    client.start()
    await flushMicrotasks()
    server.disconnectAll(1013)
    await vi.advanceTimersByTimeAsync(1_000)
    expect(client.getSnapshot()).toMatchObject({ transport: 'connected', history: 'syncing' })

    client.sendMessage(CHAT_ID, 'queued while catching up', CLIENT_ID)
    expect(server.received).toHaveLength(0)
    expect(client.getSnapshot().pending[0]).toMatchObject({ status: 'pending', attempts: 0 })

    delayed.resolve({ messages: [], next_after_seq: null, has_more_after: false })
    await flushMicrotasks()
    expect(client.getSnapshot().history).toBe('ready')
    expect(server.received).toHaveLength(1)
    expect(server.received[0]?.payload.client_msg_id).toBe(CLIENT_ID)
    client.stop()
  })

  it('does not fetch History pages if listChats resolves after stop', async () => {
    const delayed = deferred<readonly { id: string }[]>()
    const listChats = vi.fn().mockReturnValue(delayed.promise)
    const getMessages = vi.fn().mockResolvedValue({
      messages: [message(1)],
      next_after_seq: 1,
      has_more_after: false,
    })
    const server = new MockWebSocketServer({ senderId: USER_ID })
    const client = createClient({ listChats, getMessages }, server)
    client.start()
    await flushMicrotasks()
    expect(listChats).toHaveBeenCalledOnce()

    client.stop()
    delayed.resolve([{ id: CHAT_ID }])
    await flushMicrotasks()
    expect(getMessages).not.toHaveBeenCalled()
    expect(client.getSyncedCursor(CHAT_ID)).toBe(0)
    expect(client.getSnapshot().messages).toEqual([])
  })

  it('keeps a scheduled History recovery retry when the tab becomes hidden', async () => {
    let visibilityState: DocumentVisibilityState = 'visible'
    vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => visibilityState)
    const listChats = vi
      .fn()
      .mockRejectedValueOnce(new Error('503 service unavailable'))
      .mockResolvedValueOnce([])
    const history: HistoryAdapter = { listChats, getMessages: vi.fn() }
    const server = new MockWebSocketServer({ senderId: USER_ID })
    const client = new MessengerWebSocketClient({
      wsOrigin: 'ws://localhost',
      accessToken: 'access',
      currentUserId: USER_ID,
      webSocketFactory: server.webSocketFactory,
      history,
      random: () => 0.5,
    })

    client.start()
    await flushMicrotasks()
    expect(client.getSnapshot().history).toBe('error')

    visibilityState = 'hidden'
    document.dispatchEvent(new Event('visibilitychange'))
    await vi.advanceTimersByTimeAsync(1_000)
    await flushMicrotasks()

    expect(listChats).toHaveBeenCalledTimes(2)
    expect(client.getSnapshot().history).toBe('ready')

    client.stop()
  })

  it('deduplicates visibility synchronization with an active hidden-tab recovery retry', async () => {
    let visibilityState: DocumentVisibilityState = 'hidden'
    vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => visibilityState)
    const retry = deferred<readonly { id: string }[]>()
    const listChats = vi
      .fn()
      .mockRejectedValueOnce(new Error('503 service unavailable'))
      .mockReturnValueOnce(retry.promise)
    const history: HistoryAdapter = { listChats, getMessages: vi.fn() }
    const server = new MockWebSocketServer({ senderId: USER_ID })
    const client = new MessengerWebSocketClient({
      wsOrigin: 'ws://localhost',
      accessToken: 'access',
      currentUserId: USER_ID,
      webSocketFactory: server.webSocketFactory,
      history,
      random: () => 0.5,
    })

    client.start()
    await flushMicrotasks()
    expect(client.getSnapshot().history).toBe('error')

    await vi.advanceTimersByTimeAsync(1_000)
    await flushMicrotasks()
    expect(listChats).toHaveBeenCalledTimes(2)

    visibilityState = 'visible'
    document.dispatchEvent(new Event('visibilitychange'))
    await vi.advanceTimersByTimeAsync(5_000)
    expect(listChats).toHaveBeenCalledTimes(2)

    retry.resolve([])
    await flushMicrotasks()
    expect(client.getSnapshot().history).toBe('ready')

    client.stop()
  })

  it('uses exponential backoff across failures and resets it after success', async () => {
    const listChats = vi
      .fn()
      .mockRejectedValueOnce(new Error('first failure'))
      .mockRejectedValueOnce(new Error('second failure'))
      .mockResolvedValueOnce([])
      .mockRejectedValueOnce(new Error('failure after recovery'))
      .mockResolvedValueOnce([])
    const history: HistoryAdapter = { listChats, getMessages: vi.fn() }
    const server = new MockWebSocketServer({ senderId: USER_ID })
    const client = new MessengerWebSocketClient({
      wsOrigin: 'ws://localhost',
      accessToken: 'access',
      currentUserId: USER_ID,
      webSocketFactory: server.webSocketFactory,
      history,
      random: () => 0.5,
    })

    client.start()
    await flushMicrotasks()
    expect(client.getSnapshot().history).toBe('error')

    await vi.advanceTimersByTimeAsync(999)
    expect(listChats).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1)
    await flushMicrotasks()
    expect(listChats).toHaveBeenCalledTimes(2)
    expect(client.getSnapshot().history).toBe('error')

    await vi.advanceTimersByTimeAsync(1_999)
    expect(listChats).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(1)
    await flushMicrotasks()
    expect(listChats).toHaveBeenCalledTimes(3)
    expect(client.getSnapshot().history).toBe('ready')

    await client.synchronizeHistory()
    expect(listChats).toHaveBeenCalledTimes(4)
    expect(client.getSnapshot().history).toBe('error')
    await vi.advanceTimersByTimeAsync(999)
    expect(listChats).toHaveBeenCalledTimes(4)
    await vi.advanceTimersByTimeAsync(1)
    await flushMicrotasks()
    expect(listChats).toHaveBeenCalledTimes(5)
    expect(client.getSnapshot().history).toBe('ready')

    client.stop()
  })

  it('retries an interrupted page from the last confirmed safe cursor', async () => {
    const getMessages = vi
      .fn()
      .mockResolvedValueOnce({ messages: [message(1)], next_after_seq: 1, has_more_after: false })
      .mockResolvedValueOnce({ messages: [message(2)], next_after_seq: 2, has_more_after: true })
      .mockRejectedValueOnce(new Error('next page unavailable'))
      .mockResolvedValueOnce({
        messages: [message(2), message(3)],
        next_after_seq: 3,
        has_more_after: false,
      })
    const history: HistoryAdapter = {
      listChats: vi.fn().mockResolvedValue([{ id: CHAT_ID }]),
      getMessages,
    }
    const server = new MockWebSocketServer({ senderId: USER_ID })
    const client = new MessengerWebSocketClient({
      wsOrigin: 'ws://localhost',
      accessToken: 'access',
      currentUserId: USER_ID,
      webSocketFactory: server.webSocketFactory,
      history,
      random: () => 0.5,
    })

    client.start()
    await flushMicrotasks()
    expect(client.getSyncedCursor(CHAT_ID)).toBe(1)

    await client.synchronizeHistory()
    expect(client.getSnapshot().history).toBe('error')
    expect(client.getSyncedCursor(CHAT_ID)).toBe(1)

    await vi.advanceTimersByTimeAsync(1_000)
    await flushMicrotasks()

    expect(getMessages).toHaveBeenNthCalledWith(4, CHAT_ID, 'access', {
      afterSeq: 1,
      limit: 100,
    })
    expect(client.getSnapshot().messages.map((item) => item.seq)).toEqual([1, 2, 3])
    expect(client.getSyncedCursor(CHAT_ID)).toBe(3)
    expect(client.getSnapshot().history).toBe('ready')

    client.stop()
  })

  it('does not start parallel History requests or keep an obsolete retry timer', async () => {
    const recovered = deferred<readonly { id: string }[]>()
    const listChats = vi
      .fn()
      .mockRejectedValueOnce(new Error('temporary failure'))
      .mockReturnValueOnce(recovered.promise)
    const history: HistoryAdapter = { listChats, getMessages: vi.fn() }
    const server = new MockWebSocketServer({ senderId: USER_ID })
    const client = new MessengerWebSocketClient({
      wsOrigin: 'ws://localhost',
      accessToken: 'access',
      currentUserId: USER_ID,
      webSocketFactory: server.webSocketFactory,
      history,
      random: () => 0.5,
    })

    client.start()
    await flushMicrotasks()
    expect(client.getSnapshot().history).toBe('error')

    const firstSync = client.synchronizeHistory()
    const duplicateSync = client.synchronizeHistory()
    expect(duplicateSync).toBe(firstSync)
    expect(listChats).toHaveBeenCalledTimes(2)

    await vi.advanceTimersByTimeAsync(5_000)
    expect(listChats).toHaveBeenCalledTimes(2)

    recovered.resolve([])
    await firstSync
    expect(client.getSnapshot().history).toBe('ready')

    client.stop()
  })

  it('cancels a scheduled History retry on stop', async () => {
    const listChats = vi.fn().mockRejectedValue(new Error('temporary failure'))
    const history: HistoryAdapter = { listChats, getMessages: vi.fn() }
    const server = new MockWebSocketServer({ senderId: USER_ID })
    const client = new MessengerWebSocketClient({
      wsOrigin: 'ws://localhost',
      accessToken: 'access',
      currentUserId: USER_ID,
      webSocketFactory: server.webSocketFactory,
      history,
      random: () => 0.5,
    })

    client.start()
    await flushMicrotasks()
    expect(client.getSnapshot().history).toBe('error')

    client.stop()
    expect(vi.getTimerCount()).toBe(0)
    await vi.advanceTimersByTimeAsync(60_000)

    expect(listChats).toHaveBeenCalledOnce()
    expect(client.getSnapshot().transport).toBe('stopped')
  })

  it('discards a scheduled History retry when a new WebSocket generation starts', async () => {
    const listChats = vi
      .fn()
      .mockResolvedValueOnce([])
      .mockRejectedValueOnce(new Error('temporary failure'))
      .mockResolvedValueOnce([])
    const history: HistoryAdapter = { listChats, getMessages: vi.fn() }
    const server = new MockWebSocketServer({ senderId: USER_ID })
    const webSocketFactory = vi.fn(server.webSocketFactory)
    const client = new MessengerWebSocketClient({
      wsOrigin: 'ws://localhost',
      accessToken: 'access',
      currentUserId: USER_ID,
      webSocketFactory,
      history,
      random: () => 0.5,
    })

    client.start()
    await flushMicrotasks()
    await client.synchronizeHistory()
    expect(client.getSnapshot().history).toBe('error')

    server.disconnectAll(1013, 'new generation')
    await vi.advanceTimersByTimeAsync(1_000)
    await flushMicrotasks()

    expect(webSocketFactory).toHaveBeenCalledTimes(2)
    expect(listChats).toHaveBeenCalledTimes(3)
    expect(client.getSnapshot().history).toBe('ready')

    await vi.advanceTimersByTimeAsync(2_000)
    expect(listChats).toHaveBeenCalledTimes(3)

    client.stop()
  })

  it('ignores completion of an in-flight History request from an old generation', async () => {
    const staleRequest = deferred<readonly { id: string }[]>()
    const listChats = vi
      .fn()
      .mockResolvedValueOnce([])
      .mockReturnValueOnce(staleRequest.promise)
      .mockResolvedValueOnce([])
    const history: HistoryAdapter = { listChats, getMessages: vi.fn() }
    const server = new MockWebSocketServer({ senderId: USER_ID })
    const client = new MessengerWebSocketClient({
      wsOrigin: 'ws://localhost',
      accessToken: 'access',
      currentUserId: USER_ID,
      webSocketFactory: server.webSocketFactory,
      history,
      random: () => 0.5,
    })

    client.start()
    await flushMicrotasks()
    const staleSync = client.synchronizeHistory()
    await flushMicrotasks()

    server.disconnectAll(1013, 'new generation')
    await vi.advanceTimersByTimeAsync(1_000)
    await flushMicrotasks()
    expect(client.getSnapshot().history).toBe('ready')

    staleRequest.reject(new Error('stale failure'))
    await staleSync
    await flushMicrotasks()

    expect(client.getSnapshot().history).toBe('ready')
    await vi.advanceTimersByTimeAsync(2_000)
    expect(listChats).toHaveBeenCalledTimes(3)

    client.stop()
  })
})

describe('message retry backoff during History synchronization', () => {
  beforeEach(() => vi.useFakeTimers())
  afterEach(() => {
    vi.restoreAllMocks()
    vi.clearAllTimers()
    vi.useRealTimers()
  })

  it('backs off the queued sends after message.send is rate limited', async () => {
    const server = new MockWebSocketServer({
      senderId: USER_ID,
      ackDelayMs: 50,
      newDelayMs: 50,
    })
    const client = new MessengerWebSocketClient({
      wsOrigin: 'ws://localhost',
      accessToken: 'access',
      currentUserId: USER_ID,
      webSocketFactory: server.webSocketFactory,
      random: () => 0.5,
    })

    client.start()
    await flushMicrotasks()
    server.disconnectAll(1013)
    const first = client.sendMessage(CHAT_ID, 'first in queue', CLIENT_ID)
    const second = client.sendMessage(CHAT_ID, 'second in queue')
    rateLimitNextMessage(server)

    await vi.advanceTimersByTimeAsync(1_000)
    expect(server.received.map((event) => event.payload.client_msg_id)).toEqual([first.clientMsgId])
    await vi.advanceTimersByTimeAsync(999)
    expect(server.received).toHaveLength(1)

    await vi.advanceTimersByTimeAsync(1)
    expect(server.received).toHaveLength(2)
    await vi.advanceTimersByTimeAsync(50)
    expect(server.received.map((event) => event.payload.client_msg_id)).toEqual([
      first.clientMsgId,
      first.clientMsgId,
      second.clientMsgId,
    ])
    expect(server.received[1]?.payload).toEqual(server.received[0]?.payload)
    expect(server.received[1]?.id).not.toBe(server.received[0]?.id)
    client.stop()
  })

  it('honors a twenty-second rate limit and then sends the first ready message in queue order', async () => {
    const server = new MockWebSocketServer({
      senderId: USER_ID,
      ackDelayMs: 50,
      newDelayMs: 50,
    })
    const client = new MessengerWebSocketClient({
      wsOrigin: 'ws://localhost',
      accessToken: 'access',
      currentUserId: USER_ID,
      webSocketFactory: server.webSocketFactory,
      random: () => 0.5,
    })

    client.start()
    await flushMicrotasks()
    server.failNextCommand({
      code: 'temporarily_unavailable',
      message: 'retry later',
      retryable: true,
      request_type: 'message.send',
      client_msg_id: null,
    })
    const earlier = client.sendMessage(CHAT_ID, 'waiting for temporary retry', CLIENT_ID)
    rateLimitNextMessage(server, 20_000)
    const limited = client.sendMessage(CHAT_ID, 'waiting for new token')

    await vi.advanceTimersByTimeAsync(19_999)
    expect(server.received.map((event) => event.payload.client_msg_id)).toEqual([
      earlier.clientMsgId,
      limited.clientMsgId,
    ])
    expect(client.getSnapshot().pending).toMatchObject([
      { attempts: 1, status: 'pending' },
      { attempts: 1, status: 'pending' },
    ])

    await vi.advanceTimersByTimeAsync(1)
    expect(server.received[2]?.payload.client_msg_id).toBe(earlier.clientMsgId)
    await vi.advanceTimersByTimeAsync(100)
    expect(server.received).toHaveLength(4)
    expect(server.received[3]?.payload).toEqual(server.received[1]?.payload)
    expect(server.received[3]?.id).not.toBe(server.received[1]?.id)
    expect(client.getSnapshot().pending).toMatchObject([
      { attempts: 2, status: 'sent' },
      { attempts: 2, status: 'sent' },
    ])
    client.stop()
  })

  it('waits past the maximum browser timeout without sending early', async () => {
    const server = new MockWebSocketServer({ senderId: USER_ID })
    const client = new MessengerWebSocketClient({
      wsOrigin: 'ws://localhost',
      accessToken: 'access',
      currentUserId: USER_ID,
      webSocketFactory: server.webSocketFactory,
      random: () => 0.5,
    })

    client.start()
    await flushMicrotasks()
    const delay = 2_147_483_647 + 100
    rateLimitNextMessage(server, delay)
    client.sendMessage(CHAT_ID, 'long rate limit', CLIENT_ID)

    await vi.advanceTimersByTimeAsync(delay - 1)
    expect(server.received).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(server.received).toHaveLength(2)
    expect(server.received[1]?.payload).toEqual(server.received[0]?.payload)
    client.stop()
  })

  it('preserves a rate-limited retry deadline across periodic History sync', async () => {
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible')
    const listChats = vi.fn().mockResolvedValue([])
    const history: HistoryAdapter = { listChats, getMessages: vi.fn() }
    const server = new MockWebSocketServer({ senderId: USER_ID })
    const client = new MessengerWebSocketClient({
      wsOrigin: 'ws://localhost',
      accessToken: 'access',
      currentUserId: USER_ID,
      webSocketFactory: server.webSocketFactory,
      history,
      random: () => 0.5,
    })

    client.start()
    await flushMicrotasks()
    await vi.advanceTimersByTimeAsync(29_900)

    rateLimitNextMessage(server)
    client.sendMessage(CHAT_ID, 'rate limited', CLIENT_ID)
    expect(server.received).toHaveLength(1)
    expect(client.getSnapshot().pending[0]).toMatchObject({ attempts: 1, status: 'pending' })

    await vi.advanceTimersByTimeAsync(100)
    await flushMicrotasks()
    expect(listChats).toHaveBeenCalledTimes(2)
    expect(server.received).toHaveLength(1)
    expect(client.getSnapshot().pending[0]?.attempts).toBe(1)

    await vi.advanceTimersByTimeAsync(899)
    expect(server.received).toHaveLength(1)
    expect(client.getSnapshot().pending[0]?.attempts).toBe(1)

    await vi.advanceTimersByTimeAsync(1)
    expect(server.received).toHaveLength(2)
    expect(server.received[1]?.id).not.toBe(server.received[0]?.id)
    expect(server.received[1]?.payload).toEqual(server.received[0]?.payload)
    expect(client.getSnapshot().pending[0]?.attempts).toBe(2)

    client.stop()
  })

  it('preserves a rate-limited retry deadline across visibility History sync', async () => {
    let visibilityState: DocumentVisibilityState = 'hidden'
    vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => visibilityState)
    const listChats = vi.fn().mockResolvedValue([])
    const history: HistoryAdapter = { listChats, getMessages: vi.fn() }
    const server = new MockWebSocketServer({ senderId: USER_ID })
    const client = new MessengerWebSocketClient({
      wsOrigin: 'ws://localhost',
      accessToken: 'access',
      currentUserId: USER_ID,
      webSocketFactory: server.webSocketFactory,
      history,
      random: () => 0.5,
    })

    client.start()
    await flushMicrotasks()
    rateLimitNextMessage(server)
    client.sendMessage(CHAT_ID, 'rate limited', CLIENT_ID)

    await vi.advanceTimersByTimeAsync(100)
    visibilityState = 'visible'
    document.dispatchEvent(new Event('visibilitychange'))
    await flushMicrotasks()

    expect(listChats).toHaveBeenCalledTimes(2)
    expect(server.received).toHaveLength(1)
    expect(client.getSnapshot().pending[0]?.attempts).toBe(1)

    await vi.advanceTimersByTimeAsync(899)
    expect(server.received).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(server.received).toHaveLength(2)
    expect(client.getSnapshot().pending[0]?.attempts).toBe(2)

    client.stop()
  })

  it('does not bypass maxAutomaticAttempts after successful History sync', async () => {
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden')
    const history: HistoryAdapter = {
      listChats: vi.fn().mockResolvedValue([]),
      getMessages: vi.fn(),
    }
    const server = new MockWebSocketServer({ senderId: USER_ID })
    const client = new MessengerWebSocketClient({
      wsOrigin: 'ws://localhost',
      accessToken: 'access',
      currentUserId: USER_ID,
      webSocketFactory: server.webSocketFactory,
      history,
      maxAutomaticAttempts: 1,
      random: () => 0.5,
    })

    client.start()
    await flushMicrotasks()
    rateLimitNextMessage(server)
    client.sendMessage(CHAT_ID, 'limited attempts', CLIENT_ID)
    expect(client.getSnapshot().pending[0]).toMatchObject({
      attempts: 1,
      status: 'failed',
      errorCode: 'retry_limit_reached',
    })

    await client.synchronizeHistory()
    await vi.advanceTimersByTimeAsync(10_000)

    expect(server.received).toHaveLength(1)
    expect(client.getSnapshot().pending[0]?.attempts).toBe(1)

    client.stop()
  })

  it('keeps the scheduled send backoff across a reconnect and completed recovery', async () => {
    const history: HistoryAdapter = {
      listChats: vi.fn().mockResolvedValue([]),
      getMessages: vi.fn(),
    }
    const server = new MockWebSocketServer({
      senderId: USER_ID,
      ackDelayMs: 50,
      newDelayMs: 50,
    })
    const client = new MessengerWebSocketClient({
      wsOrigin: 'ws://localhost',
      accessToken: 'access',
      currentUserId: USER_ID,
      webSocketFactory: server.webSocketFactory,
      history,
      random: () => 0.5,
    })
    client.start()
    await flushMicrotasks()

    rateLimitNextMessage(server)
    client.sendMessage(CHAT_ID, 'wait for retry', CLIENT_ID)
    rateLimitNextMessage(server)
    await vi.advanceTimersByTimeAsync(1_000)
    expect(server.received).toHaveLength(2)
    server.disconnectAll(1013)
    const queued = client.sendMessage(CHAT_ID, 'queued across reconnect')

    await vi.advanceTimersByTimeAsync(1_000)
    expect(client.getSnapshot()).toMatchObject({ transport: 'connected', history: 'ready' })
    expect(server.received).toHaveLength(2)
    await vi.advanceTimersByTimeAsync(999)
    expect(server.received).toHaveLength(2)
    await vi.advanceTimersByTimeAsync(1)
    expect(server.received).toHaveLength(3)
    await vi.advanceTimersByTimeAsync(50)
    expect(server.received).toHaveLength(4)
    expect(server.received[2]?.payload.client_msg_id).toBe(CLIENT_ID)
    expect(server.received[3]?.payload.client_msg_id).toBe(queued.clientMsgId)
    client.stop()
  })

  it('ignores an ack from the retired socket and retries after recovering history', async () => {
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden')
    const history: HistoryAdapter = {
      listChats: vi.fn().mockResolvedValue([]),
      getMessages: vi.fn(),
    }
    const server = new MockWebSocketServer({ senderId: OTHER_USER_ID, dropAcks: 1 })
    const client = new MessengerWebSocketClient({
      wsOrigin: 'ws://localhost',
      accessToken: 'access',
      currentUserId: USER_ID,
      webSocketFactory: server.webSocketFactory,
      history,
      ackTimeoutMs: 100,
      random: () => 0.5,
    })

    client.start()
    await flushMicrotasks()
    client.sendMessage(CHAT_ID, 'late ack', CLIENT_ID)
    const firstAttempt = server.received[0]
    const stored = server.storedMessages[0]
    const connection = Array.from(server.connections)[0]
    const onmessage = connection?.onmessage
    if (!firstAttempt || !stored || !onmessage) throw new Error('Expected a sent attempt')

    await vi.advanceTimersByTimeAsync(100)
    onmessage({
      data: JSON.stringify({
        type: 'message.ack',
        id: firstAttempt.id,
        ts: '2026-11-08T12:00:00Z',
        payload: {
          chat_id: stored.chatId,
          client_msg_id: stored.clientMsgId,
          message_id: stored.messageId,
          seq: stored.seq,
          created_at: stored.createdAt,
        },
      }),
    })
    expect(client.getSnapshot().pending[0]?.status).toBe('pending')
    await vi.advanceTimersByTimeAsync(1_001)

    expect(server.received).toHaveLength(2)
    expect(server.received[1]?.payload).toEqual(firstAttempt.payload)
    expect(client.getSnapshot().pending[0]).toMatchObject({ attempts: 2, status: 'sent' })

    client.stop()
  })

  it('cancels a scheduled message retry on stop', async () => {
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden')
    const history: HistoryAdapter = {
      listChats: vi.fn().mockResolvedValue([]),
      getMessages: vi.fn(),
    }
    const server = new MockWebSocketServer({ senderId: USER_ID })
    const client = new MessengerWebSocketClient({
      wsOrigin: 'ws://localhost',
      accessToken: 'access',
      currentUserId: USER_ID,
      webSocketFactory: server.webSocketFactory,
      history,
      random: () => 0.5,
    })

    client.start()
    await flushMicrotasks()
    rateLimitNextMessage(server)
    client.sendMessage(CHAT_ID, 'stop during retry', CLIENT_ID)

    client.stop()
    expect(vi.getTimerCount()).toBe(0)
    await vi.advanceTimersByTimeAsync(1_000)

    expect(server.received).toHaveLength(1)
    expect(client.getSnapshot().pending[0]?.attempts).toBe(1)
  })
})

describe('active tab history synchronization', () => {
  beforeEach(() => vi.useFakeTimers())
  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
    vi.clearAllTimers()
    vi.useRealTimers()
  })

  it('recovers a lost message from History after thirty seconds without reconnecting', async () => {
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible')
    const getMessages = vi
      .fn()
      .mockResolvedValueOnce({ messages: [], next_after_seq: null, has_more_after: false })
      .mockResolvedValueOnce({
        messages: [message(1)],
        next_after_seq: 1,
        has_more_after: false,
      })
    const history: HistoryAdapter = {
      listChats: vi.fn().mockResolvedValue([{ id: CHAT_ID }]),
      getMessages,
    }
    const server = new MockWebSocketServer({ senderId: USER_ID })
    const webSocketFactory = vi.fn(server.webSocketFactory)
    const client = new MessengerWebSocketClient({
      wsOrigin: 'ws://localhost',
      accessToken: 'access',
      currentUserId: USER_ID,
      webSocketFactory,
      history,
    })

    client.start()
    await flushMicrotasks()
    expect(client.getSnapshot().messages).toHaveLength(0)

    await vi.advanceTimersByTimeAsync(29_999)
    expect(getMessages).toHaveBeenCalledOnce()
    await vi.advanceTimersByTimeAsync(1)
    await flushMicrotasks()

    expect(getMessages).toHaveBeenCalledTimes(2)
    expect(client.getSnapshot().messages.map((item) => item.seq)).toEqual([1])
    expect(client.getSyncedCursor(CHAT_ID)).toBe(1)
    expect(webSocketFactory).toHaveBeenCalledOnce()
    expect(server.connections.size).toBe(1)

    client.stop()
  })

  it('pauses periodic sync while hidden and synchronizes immediately when visible', async () => {
    let visibilityState: DocumentVisibilityState = 'hidden'
    vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => visibilityState)
    const getMessages = vi
      .fn()
      .mockResolvedValueOnce({ messages: [], next_after_seq: null, has_more_after: false })
      .mockResolvedValueOnce({
        messages: [message(1)],
        next_after_seq: 1,
        has_more_after: false,
      })
    const history: HistoryAdapter = {
      listChats: vi.fn().mockResolvedValue([{ id: CHAT_ID }]),
      getMessages,
    }
    const server = new MockWebSocketServer({ senderId: USER_ID })
    const client = createClient(history, server)

    client.start()
    await flushMicrotasks()
    expect(getMessages).toHaveBeenCalledOnce()

    await vi.advanceTimersByTimeAsync(60_000)
    expect(getMessages).toHaveBeenCalledOnce()

    visibilityState = 'visible'
    document.dispatchEvent(new Event('visibilitychange'))
    await flushMicrotasks()

    expect(getMessages).toHaveBeenCalledTimes(2)
    expect(client.getSnapshot().messages.map((item) => item.seq)).toEqual([1])
    expect(client.getSyncedCursor(CHAT_ID)).toBe(1)

    client.stop()
  })

  it('deduplicates periodic and visibility synchronization while a request is active', async () => {
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible')
    const activeSync = deferred<readonly { id: string }[]>()
    const listChats = vi.fn().mockResolvedValueOnce([]).mockReturnValueOnce(activeSync.promise)
    const history: HistoryAdapter = { listChats, getMessages: vi.fn() }
    const server = new MockWebSocketServer({ senderId: USER_ID })
    const client = createClient(history, server)

    client.start()
    await flushMicrotasks()
    await vi.advanceTimersByTimeAsync(30_000)
    await flushMicrotasks()
    expect(listChats).toHaveBeenCalledTimes(2)

    document.dispatchEvent(new Event('visibilitychange'))
    document.dispatchEvent(new Event('visibilitychange'))
    await vi.advanceTimersByTimeAsync(60_000)
    expect(listChats).toHaveBeenCalledTimes(2)

    activeSync.resolve([])
    await flushMicrotasks()
    expect(client.getSnapshot().history).toBe('ready')

    client.stop()
  })

  it('hands a periodic failure to History backoff without advancing the safe cursor', async () => {
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible')
    const getMessages = vi
      .fn()
      .mockResolvedValueOnce({ messages: [message(1)], next_after_seq: 1, has_more_after: false })
      .mockResolvedValueOnce({ messages: [message(2)], next_after_seq: 2, has_more_after: true })
      .mockRejectedValueOnce(new Error('history unavailable'))
      .mockResolvedValueOnce({
        messages: [message(2), message(3)],
        next_after_seq: 3,
        has_more_after: false,
      })
    const history: HistoryAdapter = {
      listChats: vi.fn().mockResolvedValue([{ id: CHAT_ID }]),
      getMessages,
    }
    const server = new MockWebSocketServer({ senderId: USER_ID })
    const client = new MessengerWebSocketClient({
      wsOrigin: 'ws://localhost',
      accessToken: 'access',
      currentUserId: USER_ID,
      webSocketFactory: server.webSocketFactory,
      history,
      random: () => 0.5,
    })

    client.start()
    await flushMicrotasks()
    expect(client.getSyncedCursor(CHAT_ID)).toBe(1)

    await vi.advanceTimersByTimeAsync(30_000)
    await flushMicrotasks()
    expect(client.getSnapshot().history).toBe('error')
    expect(client.getSyncedCursor(CHAT_ID)).toBe(1)

    await vi.advanceTimersByTimeAsync(999)
    expect(getMessages).toHaveBeenCalledTimes(3)
    await vi.advanceTimersByTimeAsync(1)
    await flushMicrotasks()

    expect(getMessages).toHaveBeenNthCalledWith(4, CHAT_ID, 'access', {
      afterSeq: 1,
      limit: 100,
    })
    expect(client.getSnapshot().messages.map((item) => item.seq)).toEqual([1, 2, 3])
    expect(client.getSyncedCursor(CHAT_ID)).toBe(3)
    expect(client.getSnapshot().history).toBe('ready')

    client.stop()
  })

  it('removes periodic timers and the visibility listener on stop', async () => {
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible')
    const removeEventListener = vi.spyOn(document, 'removeEventListener')
    const listChats = vi.fn().mockResolvedValue([])
    const history: HistoryAdapter = { listChats, getMessages: vi.fn() }
    const server = new MockWebSocketServer({ senderId: USER_ID })
    const client = createClient(history, server)

    client.start()
    await flushMicrotasks()
    client.stop()

    expect(removeEventListener).toHaveBeenCalledWith('visibilitychange', expect.any(Function))
    expect(vi.getTimerCount()).toBe(0)

    document.dispatchEvent(new Event('visibilitychange'))
    await vi.advanceTimersByTimeAsync(60_000)
    expect(listChats).toHaveBeenCalledOnce()
  })

  it('does not require document in a non-browser environment', async () => {
    vi.stubGlobal('document', undefined)
    const history: HistoryAdapter = {
      listChats: vi.fn().mockResolvedValue([]),
      getMessages: vi.fn(),
    }
    const server = new MockWebSocketServer({ senderId: USER_ID })
    const client = createClient(history, server)

    expect(() => client.start()).not.toThrow()
    await flushMicrotasks()
    expect(client.getSnapshot().history).toBe('ready')

    client.stop()
    expect(vi.getTimerCount()).toBe(0)
  })
})

interface ServerHistoryOptions {
  /** Server-side page size; when smaller than the client's limit, History spans several pages. */
  pageLimit?: number
  /** Rows written by other members; mutate the array to simulate messages that arrive offline. */
  extraRows?: HistoryMessage[]
  /** Holds the page requested with this afterSeq until the returned promise settles. */
  gate?: (afterSeq: number) => Promise<void> | undefined
}

/** History backed by the mock server store: REST rows carry no client_msg_id. */
function serverHistory(
  server: MockWebSocketServer,
  calls: string[] = [],
  { pageLimit = Number.POSITIVE_INFINITY, extraRows = [], gate }: ServerHistoryOptions = {},
) {
  const listChats = vi.fn(async (_token: string, mode?: 'initial' | 'reconnect') => {
    calls.push(`list:${mode ?? 'sync'}`)
    return [{ id: CHAT_ID }]
  })
  const getMessages = vi.fn(
    async (chatId: string, _token: string, options: { afterSeq: number; limit: number }) => {
      calls.push(`page:${options.afterSeq}:sent=${server.received.length}`)
      await gate?.(options.afterSeq)
      const remaining = [
        ...server.storedMessages.map((stored) => ({
          id: stored.messageId,
          chat_id: stored.chatId,
          seq: stored.seq,
          sender_id: stored.senderId,
          body: stored.body,
          created_at: stored.createdAt,
        })),
        ...extraRows,
      ]
        .filter((row) => row.chat_id === chatId && row.seq > options.afterSeq)
        .sort((left, right) => left.seq - right.seq)
      const rows = remaining.slice(0, Math.min(options.limit, pageLimit))
      return {
        messages: rows,
        next_after_seq: rows.at(-1)?.seq ?? null,
        has_more_after: remaining.length > rows.length,
      } satisfies HistoryPage
    },
  )
  return { listChats, getMessages } satisfies HistoryAdapter
}

function ownNewEvent(stored: MockWebSocketServer['storedMessages'][number]): MessageNewEvent {
  return {
    type: 'message.new',
    id: '50000000-0000-4000-8000-0000000000ff',
    ts: stored.createdAt,
    payload: {
      chat_id: stored.chatId,
      client_msg_id: stored.clientMsgId,
      message_id: stored.messageId,
      sender_id: stored.senderId,
      seq: stored.seq,
      body: stored.body,
      created_at: stored.createdAt,
    },
  }
}

describe('send recovery against an idempotent backend (#149)', () => {
  beforeEach(() => vi.useFakeTimers())
  afterEach(() => {
    vi.restoreAllMocks()
    vi.clearAllTimers()
    vi.useRealTimers()
  })

  it('catches up History before retrying a send dropped before ack and keeps one record', async () => {
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden')
    const server = new MockWebSocketServer({ senderId: USER_ID, dropAcks: 1, newDelayMs: 60_000 })
    const calls: string[] = []
    const client = new MessengerWebSocketClient({
      wsOrigin: 'ws://localhost',
      accessToken: 'access',
      currentUserId: USER_ID,
      webSocketFactory: server.webSocketFactory,
      history: serverHistory(server, calls),
      random: () => 0.5,
    })
    client.start()
    await flushMicrotasks()
    expect(client.getSnapshot().history).toBe('ready')

    client.sendMessage(CHAT_ID, 'saved before drop', CLIENT_ID)
    const stored = server.storedMessages[0]
    if (!stored) throw new Error('Expected the first attempt to be stored')
    expect(server.received).toHaveLength(1)
    expect(client.getSnapshot().pending[0]?.status).toBe('pending')

    calls.length = 0
    server.disconnectAll(1001, 'server restart')
    expect(client.getSnapshot().pending[0]?.status).toBe('pending')
    await vi.advanceTimersByTimeAsync(1_000)
    await vi.advanceTimersByTimeAsync(1)

    expect(calls).toEqual(['list:reconnect', 'page:0:sent=1'])
    expect(server.received).toHaveLength(2)
    expect(server.received[1]?.payload).toEqual(server.received[0]?.payload)
    expect(server.received[1]?.id).not.toBe(server.received[0]?.id)
    expect(server.storedMessages).toHaveLength(1)
    expect(client.getSnapshot().pending).toMatchObject([
      { status: 'sent', clientMsgId: CLIENT_ID, messageId: stored.messageId, seq: stored.seq },
    ])
    expect(client.getSnapshot().messages.map((item) => item.id)).toEqual([stored.messageId])
    expect(client.getSyncedCursor(CHAT_ID)).toBe(stored.seq)

    // The first attempt's fan-out lands late on the replacement socket.
    await vi.advanceTimersByTimeAsync(60_000)
    expect(client.getSnapshot().messages.map((item) => item.id)).toEqual([stored.messageId])
    expect(client.getSnapshot().pending).toMatchObject([{ status: 'sent' }])
    expect(server.received).toHaveLength(2)
    client.stop()
  })

  it('pages History through next_after_seq on reconnect and retries a dropped send only after the last page', async () => {
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden')
    const server = new MockWebSocketServer({ senderId: USER_ID, dropAcks: 1, newDelayMs: 60_000 })
    // Seq 1–2 belong to another member and only become visible in History while we are offline.
    server.ensureSequenceAtLeast(CHAT_ID, 2)
    const offlineRows: HistoryMessage[] = []
    const secondPage = deferred<void>()
    const calls: string[] = []
    const history = serverHistory(server, calls, {
      pageLimit: 2,
      extraRows: offlineRows,
      gate: (afterSeq) => (afterSeq === 2 ? secondPage.promise : undefined),
    })
    const client = new MessengerWebSocketClient({
      wsOrigin: 'ws://localhost',
      accessToken: 'access',
      currentUserId: USER_ID,
      webSocketFactory: server.webSocketFactory,
      history,
      random: () => 0.5,
    })
    client.start()
    await flushMicrotasks()
    expect(client.getSnapshot().history).toBe('ready')
    expect(client.getSyncedCursor(CHAT_ID)).toBe(0)

    client.sendMessage(CHAT_ID, 'saved before drop', CLIENT_ID)
    const stored = server.storedMessages[0]
    if (!stored) throw new Error('Expected the first attempt to be stored')
    expect(stored.seq).toBe(3)
    expect(server.received).toHaveLength(1)

    calls.length = 0
    history.getMessages.mockClear()
    server.disconnectAll(1001, 'server restart')
    offlineRows.push(message(1), message(2))
    await vi.advanceTimersByTimeAsync(1_000)
    await vi.advanceTimersByTimeAsync(1)

    // First page is merged, second page is in flight: the send must still wait.
    expect(calls).toEqual(['list:reconnect', 'page:0:sent=1', 'page:2:sent=1'])
    expect(history.getMessages).toHaveBeenNthCalledWith(1, CHAT_ID, 'access', {
      afterSeq: 0,
      limit: 100,
    })
    expect(history.getMessages).toHaveBeenNthCalledWith(2, CHAT_ID, 'access', {
      afterSeq: 2,
      limit: 100,
    })
    expect(client.getSnapshot().history).toBe('syncing')
    expect(server.received).toHaveLength(1)
    expect(client.getSnapshot().pending).toMatchObject([
      { status: 'pending', clientMsgId: CLIENT_ID },
    ])
    expect(client.getSyncedCursor(CHAT_ID)).toBe(0)

    await vi.advanceTimersByTimeAsync(5_000)
    expect(server.received).toHaveLength(1)

    secondPage.resolve()
    await flushMicrotasks()
    await vi.advanceTimersByTimeAsync(1)

    expect(history.getMessages).toHaveBeenCalledTimes(2)
    expect(client.getSnapshot().history).toBe('ready')
    expect(client.getSyncedCursor(CHAT_ID)).toBe(stored.seq)
    expect(server.received).toHaveLength(2)
    expect(server.received[1]?.payload).toEqual(server.received[0]?.payload)
    expect(server.storedMessages).toHaveLength(1)
    expect(client.getSnapshot().pending).toMatchObject([
      { status: 'sent', clientMsgId: CLIENT_ID, messageId: stored.messageId, seq: stored.seq },
    ])
    const expectedIds = [message(1).id, message(2).id, stored.messageId]
    expect(client.getSnapshot().messages.map((item) => item.id)).toEqual(expectedIds)

    // The first attempt's fan-out lands late on the replacement socket.
    await vi.advanceTimersByTimeAsync(60_000)
    expect(client.getSnapshot().messages.map((item) => item.id)).toEqual(expectedIds)
    expect(server.received).toHaveLength(2)
    client.stop()
  })

  it('confirms a send by its own message.new when the ack never arrives', async () => {
    const server = new MockWebSocketServer({ senderId: USER_ID, dropAcks: 1 })
    const client = new MessengerWebSocketClient({
      wsOrigin: 'ws://localhost',
      accessToken: 'access',
      currentUserId: USER_ID,
      webSocketFactory: server.webSocketFactory,
      history: serverHistory(server),
      ackTimeoutMs: 1_000,
      random: () => 0.5,
    })
    client.start()
    await flushMicrotasks()
    const socket = Array.from(server.connections)[0]
    if (!socket) throw new Error('Expected a connection')
    const close = vi.spyOn(socket, 'close')

    client.sendMessage(CHAT_ID, 'confirmed by new', CLIENT_ID)
    await vi.advanceTimersByTimeAsync(0)
    const stored = server.storedMessages[0]
    if (!stored) throw new Error('Expected a stored message')
    expect(client.getSnapshot().pending).toMatchObject([
      { status: 'sent', messageId: stored.messageId, seq: stored.seq },
    ])

    await vi.advanceTimersByTimeAsync(5_000)
    expect(close).not.toHaveBeenCalled()
    expect(client.getSnapshot().transport).toBe('connected')
    expect(server.received).toHaveLength(1)
    expect(client.getSnapshot().messages.map((item) => item.id)).toEqual([stored.messageId])
    client.stop()
  })

  it('does not resend when its own message.new arrives while reconnect recovery is buffering', async () => {
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden')
    const server = new MockWebSocketServer({ senderId: USER_ID, dropAcks: 1, newDelayMs: 60_000 })
    const history = serverHistory(server)
    const reconnectChats = deferred<{ id: string }[]>()
    history.listChats.mockResolvedValueOnce([{ id: CHAT_ID }])
    history.listChats.mockReturnValueOnce(reconnectChats.promise)
    const client = new MessengerWebSocketClient({
      wsOrigin: 'ws://localhost',
      accessToken: 'access',
      currentUserId: USER_ID,
      webSocketFactory: server.webSocketFactory,
      history,
      random: () => 0.5,
    })
    client.start()
    await flushMicrotasks()

    client.sendMessage(CHAT_ID, 'fan-out during recovery', CLIENT_ID)
    const stored = server.storedMessages[0]
    if (!stored) throw new Error('Expected a stored message')
    server.disconnectAll(1001, 'server restart')
    await vi.advanceTimersByTimeAsync(1_000)
    expect(client.getSnapshot().history).toBe('syncing')

    const replacement = Array.from(server.connections).at(-1)
    if (!replacement) throw new Error('Expected a replacement connection')
    replacement.serverMessage(JSON.stringify(ownNewEvent(stored)))
    expect(client.getSnapshot().pending).toMatchObject([
      { status: 'sent', messageId: stored.messageId },
    ])
    expect(client.getSyncedCursor(CHAT_ID)).toBe(0)

    reconnectChats.resolve([{ id: CHAT_ID }])
    await flushMicrotasks()
    await vi.advanceTimersByTimeAsync(0)

    expect(client.getSnapshot().history).toBe('ready')
    expect(server.received).toHaveLength(1)
    expect(client.getSnapshot().messages.map((item) => item.id)).toEqual([stored.messageId])
    expect(client.getSyncedCursor(CHAT_ID)).toBe(stored.seq)
    client.stop()
  })
})
