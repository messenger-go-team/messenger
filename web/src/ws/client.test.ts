import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { MessageAttachment } from '@/api/attachments'
import { MessengerWebSocketClient } from './client'
import { MockWebSocket, MockWebSocketServer } from './mock/server'
import type {
  ErrorEvent,
  ErrorPayload,
  MessageAckEvent,
  PresenceEvent,
  TypingEvent,
  WebSocketFactory,
  WebSocketLike,
} from './types'

const USER_ID = '60000000-0000-4000-8000-000000000001'
const OTHER_USER_ID = '60000000-0000-4000-8000-000000000002'
const CHAT_ID = '20000000-0000-4000-8000-000000000001'
const OTHER_CHAT_ID = '20000000-0000-4000-8000-000000000002'
const CLIENT_ID = '30000000-0000-4000-8000-000000000001'
const UNKNOWN_CLIENT_ID = '30000000-0000-4000-8000-000000000002'

function ids() {
  let value = 0
  return () => `10000000-0000-4000-8000-${String(++value).padStart(12, '0')}`
}

function flushMicrotasks() {
  return Promise.resolve().then(() => Promise.resolve())
}

function jwtWithPayload(payload: unknown): string {
  return jwtWithJsonPayload(JSON.stringify(payload))
}

function jwtWithJsonPayload(payload: string): string {
  return [
    'header',
    btoa(payload).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''),
    'signature',
  ].join('.')
}

function latestConnection(server: MockWebSocketServer): MockWebSocket {
  const connections = Array.from(server.connections)
  const connection = connections.at(-1)
  if (!connection) throw new Error('Expected a mock connection')
  return connection
}

function deliverActivity(
  socket: MockWebSocket,
  type: 'presence',
  payload: PresenceEvent['payload'],
  ts?: string,
): void
function deliverActivity(
  socket: MockWebSocket,
  type: 'typing',
  payload: TypingEvent['payload'],
  ts?: string,
): void
function deliverActivity(
  socket: MockWebSocket,
  type: 'presence' | 'typing',
  payload: PresenceEvent['payload'] | TypingEvent['payload'],
  ts = new Date().toISOString(),
): void {
  socket.serverMessage(JSON.stringify({ type, payload, ts, id: crypto.randomUUID() }))
}

function errorEvent(
  payload: ErrorPayload,
  id = '10000000-0000-4000-8000-000000000099',
): ErrorEvent {
  return {
    type: 'error',
    id,
    ts: '2026-11-08T12:00:00Z',
    payload,
  }
}

function ackEvent(
  id: string,
  message: {
    chatId: string
    clientMsgId: string
    messageId: string
    seq: number
    createdAt: string
  },
): MessageAckEvent {
  return {
    type: 'message.ack',
    id,
    ts: '2026-11-08T12:00:00Z',
    payload: {
      chat_id: message.chatId,
      client_msg_id: message.clientMsgId,
      message_id: message.messageId,
      seq: message.seq,
      created_at: message.createdAt,
    },
  }
}

describe('MessengerWebSocketClient connection and events', () => {
  beforeEach(() => vi.useFakeTimers())
  afterEach(() => {
    vi.clearAllTimers()
    vi.useRealTimers()
  })

  it('orders presence within a socket and waits for a new snapshot after reconnect', async () => {
    const server = new MockWebSocketServer({ senderId: USER_ID })
    const client = new MessengerWebSocketClient({
      accessToken: 'access',
      currentUserId: USER_ID,
      webSocketFactory: server.webSocketFactory,
      random: () => 0,
    })
    client.start()
    await flushMicrotasks()
    const first = latestConnection(server)
    const online = { user_id: OTHER_USER_ID, status: 'online', last_seen_at: null } as const
    const offline = { ...online, status: 'offline' } as const

    deliverActivity(first, 'presence', online, '2026-11-08T12:00:00.000000002Z')
    deliverActivity(first, 'presence', offline, '2026-11-08T12:00:00.000000001Z')
    expect(client.getSnapshot().presence).toEqual([online])

    const firstSocketListener = first.onmessage!
    server.disconnectAll()
    expect(client.getSnapshot().presence).toEqual([])
    await vi.advanceTimersByTimeAsync(2_000)
    firstSocketListener({
      data: JSON.stringify({
        type: 'presence',
        payload: online,
        ts: '2026-11-08T12:00:01Z',
        id: crypto.randomUUID(),
      }),
    })
    expect(client.getSnapshot().presence).toEqual([])
    deliverActivity(latestConnection(server), 'presence', offline, '2026-11-08T12:00:00Z')
    expect(client.getSnapshot().presence).toEqual([offline])
    client.stop()
    expect(client.getSnapshot().presence).toEqual([])
  })

  it('expires typing at the earlier of expires_at and five seconds after receipt', async () => {
    vi.setSystemTime(new Date('2026-11-08T12:00:00Z'))
    const server = new MockWebSocketServer({ senderId: USER_ID })
    const client = new MessengerWebSocketClient({
      accessToken: 'access',
      currentUserId: USER_ID,
      webSocketFactory: server.webSocketFactory,
    })
    client.start()
    await flushMicrotasks()
    const socket = latestConnection(server)
    const early = {
      chat_id: CHAT_ID,
      user_id: OTHER_USER_ID,
      is_typing: true,
      expires_at: '2026-11-08T12:00:01Z',
    }
    const capped = { ...early, chat_id: OTHER_CHAT_ID, expires_at: '2026-11-08T12:01:00Z' }
    const snapshots = vi.fn()
    client.subscribe(snapshots)
    deliverActivity(socket, 'typing', early)
    deliverActivity(socket, 'typing', capped)
    expect(snapshots.mock.lastCall?.[0].typing).toEqual([early, capped])

    await vi.advanceTimersByTimeAsync(999)
    expect(snapshots.mock.lastCall?.[0].typing).toHaveLength(2)
    await vi.advanceTimersByTimeAsync(1)
    expect(snapshots.mock.lastCall?.[0].typing).toEqual([capped])
    await vi.advanceTimersByTimeAsync(3_999)
    expect(snapshots.mock.lastCall?.[0].typing).toEqual([capped])
    await vi.advanceTimersByTimeAsync(1)
    expect(snapshots.mock.lastCall?.[0].typing).toEqual([])
    client.stop()
  })

  it('keeps the typing timestamp after false and expiry, and clears activity on disconnect', async () => {
    vi.setSystemTime(new Date('2026-11-08T12:00:00Z'))
    const server = new MockWebSocketServer({ senderId: USER_ID })
    const client = new MessengerWebSocketClient({
      accessToken: 'access',
      currentUserId: USER_ID,
      webSocketFactory: server.webSocketFactory,
    })
    client.start()
    await flushMicrotasks()
    const socket = latestConnection(server)
    const active = {
      chat_id: CHAT_ID,
      user_id: OTHER_USER_ID,
      is_typing: true,
      expires_at: '2026-11-08T12:00:01Z',
    }
    deliverActivity(socket, 'typing', active, '2026-11-08T12:00:00.2Z')
    deliverActivity(socket, 'typing', { ...active, is_typing: false }, '2026-11-08T12:00:00.1Z')
    expect(client.getSnapshot().typing).toEqual([active])
    deliverActivity(socket, 'typing', { ...active, is_typing: false }, '2026-11-08T12:00:00.3Z')
    deliverActivity(socket, 'typing', active, '2026-11-08T12:00:00.2Z')
    expect(client.getSnapshot().typing).toEqual([])
    deliverActivity(socket, 'typing', active, '2026-11-08T12:00:00.4Z')
    await vi.advanceTimersByTimeAsync(1_000)
    const laterDeadline = { ...active, expires_at: '2026-11-08T12:01:00Z' }
    deliverActivity(socket, 'typing', laterDeadline, '2026-11-08T12:00:00.35Z')
    expect(client.getSnapshot().typing).toEqual([])
    deliverActivity(socket, 'typing', active, '2026-11-08T12:00:01Z')
    expect(client.getSnapshot().typing).toEqual([])
    deliverActivity(socket, 'typing', laterDeadline, '2026-11-08T12:00:01.1Z')
    expect(client.getSnapshot().typing).toEqual([laterDeadline])
    server.disconnectAll()
    expect(client.getSnapshot().typing).toEqual([])
    client.stop()
  })

  it('throttles typing across chats, sends false on idle, and does not replay on reconnect', async () => {
    const server = new MockWebSocketServer({ senderId: USER_ID })
    const client = new MessengerWebSocketClient({
      accessToken: 'access',
      currentUserId: USER_ID,
      webSocketFactory: server.webSocketFactory,
      random: () => 0,
    })
    client.start()
    client.setTyping(CHAT_ID, true)
    await flushMicrotasks()
    expect(server.receivedTyping).toEqual([])
    const frames = () => server.receivedTyping.map(({ payload }) => payload)
    client.setTyping(CHAT_ID, true)
    await vi.advanceTimersByTimeAsync(1_000)
    client.setTyping(CHAT_ID, true)
    client.setTyping(CHAT_ID, false)
    client.setTyping(OTHER_CHAT_ID, true)
    expect(frames()).toEqual([
      { chat_id: CHAT_ID, is_typing: true },
      { chat_id: CHAT_ID, is_typing: false },
    ])
    await vi.advanceTimersByTimeAsync(1_000)
    client.setTyping(OTHER_CHAT_ID, true)
    await vi.advanceTimersByTimeAsync(2_999)
    expect(frames().at(-1)).toEqual({ chat_id: OTHER_CHAT_ID, is_typing: true })
    await vi.advanceTimersByTimeAsync(1)
    expect(frames().at(-1)).toEqual({ chat_id: OTHER_CHAT_ID, is_typing: false })
    client.setTyping(OTHER_CHAT_ID, true)
    server.disconnectAll()
    await vi.advanceTimersByTimeAsync(5_000)
    expect(frames()).toHaveLength(5)
    expect(client.getSnapshot().transport).toBe('connected')
    client.stop()
  })

  it('keeps receipt cursors monotonic across WS events and an older History snapshot', async () => {
    const server = new MockWebSocketServer({ senderId: USER_ID })
    const client = new MessengerWebSocketClient({
      accessToken: 'access',
      currentUserId: USER_ID,
      webSocketFactory: server.webSocketFactory,
    })
    client.start()
    await flushMicrotasks()
    const socket = latestConnection(server)
    const receipt = (type: 'message.delivered' | 'message.read', seq: number) =>
      socket.serverMessage(
        JSON.stringify({
          type,
          id: crypto.randomUUID(),
          ts: '2026-11-08T12:00:00Z',
          payload: { chat_id: CHAT_ID, user_id: OTHER_USER_ID, seq },
        }),
      )
    receipt('message.read', 5)
    receipt('message.delivered', 3)
    client.mergeReceiptSnapshot({
      chat_id: CHAT_ID,
      members: [{ user_id: OTHER_USER_ID, last_delivered_seq: 2, last_read_seq: 1 }],
    })
    expect(client.getReceipts(CHAT_ID, OTHER_USER_ID)).toMatchObject({
      deliveredSeq: 5,
      readSeq: 5,
    })
    client.stop()
  })

  it('retries a receipt with the same seq and a new envelope id after a retryable error', async () => {
    const server = new MockWebSocketServer({ senderId: USER_ID })
    const client = new MessengerWebSocketClient({
      accessToken: 'access',
      currentUserId: USER_ID,
      webSocketFactory: server.webSocketFactory,
      random: () => 0,
    })
    client.start()
    await flushMicrotasks()
    server.failNextCommand({
      code: 'temporarily_unavailable',
      message: 'retry',
      retryable: true,
      request_type: 'message.delivered',
      client_msg_id: null,
    })
    client.sendReceipt('message.delivered', CHAT_ID, 7)
    expect(server.receivedReceipts).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(2_000)
    expect(server.receivedReceipts).toHaveLength(2)
    expect(server.receivedReceipts.map((event) => event.payload.seq)).toEqual([7, 7])
    expect(server.receivedReceipts[0]?.id).not.toBe(server.receivedReceipts[1]?.id)
    expect(client.getReceipts(CHAT_ID, USER_ID)?.deliveredSeq).toBe(7)
    client.stop()
  })

  it('retries the original receipt after reconnect before sending a newer boundary', async () => {
    const server = new MockWebSocketServer({ senderId: USER_ID })
    const client = new MessengerWebSocketClient({
      accessToken: 'access',
      currentUserId: USER_ID,
      webSocketFactory: server.webSocketFactory,
      random: () => 0,
    })
    client.start()
    await flushMicrotasks()
    server.failNextCommand({
      code: 'temporarily_unavailable',
      message: 'retry',
      retryable: true,
      request_type: 'message.delivered',
      client_msg_id: null,
    })
    client.sendReceipt('message.delivered', CHAT_ID, 7)
    server.disconnectAll()
    client.sendReceipt('message.delivered', CHAT_ID, 8)
    await vi.advanceTimersByTimeAsync(3_000)
    expect(server.receivedReceipts.map((event) => event.payload.seq)).toEqual([7, 7, 8])
    expect(server.receivedReceipts[0]?.id).not.toBe(server.receivedReceipts[1]?.id)
    client.stop()
  })

  it('connects to /ws with messenger.v1 and access JWT', async () => {
    const server = new MockWebSocketServer({ senderId: USER_ID, expectedAccessToken: 'access' })
    const client = new MessengerWebSocketClient({
      wsOrigin: 'ws://localhost:8080/',
      accessToken: 'access',
      currentUserId: USER_ID,
      webSocketFactory: server.webSocketFactory,
    })
    client.start()
    await flushMicrotasks()

    const connection = latestConnection(server)
    expect(connection.url).toBe('ws://localhost:8080/ws')
    expect(connection.protocols).toEqual(['messenger.v1', 'bearer.access'])
    expect(connection.protocol).toBe('messenger.v1')
    expect(client.getSnapshot().transport).toBe('connected')
  })

  it('closes an unexpected subprotocol with a browser-allowed code without reconnecting', async () => {
    let readyState = 0
    const socket: WebSocketLike = {
      get readyState() {
        return readyState
      },
      protocol: 'unexpected.v1',
      onopen: null,
      onmessage: null,
      onerror: null,
      onclose: null,
      send: vi.fn(),
      close: vi.fn((code = 1000, reason = '') => {
        if (code !== 1000 && (code < 3000 || code > 4999)) {
          throw new DOMException('Invalid WebSocket close code', 'InvalidAccessError')
        }
        readyState = 2
        queueMicrotask(() => {
          readyState = 3
          socket.onclose?.({ code, reason, wasClean: true })
        })
      }),
    }
    const webSocketFactory: WebSocketFactory = vi.fn(() => socket)
    const client = new MessengerWebSocketClient({
      wsOrigin: 'ws://localhost',
      accessToken: 'access',
      currentUserId: USER_ID,
      webSocketFactory,
    })

    client.start()
    expect(client.getSnapshot().transport).toBe('connecting')
    readyState = 1

    expect(() => socket.onopen?.()).not.toThrow()
    await flushMicrotasks()

    expect(socket.close).toHaveBeenCalledWith(1000, 'unexpected subprotocol')
    expect(client.getSnapshot().transport).toBe('disconnected')
    expect(vi.getTimerCount()).toBe(0)

    await vi.advanceTimersByTimeAsync(60_000)
    expect(webSocketFactory).toHaveBeenCalledOnce()
  })

  it('handles a failed handshake using only browser-visible information', async () => {
    const server = new MockWebSocketServer({ senderId: USER_ID, expectedAccessToken: 'valid' })
    const client = new MessengerWebSocketClient({
      wsOrigin: 'ws://localhost',
      accessToken: 'invalid',
      currentUserId: USER_ID,
      webSocketFactory: server.webSocketFactory,
      random: () => 0.5,
    })
    client.start()
    await flushMicrotasks()
    expect(client.getSnapshot().transport).toBe('disconnected')
    expect(vi.getTimerCount()).toBe(1)
  })

  it('refreshes an expired JWT after a failed WebSocket handshake', async () => {
    const expiredToken = [
      'header',
      btoa(JSON.stringify({ exp: Math.floor(Date.now() / 1000) - 60 }))
        .replace(/\+/g, '-')
        .replace(/\//g, '_')
        .replace(/=+$/, ''),
      'signature',
    ].join('.')

    const refreshAccessToken = vi.fn().mockResolvedValue({
      kind: 'success',
      accessToken: 'new-access-token',
    })

    const server = new MockWebSocketServer({
      senderId: USER_ID,
      expectedAccessToken: 'new-access-token',
    })

    const client = new MessengerWebSocketClient({
      wsOrigin: 'ws://localhost',
      accessToken: expiredToken,
      currentUserId: USER_ID,
      webSocketFactory: server.webSocketFactory,
      auth: { refreshAccessToken },
      random: () => 0.5,
    })

    client.start()
    await flushMicrotasks()

    expect(refreshAccessToken).toHaveBeenCalledOnce()

    await vi.advanceTimersByTimeAsync(1_000)
    await flushMicrotasks()

    expect(latestConnection(server).protocols).toContain('bearer.new-access-token')
    expect(client.getSnapshot().transport).toBe('connected')

    client.stop()
  })

  it('keeps normal reconnect backoff for 1006 with an unexpired JWT', async () => {
    const accessToken = jwtWithPayload({ exp: Math.floor(Date.now() / 1000) + 60 })
    const refreshAccessToken = vi.fn()
    const server = new MockWebSocketServer({
      senderId: USER_ID,
      expectedAccessToken: 'different-token',
    })
    const client = new MessengerWebSocketClient({
      wsOrigin: 'ws://localhost',
      accessToken,
      currentUserId: USER_ID,
      webSocketFactory: server.webSocketFactory,
      auth: { refreshAccessToken },
      random: () => 0.5,
    })

    client.start()
    await flushMicrotasks()

    expect(refreshAccessToken).not.toHaveBeenCalled()
    expect(client.getSnapshot().transport).toBe('disconnected')
    expect(vi.getTimerCount()).toBe(1)

    client.stop()
  })

  it.each([
    ['not a JWT', 'invalid'],
    ['invalid base64url', 'header.%$.signature'],
    ['invalid JSON', 'header.bm90LWpzb24.signature'],
    ['missing exp', jwtWithPayload({ sub: USER_ID })],
    ['non-number exp', jwtWithPayload({ exp: '0' })],
    ['null exp', jwtWithPayload({ exp: null })],
    ['non-finite exp', jwtWithJsonPayload('{"exp":1e400}')],
  ])('does not infer expiry from 1006 for %s', async (_case, accessToken) => {
    const refreshAccessToken = vi.fn()
    const server = new MockWebSocketServer({
      senderId: USER_ID,
      expectedAccessToken: 'different-token',
    })
    const client = new MessengerWebSocketClient({
      wsOrigin: 'ws://localhost',
      accessToken,
      currentUserId: USER_ID,
      webSocketFactory: server.webSocketFactory,
      auth: { refreshAccessToken },
      random: () => 0.5,
    })

    expect(() => client.start()).not.toThrow()
    await flushMicrotasks()

    expect(refreshAccessToken).not.toHaveBeenCalled()
    expect(client.getSnapshot().transport).toBe('disconnected')
    expect(vi.getTimerCount()).toBe(1)

    client.stop()
  })

  it('keeps repeated start calls from bypassing refresh or its retry timer', async () => {
    let finishRefresh: ((result: { kind: 'temporary_failure' }) => void) | undefined
    const refreshAccessToken = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise<{ kind: 'temporary_failure' }>((resolve) => {
            finishRefresh = resolve
          }),
      )
      .mockResolvedValueOnce({ kind: 'success', accessToken: 'fresh-access' })
    const server = new MockWebSocketServer({ senderId: USER_ID })
    const factory = vi.fn(server.webSocketFactory)
    const client = new MessengerWebSocketClient({
      wsOrigin: 'ws://localhost',
      accessToken: 'old-access',
      currentUserId: USER_ID,
      webSocketFactory: factory,
      auth: { refreshAccessToken },
      random: () => 0.5,
    })

    client.start()
    await flushMicrotasks()
    const unsubscribe = client.subscribe(({ transport }) => {
      if (transport === 'disconnected') client.start()
    })
    server.disconnectAll(4401, 'JWT expired')
    await flushMicrotasks()
    expect(refreshAccessToken).toHaveBeenCalledOnce()
    client.start()
    expect(factory).toHaveBeenCalledOnce()
    if (!finishRefresh) throw new Error('Expected an in-flight refresh')
    finishRefresh({ kind: 'temporary_failure' })
    await flushMicrotasks()
    client.start()
    await vi.advanceTimersByTimeAsync(999)
    expect(refreshAccessToken).toHaveBeenCalledOnce()
    expect(factory).toHaveBeenCalledOnce()

    await vi.advanceTimersByTimeAsync(1)
    expect(refreshAccessToken).toHaveBeenCalledTimes(2)
    client.start()
    expect(factory).toHaveBeenCalledOnce()
    await vi.advanceTimersByTimeAsync(2_000)
    expect(factory).toHaveBeenCalledTimes(2)
    expect(factory.mock.calls[1]?.[1]).toEqual(['messenger.v1', 'bearer.fresh-access'])
    expect(client.getSnapshot().transport).toBe('connected')

    unsubscribe()
    client.stop()
  })

  it('does not reconnect after stop while an expired-token refresh is pending', async () => {
    const expiredToken = jwtWithPayload({ exp: Math.floor(Date.now() / 1000) - 60 })
    let resolveRefresh: ((result: { kind: 'success'; accessToken: string }) => void) | undefined
    const refreshAccessToken = vi.fn(
      () =>
        new Promise<{ kind: 'success'; accessToken: string }>((resolve) => {
          resolveRefresh = resolve
        }),
    )
    const server = new MockWebSocketServer({
      senderId: USER_ID,
      expectedAccessToken: 'new-access-token',
    })
    const client = new MessengerWebSocketClient({
      wsOrigin: 'ws://localhost',
      accessToken: expiredToken,
      currentUserId: USER_ID,
      webSocketFactory: server.webSocketFactory,
      auth: { refreshAccessToken },
    })

    client.start()
    await flushMicrotasks()

    expect(refreshAccessToken).toHaveBeenCalledOnce()

    client.stop()
    resolveRefresh?.({ kind: 'success', accessToken: 'new-access-token' })
    await flushMicrotasks()
    expect(server.connections.size).toBe(0)
  })

  it('does not create parallel sockets for repeated start calls', async () => {
    const server = new MockWebSocketServer({ senderId: USER_ID })
    const client = new MessengerWebSocketClient({
      wsOrigin: 'ws://localhost',
      accessToken: 'access',
      currentUserId: USER_ID,
      webSocketFactory: server.webSocketFactory,
    })
    client.start()
    client.start()
    await flushMicrotasks()
    client.start()
    expect(server.connections.size).toBe(1)
  })

  it('reports malformed JSON and payloads without closing the socket', async () => {
    const issues = vi.fn()
    const server = new MockWebSocketServer({ senderId: USER_ID })
    const client = new MessengerWebSocketClient({
      wsOrigin: 'ws://localhost',
      accessToken: 'access',
      currentUserId: USER_ID,
      webSocketFactory: server.webSocketFactory,
      onProtocolIssue: issues,
    })
    client.start()
    await flushMicrotasks()
    const connection = latestConnection(server)
    connection.serverMessage('{')
    connection.serverMessage(
      JSON.stringify({
        type: 'message.new',
        id: '10000000-0000-4000-8000-000000000001',
        ts: '2026-11-08T12:00:00Z',
        payload: {},
      }),
    )
    expect(issues).toHaveBeenCalledTimes(2)
    expect(client.getSnapshot().transport).toBe('connected')
  })

  it('passes unknown event types to the compatibility callback', async () => {
    const unknown = vi.fn()
    const server = new MockWebSocketServer({ senderId: USER_ID })
    const client = new MessengerWebSocketClient({
      wsOrigin: 'ws://localhost',
      accessToken: 'access',
      currentUserId: USER_ID,
      webSocketFactory: server.webSocketFactory,
      onUnknownEvent: unknown,
    })
    client.start()
    await flushMicrotasks()
    latestConnection(server).serverMessage(
      JSON.stringify({
        type: 'future.event',
        id: '10000000-0000-4000-8000-000000000001',
        ts: '2026-11-08T12:00:00Z',
        payload: { value: true },
      }),
    )
    expect(unknown).toHaveBeenCalledOnce()
    expect(client.getSnapshot().transport).toBe('connected')
  })

  it('supports ack before new without duplicate messages', async () => {
    const makeId = ids()
    const server = new MockWebSocketServer({
      senderId: USER_ID,
      createId: makeId,
      ackDelayMs: 0,
      newDelayMs: 10,
    })
    const client = new MessengerWebSocketClient({
      wsOrigin: 'ws://localhost',
      accessToken: 'access',
      currentUserId: USER_ID,
      webSocketFactory: server.webSocketFactory,
      createId: makeId,
    })
    client.start()
    await flushMicrotasks()
    client.sendMessage(CHAT_ID, 'hello', CLIENT_ID)
    await vi.advanceTimersByTimeAsync(1)
    expect(client.getSnapshot().pending[0]?.status).toBe('sent')
    expect(client.getSnapshot().messages).toHaveLength(0)
    await vi.advanceTimersByTimeAsync(10)
    expect(client.getSnapshot().messages).toHaveLength(1)
  })

  it('supports new before ack and keeps sent after the late ack', async () => {
    const makeId = ids()
    const server = new MockWebSocketServer({
      senderId: USER_ID,
      createId: makeId,
      ackDelayMs: 10,
      newDelayMs: 0,
    })
    const client = new MessengerWebSocketClient({
      wsOrigin: 'ws://localhost',
      accessToken: 'access',
      currentUserId: USER_ID,
      webSocketFactory: server.webSocketFactory,
      createId: makeId,
    })
    client.start()
    await flushMicrotasks()
    client.sendMessage(CHAT_ID, 'hello', CLIENT_ID)
    await vi.advanceTimersByTimeAsync(0)
    expect(client.getSnapshot().pending[0]?.status).toBe('sent')
    await vi.advanceTimersByTimeAsync(10)
    expect(client.getSnapshot().pending[0]?.status).toBe('sent')
    expect(client.getSnapshot().messages).toHaveLength(1)
  })

  it('accepts ack only from an envelope ID that was actually sent', async () => {
    const makeId = ids()
    const server = new MockWebSocketServer({
      senderId: OTHER_USER_ID,
      createId: makeId,
      dropAcks: 1,
    })
    const client = new MessengerWebSocketClient({
      wsOrigin: 'ws://localhost',
      accessToken: 'access',
      currentUserId: USER_ID,
      webSocketFactory: server.webSocketFactory,
      createId: makeId,
    })
    client.start()
    await flushMicrotasks()
    client.sendMessage(CHAT_ID, 'hello', CLIENT_ID)
    const attemptId = server.received[0]?.id
    const stored = server.storedMessages[0]
    if (!attemptId || !stored) throw new Error('Expected a sent attempt')

    const payload = {
      chatId: stored.chatId,
      clientMsgId: stored.clientMsgId,
      messageId: stored.messageId,
      seq: stored.seq,
      createdAt: stored.createdAt,
    }
    latestConnection(server).serverMessage(
      JSON.stringify(ackEvent('10000000-0000-4000-8000-000000000999', payload)),
    )
    expect(client.getSnapshot().pending[0]?.status).toBe('pending')

    latestConnection(server).serverMessage(JSON.stringify(ackEvent(attemptId, payload)))
    expect(client.getSnapshot().pending[0]?.status).toBe('sent')
  })

  it('drains twelve queued messages after reconnect and retries a lost acknowledgement without duplicates', async () => {
    const makeId = ids()
    const server = new MockWebSocketServer({
      senderId: USER_ID,
      createId: makeId,
      ackDelayMs: 50,
      newDelayMs: 50,
    })
    const client = new MessengerWebSocketClient({
      wsOrigin: 'ws://localhost',
      accessToken: 'access',
      currentUserId: USER_ID,
      webSocketFactory: server.webSocketFactory,
      createId: makeId,
      random: () => 0.5,
    })
    client.start()
    await flushMicrotasks()
    const queued = Array.from({ length: 12 }, (_, index) =>
      client.sendMessage(CHAT_ID, 'queued ' + index),
    )
    expect(server.received).toHaveLength(1)
    expect(server.storedMessages).toHaveLength(1)
    server.disconnectAll(1013)
    await vi.advanceTimersByTimeAsync(1_000)
    expect(server.received).toHaveLength(2)
    expect(server.received[1]?.payload).toEqual(server.received[0]?.payload)
    expect(server.received[1]?.id).not.toBe(server.received[0]?.id)

    for (let sent = 1; sent <= queued.length; sent++) {
      await vi.advanceTimersByTimeAsync(50)
      expect(
        client.getSnapshot().pending.filter((message) => message.status === 'sent'),
      ).toHaveLength(sent)
      expect(server.received).toHaveLength(Math.min(sent + 2, queued.length + 1))
    }
    expect(client.getSnapshot().transport).toBe('connected')
    expect(server.storedMessages.map((message) => message.clientMsgId)).toEqual(
      queued.map((message) => message.clientMsgId),
    )
    client.stop()
  })

  it('retires a socket at the ack deadline before advancing a twelve-message backlog', async () => {
    const makeId = ids()
    const server = new MockWebSocketServer({
      senderId: USER_ID,
      createId: makeId,
      ackDelayMs: 5_000,
      newDelayMs: 5_000,
    })
    const client = new MessengerWebSocketClient({
      wsOrigin: 'ws://localhost',
      accessToken: 'access',
      currentUserId: USER_ID,
      webSocketFactory: server.webSocketFactory,
      createId: makeId,
      random: () => 0.5,
      ackTimeoutMs: 100,
    })
    client.start()
    await flushMicrotasks()
    server.disconnectAll(1013)
    const queued = Array.from({ length: 12 }, (_, index) =>
      client.sendMessage(CHAT_ID, 'waiting ' + index),
    )
    await vi.advanceTimersByTimeAsync(1_000)
    const timedOutSocket = latestConnection(server)
    const close = vi.spyOn(timedOutSocket, 'close').mockImplementation(() => {
      // Delay the close handshake, leaving readyState open until recovery finishes.
    })
    expect(server.received).toHaveLength(1)

    await vi.advanceTimersByTimeAsync(100)
    expect(server.received).toHaveLength(1)
    expect(close).toHaveBeenCalledOnce()
    expect(close).toHaveBeenCalledWith(4000, 'message acknowledgement timed out')
    expect(client.getSnapshot().transport).toBe('disconnected')

    server.setAckDelay(20)
    server.setNewDelay(20)
    await vi.advanceTimersByTimeAsync(2_000)
    expect(latestConnection(server)).not.toBe(timedOutSocket)
    expect(server.received).toHaveLength(2)
    expect(server.received[1]?.payload).toEqual(server.received[0]?.payload)
    expect(server.received[1]?.id).not.toBe(server.received[0]?.id)
    timedOutSocket.serverClose(4000, 'late close')
    expect(client.getSnapshot().transport).toBe('connected')

    await vi.advanceTimersByTimeAsync(240)
    expect(
      client.getSnapshot().pending.filter((message) => message.status === 'sent'),
    ).toHaveLength(queued.length)
    expect(server.received).toHaveLength(queued.length + 1)
    expect(server.storedMessages.map((message) => message.clientMsgId)).toEqual(
      queued.map((message) => message.clientMsgId),
    )
    client.stop()
  })

  it('correlates canonical ack and retry errors with mixed-case chat and client UUIDs', async () => {
    const chatId = '20000000-0000-4000-8000-000000000abc'
    const clientMsgId = '30000000-0000-4000-8000-000000000abc'
    const makeId = ids()
    const server = new MockWebSocketServer({ senderId: USER_ID, createId: makeId })
    const client = new MessengerWebSocketClient({
      wsOrigin: 'ws://localhost',
      accessToken: 'access',
      currentUserId: USER_ID,
      webSocketFactory: server.webSocketFactory,
      createId: makeId,
    })
    client.start()
    await flushMicrotasks()
    const pending = client.sendMessage(chatId.toUpperCase(), 'hello', clientMsgId.toUpperCase())
    expect(pending.chatId).toBe(chatId)
    expect(pending.clientMsgId).toBe(clientMsgId)
    expect(server.received[0]?.payload).toEqual({
      chat_id: chatId,
      client_msg_id: clientMsgId,
      body: 'hello',
    })
    latestConnection(server).serverMessage(
      JSON.stringify(
        errorEvent(
          {
            code: 'forbidden',
            message: 'forbidden',
            retryable: false,
            request_type: 'message.send',
            client_msg_id: clientMsgId.toUpperCase(),
          },
          server.received[0]?.id,
        ),
      ),
    )
    expect(client.getSnapshot().pending[0]?.status).toBe('failed')
    client.retryMessage(clientMsgId.toUpperCase())
    expect(server.received).toHaveLength(2)
    await vi.advanceTimersByTimeAsync(1)
    expect(client.getSnapshot().pending).toMatchObject([{ status: 'sent', clientMsgId, chatId }])
    expect(server.storedMessages).toHaveLength(1)
    expect(client.getSnapshot().messages).toHaveLength(1)
    client.stop()
  })

  it('accepts a correlated ack for a manual retry on the replacement socket', async () => {
    const makeId = ids()
    const server = new MockWebSocketServer({
      senderId: OTHER_USER_ID,
      createId: makeId,
      dropAcks: 2,
    })
    const client = new MessengerWebSocketClient({
      wsOrigin: 'ws://localhost',
      accessToken: 'access',
      currentUserId: USER_ID,
      webSocketFactory: server.webSocketFactory,
      createId: makeId,
      random: () => 0.5,
      ackTimeoutMs: 100,
      maxAutomaticAttempts: 1,
    })
    client.start()
    await flushMicrotasks()
    client.sendMessage(CHAT_ID, 'hello', CLIENT_ID)
    const firstAttemptId = server.received[0]?.id
    const stored = server.storedMessages[0]
    if (!firstAttemptId || !stored) throw new Error('Expected a sent attempt')
    await vi.advanceTimersByTimeAsync(100)
    expect(client.getSnapshot().pending[0]?.status).toBe('failed')

    client.retryMessage(CLIENT_ID)
    expect(server.received).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(1_000)
    expect(server.received).toHaveLength(2)
    const retryAttemptId = server.received[1]?.id
    if (!retryAttemptId) throw new Error('Expected a retry attempt')
    expect(retryAttemptId).not.toBe(firstAttemptId)
    latestConnection(server).serverMessage(
      JSON.stringify(
        ackEvent(retryAttemptId, {
          chatId: stored.chatId,
          clientMsgId: stored.clientMsgId,
          messageId: stored.messageId,
          seq: stored.seq,
          createdAt: stored.createdAt,
        }),
      ),
    )
    expect(client.getSnapshot().pending[0]?.status).toBe('sent')
  })

  it('recovers a lost ack with the same client_msg_id and a new envelope id', async () => {
    const makeId = ids()
    const server = new MockWebSocketServer({
      senderId: OTHER_USER_ID,
      createId: makeId,
      dropAcks: 1,
    })
    const client = new MessengerWebSocketClient({
      wsOrigin: 'ws://localhost',
      accessToken: 'access',
      currentUserId: USER_ID,
      webSocketFactory: server.webSocketFactory,
      createId: makeId,
      random: () => 0.5,
      ackTimeoutMs: 1_000,
    })
    client.start()
    await flushMicrotasks()
    client.sendMessage(CHAT_ID, 'unchanged', CLIENT_ID)
    await vi.advanceTimersByTimeAsync(2_000)
    await vi.advanceTimersByTimeAsync(1)

    expect(server.received).toHaveLength(2)
    expect(server.received[0]?.payload).toEqual(server.received[1]?.payload)
    expect(server.received[0]?.id).not.toBe(server.received[1]?.id)
    expect(server.storedMessages).toHaveLength(1)
    expect(client.getSnapshot().pending[0]?.status).toBe('sent')
  })

  it('replays a file-only send with the same ordered IDs and never sends the attachment metadata', async () => {
    const makeId = ids()
    const files: MessageAttachment[] = [
      {
        id: '70000000-0000-4000-8000-000000000002',
        file_name: 'note.txt',
        media_type: 'text/plain',
        size_bytes: 42,
      },
      {
        id: '70000000-0000-4000-8000-000000000001',
        file_name: 'photo.png',
        media_type: 'image/png',
        size_bytes: 4096,
        has_thumbnail: true,
      },
    ]
    const selected = files.map((file) => ({ ...file }))
    const resolveAttachments = vi.fn((_chatId, _senderId, ids: readonly string[]) =>
      ids.map((id) => files.find((file) => file.id === id)!),
    )
    const server = new MockWebSocketServer({
      senderId: OTHER_USER_ID,
      createId: makeId,
      dropAcks: 1,
      resolveAttachments,
    })
    const client = new MessengerWebSocketClient({
      wsOrigin: 'ws://localhost',
      accessToken: 'access',
      currentUserId: USER_ID,
      webSocketFactory: server.webSocketFactory,
      createId: makeId,
      random: () => 0.5,
      ackTimeoutMs: 1_000,
    })
    client.start()
    await flushMicrotasks()
    expect(client.sendMessage(CHAT_ID, '', selected, CLIENT_ID).attachments).toEqual(files)
    expect(() => client.sendMessage(CHAT_ID, '', selected.reverse(), CLIENT_ID)).toThrow(
      'client_msg_id is already associated with another message',
    )
    await vi.advanceTimersByTimeAsync(2_001)
    const [first, retry] = server.received
    expect(server.received).toHaveLength(2)
    expect(first?.payload).toEqual({
      chat_id: CHAT_ID,
      body: '',
      client_msg_id: CLIENT_ID,
      attachment_ids: files.map((file) => file.id),
    })
    expect(retry?.payload).toEqual(first?.payload)
    expect(retry?.id).not.toEqual(first?.id)
    expect(resolveAttachments).toHaveBeenCalledOnce()
    expect(server.storedMessages).toHaveLength(1)
    expect(client.getSnapshot().pending[0]).toMatchObject({ status: 'sent', attachments: files })
    expect(client.getSnapshot().messages[0]).toMatchObject({ body: '', attachments: files })
    client.stop()
  })

  it('keeps the message failed when its timed-out socket receives a late ack', async () => {
    const makeId = ids()
    const server = new MockWebSocketServer({
      senderId: OTHER_USER_ID,
      createId: makeId,
      ackDelayMs: 5_000,
    })
    const client = new MessengerWebSocketClient({
      wsOrigin: 'ws://localhost',
      accessToken: 'access',
      currentUserId: USER_ID,
      webSocketFactory: server.webSocketFactory,
      createId: makeId,
      ackTimeoutMs: 100,
      maxAutomaticAttempts: 1,
    })
    client.start()
    await flushMicrotasks()
    client.sendMessage(CHAT_ID, 'hello', CLIENT_ID)
    await vi.advanceTimersByTimeAsync(100)
    expect(client.getSnapshot().pending[0]?.status).toBe('failed')
    await vi.advanceTimersByTimeAsync(4_900)
    expect(client.getSnapshot().pending[0]?.status).toBe('failed')
    expect(server.received).toHaveLength(1)
  })

  it('ignores a late correlated error after sent', async () => {
    const makeId = ids()
    const server = new MockWebSocketServer({ senderId: USER_ID, createId: makeId })
    const client = new MessengerWebSocketClient({
      wsOrigin: 'ws://localhost',
      accessToken: 'access',
      currentUserId: USER_ID,
      webSocketFactory: server.webSocketFactory,
      createId: makeId,
    })
    client.start()
    await flushMicrotasks()
    client.sendMessage(CHAT_ID, 'hello', CLIENT_ID)
    await vi.advanceTimersByTimeAsync(0)
    latestConnection(server).serverMessage(
      JSON.stringify(
        errorEvent({
          code: 'forbidden',
          message: 'late',
          retryable: false,
          request_type: 'message.send',
          client_msg_id: CLIENT_ID,
        }),
      ),
    )
    expect(client.getSnapshot().pending[0]?.status).toBe('sent')
  })

  it('does not fail pending messages for an uncorrelated error', async () => {
    const makeId = ids()
    const server = new MockWebSocketServer({
      senderId: OTHER_USER_ID,
      createId: makeId,
      ackDelayMs: 10_000,
    })
    const client = new MessengerWebSocketClient({
      wsOrigin: 'ws://localhost',
      accessToken: 'access',
      currentUserId: USER_ID,
      webSocketFactory: server.webSocketFactory,
      createId: makeId,
    })
    client.start()
    await flushMicrotasks()
    client.sendMessage(CHAT_ID, 'hello', CLIENT_ID)
    latestConnection(server).serverMessage(
      JSON.stringify(
        errorEvent({
          code: 'forbidden',
          message: 'other command',
          retryable: false,
          request_type: 'message.send',
          client_msg_id: UNKNOWN_CLIENT_ID,
        }),
      ),
    )
    expect(client.getSnapshot().pending[0]?.status).toBe('pending')
  })

  it('ignores an error from an older attempt and requires message.send request_type', async () => {
    const makeId = ids()
    const server = new MockWebSocketServer({
      senderId: OTHER_USER_ID,
      createId: makeId,
      dropAcks: 2,
    })
    const client = new MessengerWebSocketClient({
      wsOrigin: 'ws://localhost',
      accessToken: 'access',
      currentUserId: USER_ID,
      webSocketFactory: server.webSocketFactory,
      createId: makeId,
      random: () => 0.5,
      ackTimeoutMs: 100,
    })
    client.start()
    await flushMicrotasks()
    client.sendMessage(CHAT_ID, 'hello', CLIENT_ID)
    const firstAttemptId = server.received[0]?.id
    await vi.advanceTimersByTimeAsync(1_100)
    const secondAttemptId = server.received[1]?.id
    expect(firstAttemptId).toBeDefined()
    expect(secondAttemptId).toBeDefined()

    const permanentError: ErrorPayload = {
      code: 'forbidden',
      message: 'denied',
      retryable: false,
      request_type: 'message.send',
      client_msg_id: CLIENT_ID,
    }
    latestConnection(server).serverMessage(
      JSON.stringify(errorEvent(permanentError, firstAttemptId)),
    )
    expect(client.getSnapshot().pending[0]?.status).toBe('pending')

    latestConnection(server).serverMessage(
      JSON.stringify(errorEvent({ ...permanentError, request_type: 'typing' }, secondAttemptId)),
    )
    expect(client.getSnapshot().pending[0]?.status).toBe('pending')

    latestConnection(server).serverMessage(
      JSON.stringify(errorEvent(permanentError, secondAttemptId)),
    )
    expect(client.getSnapshot().pending[0]).toMatchObject({
      status: 'failed',
      errorCode: 'forbidden',
    })
  })

  it('marks a correlated permanent error failed and stops automatic retry', async () => {
    const server = new MockWebSocketServer({ senderId: USER_ID })
    server.failNextCommand({
      code: 'forbidden',
      message: 'denied',
      retryable: false,
      request_type: 'message.send',
      client_msg_id: null,
    })
    const client = new MessengerWebSocketClient({
      wsOrigin: 'ws://localhost',
      accessToken: 'access',
      currentUserId: USER_ID,
      webSocketFactory: server.webSocketFactory,
    })
    client.start()
    await flushMicrotasks()
    client.sendMessage(CHAT_ID, 'hello', CLIENT_ID)
    expect(client.getSnapshot().pending[0]).toMatchObject({
      status: 'failed',
      errorCode: 'forbidden',
    })
    await vi.advanceTimersByTimeAsync(30_000)
    expect(server.received).toHaveLength(1)
  })

  it('allows an explicit retry with the same logical message after the automatic limit', async () => {
    const server = new MockWebSocketServer({ senderId: OTHER_USER_ID, dropAcks: 1 })
    const client = new MessengerWebSocketClient({
      wsOrigin: 'ws://localhost',
      accessToken: 'access',
      currentUserId: USER_ID,
      webSocketFactory: server.webSocketFactory,
      random: () => 0.5,
      ackTimeoutMs: 100,
      maxAutomaticAttempts: 1,
    })
    client.start()
    await flushMicrotasks()
    client.sendMessage(CHAT_ID, 'same body', CLIENT_ID)
    await vi.advanceTimersByTimeAsync(100)
    expect(client.getSnapshot().pending[0]?.status).toBe('failed')

    client.retryMessage(CLIENT_ID)
    await vi.advanceTimersByTimeAsync(1_001)
    expect(server.received).toHaveLength(2)
    expect(server.received[0]?.payload).toEqual(server.received[1]?.payload)
    expect(client.getSnapshot().pending[0]?.status).toBe('sent')
  })

  it('does not send a parallel attempt for repeated manual or logical retries', async () => {
    const server = new MockWebSocketServer({
      senderId: OTHER_USER_ID,
      dropAcks: 1,
      ackDelayMs: 10_000,
    })
    const client = new MessengerWebSocketClient({
      wsOrigin: 'ws://localhost',
      accessToken: 'access',
      currentUserId: USER_ID,
      webSocketFactory: server.webSocketFactory,
    })
    client.start()
    await flushMicrotasks()
    client.sendMessage(CHAT_ID, 'same body', CLIENT_ID)

    client.retryMessage(CLIENT_ID)
    client.retryMessage(CLIENT_ID)
    client.sendMessage(CHAT_ID, 'same body', CLIENT_ID)
    expect(server.received).toHaveLength(1)
    expect(client.getSnapshot().pending[0]).toMatchObject({ status: 'pending', attempts: 1 })
  })

  it('preserves pending state and retries when socket.send throws synchronously', async () => {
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
    const connection = latestConnection(server)
    const send = connection.send.bind(connection)
    let throws = true
    connection.send = (data) => {
      if (throws) {
        throws = false
        throw new Error('send failed')
      }
      send(data)
    }

    expect(() => client.sendMessage(CHAT_ID, 'safe retry', CLIENT_ID)).not.toThrow()
    expect(client.getSnapshot().pending[0]).toMatchObject({
      status: 'pending',
      attempts: 1,
      errorCode: 'send_failed',
    })
    expect(server.received).toHaveLength(0)

    await vi.advanceTimersByTimeAsync(1_001)
    expect(server.received).toHaveLength(1)
    expect(client.getSnapshot().pending[0]?.status).toBe('sent')
  })

  it('does not create pending messages after stop', () => {
    const client = new MessengerWebSocketClient({
      wsOrigin: 'ws://localhost',
      accessToken: 'access',
      currentUserId: USER_ID,
    })
    client.stop()

    expect(() => client.sendMessage(CHAT_ID, 'blocked', CLIENT_ID)).toThrow(
      'WebSocket client is stopped',
    )
    expect(client.getSnapshot().pending).toHaveLength(0)
  })

  it('does not mutate a failed pending message when retrying after stop', async () => {
    const server = new MockWebSocketServer({ senderId: USER_ID })
    server.failNextCommand({
      code: 'forbidden',
      message: 'denied',
      retryable: false,
      request_type: 'message.send',
      client_msg_id: null,
    })
    const client = new MessengerWebSocketClient({
      wsOrigin: 'ws://localhost',
      accessToken: 'access',
      currentUserId: USER_ID,
      webSocketFactory: server.webSocketFactory,
    })
    client.start()
    await flushMicrotasks()
    client.sendMessage(CHAT_ID, 'failed', CLIENT_ID)
    expect(client.getSnapshot().pending[0]?.status).toBe('failed')
    client.stop()
    const beforeRetry = client.getSnapshot().pending[0]

    client.retryMessage(CLIENT_ID)
    expect(client.getSnapshot().pending[0]).toEqual(beforeRetry)
    expect(server.received).toHaveLength(1)
  })
})

describe('MessengerWebSocketClient reconnect and authorization', () => {
  beforeEach(() => vi.useFakeTimers())
  afterEach(() => {
    vi.clearAllTimers()
    vi.useRealTimers()
  })

  it('reconnects once for duplicate disconnect notifications', async () => {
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
    const connection = latestConnection(server)
    connection.serverClose(1013, 'retry later')
    connection.serverClose(1013, 'duplicate')
    expect(vi.getTimerCount()).toBe(1)
    await vi.advanceTimersByTimeAsync(1_000)
    await flushMicrotasks()
    expect(server.connections.size).toBe(1)
    expect(client.getSnapshot().transport).toBe('connected')
  })

  it('cancels reconnect and pending timers on logout/stop', async () => {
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
    latestConnection(server).serverClose(1001, 'away')
    client.stop()
    expect(client.getSnapshot().transport).toBe('stopped')
    expect(vi.getTimerCount()).toBe(0)
    await vi.advanceTimersByTimeAsync(60_000)
    expect(server.connections.size).toBe(0)
  })

  it.each([1002, 1003, 1007, 1009])(
    'does not reconnect after non-retryable protocol close %s',
    async (code) => {
      const server = new MockWebSocketServer({ senderId: USER_ID })
      const client = new MessengerWebSocketClient({
        wsOrigin: 'ws://localhost',
        accessToken: 'access',
        currentUserId: USER_ID,
        webSocketFactory: server.webSocketFactory,
      })
      client.start()
      await flushMicrotasks()
      latestConnection(server).serverClose(code, 'protocol failure')
      expect(client.getSnapshot().transport).toBe('disconnected')
      expect(vi.getTimerCount()).toBe(0)
    },
  )

  it('resets reconnect backoff after thirty seconds of stable connection', async () => {
    const server = new MockWebSocketServer({ senderId: USER_ID })
    const factory = vi.fn(server.webSocketFactory)
    const client = new MessengerWebSocketClient({
      wsOrigin: 'ws://localhost',
      accessToken: 'access',
      currentUserId: USER_ID,
      webSocketFactory: factory,
      random: () => 0.5,
    })
    client.start()
    await flushMicrotasks()
    latestConnection(server).serverClose(1013, 'first')
    await vi.advanceTimersByTimeAsync(1_000)
    await flushMicrotasks()
    expect(factory).toHaveBeenCalledTimes(2)

    await vi.advanceTimersByTimeAsync(30_000)
    latestConnection(server).serverClose(1013, 'after stable period')
    await vi.advanceTimersByTimeAsync(999)
    expect(factory).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(1)
    expect(factory).toHaveBeenCalledTimes(3)
  })

  it('refreshes once on 4401 and reconnects with the new access token', async () => {
    const refreshedToken = jwtWithPayload({ exp: Math.floor(Date.now() / 1000) + 60 })
    const server = new MockWebSocketServer({ senderId: USER_ID })
    const refreshAccessToken = vi
      .fn()
      .mockResolvedValue({ kind: 'success', accessToken: refreshedToken })
    const client = new MessengerWebSocketClient({
      wsOrigin: 'ws://localhost',
      accessToken: 'old',
      currentUserId: USER_ID,
      webSocketFactory: server.webSocketFactory,
      auth: { refreshAccessToken },
      random: () => 0.5,
    })
    client.start()
    await flushMicrotasks()
    latestConnection(server).serverClose(4401, 'expired')
    await flushMicrotasks()
    await vi.advanceTimersByTimeAsync(1_000)
    await flushMicrotasks()
    expect(refreshAccessToken).toHaveBeenCalledOnce()
    expect(latestConnection(server).protocols).toContain(`bearer.${refreshedToken}`)

    latestConnection(server).serverClose(4401, 'still rejected')
    await flushMicrotasks()
    expect(refreshAccessToken).toHaveBeenCalledOnce()
    expect(client.getSnapshot()).toMatchObject({
      transport: 'auth_failed',
      authFailure: 'refreshed_token_rejected',
    })
    expect(vi.getTimerCount()).toBe(0)
    client.start()
    await flushMicrotasks()
    expect(server.connections.size).toBe(0)
  })

  it('refreshes again when a refreshed JWT expires during a prolonged outage', async () => {
    vi.setSystemTime(new Date('2026-11-17T12:00:00Z'))
    const initialExpiredToken = jwtWithPayload({ exp: Math.floor(Date.now() / 1000) - 60 })
    const firstRefreshedToken = jwtWithPayload({ exp: Math.floor(Date.now() / 1000) + 5 })
    const latestRefreshedToken = jwtWithPayload({ exp: Math.floor(Date.now() / 1000) + 120 })
    const refreshAccessToken = vi
      .fn()
      .mockResolvedValueOnce({ kind: 'success', accessToken: firstRefreshedToken })
      .mockResolvedValueOnce({ kind: 'success', accessToken: latestRefreshedToken })
    const unavailableServer = new MockWebSocketServer({
      senderId: USER_ID,
      expectedAccessToken: 'chat-unavailable',
    })
    const recoveredServer = new MockWebSocketServer({
      senderId: USER_ID,
      expectedAccessToken: latestRefreshedToken,
    })
    let chatAvailable = false
    const webSocketFactory = vi.fn<WebSocketFactory>((url, protocols) =>
      (chatAvailable ? recoveredServer : unavailableServer).webSocketFactory(url, protocols),
    )
    const client = new MessengerWebSocketClient({
      wsOrigin: 'ws://localhost',
      accessToken: initialExpiredToken,
      currentUserId: USER_ID,
      webSocketFactory,
      auth: { refreshAccessToken },
      random: () => 0.5,
    })

    client.start()
    await flushMicrotasks()

    expect(refreshAccessToken).toHaveBeenCalledOnce()
    expect(client.getSnapshot().transport).toBe('disconnected')

    await vi.advanceTimersByTimeAsync(1_000)
    await flushMicrotasks()
    await vi.advanceTimersByTimeAsync(2_000)
    await flushMicrotasks()

    expect(refreshAccessToken).toHaveBeenCalledOnce()
    expect(webSocketFactory).toHaveBeenCalledTimes(3)
    expect(webSocketFactory.mock.calls[1]?.[1]).toContain(`bearer.${firstRefreshedToken}`)
    expect(webSocketFactory.mock.calls[2]?.[1]).toContain(`bearer.${firstRefreshedToken}`)
    expect(client.getSnapshot().transport).toBe('disconnected')

    await vi.advanceTimersByTimeAsync(4_000)
    await flushMicrotasks()

    expect(refreshAccessToken).toHaveBeenCalledTimes(2)
    expect(webSocketFactory).toHaveBeenCalledTimes(4)
    expect(webSocketFactory.mock.calls[3]?.[1]).toContain(`bearer.${firstRefreshedToken}`)
    expect(client.getSnapshot().transport).toBe('disconnected')

    chatAvailable = true
    await vi.advanceTimersByTimeAsync(8_000)
    await flushMicrotasks()

    expect(webSocketFactory).toHaveBeenCalledTimes(5)
    expect(webSocketFactory.mock.calls[4]?.[1]).toContain(`bearer.${latestRefreshedToken}`)
    expect(refreshAccessToken).toHaveBeenCalledTimes(2)
    expect(client.getSnapshot()).toMatchObject({
      transport: 'connected',
      authFailure: undefined,
    })

    client.stop()
    expect(vi.getTimerCount()).toBe(0)
    await vi.advanceTimersByTimeAsync(60_000)
    expect(webSocketFactory).toHaveBeenCalledTimes(5)
    expect(refreshAccessToken).toHaveBeenCalledTimes(2)
  })

  it('does not refresh again after an immediate 1006 with a still-valid refreshed JWT', async () => {
    vi.setSystemTime(new Date('2026-11-17T12:00:00Z'))
    const initialExpiredToken = jwtWithPayload({ exp: Math.floor(Date.now() / 1000) - 60 })
    const refreshedToken = jwtWithPayload({ exp: Math.floor(Date.now() / 1000) + 60 })
    const refreshAccessToken = vi.fn().mockResolvedValue({
      kind: 'success',
      accessToken: refreshedToken,
    })
    const server = new MockWebSocketServer({
      senderId: USER_ID,
      expectedAccessToken: 'chat-unavailable',
    })
    const webSocketFactory = vi.fn(server.webSocketFactory)
    const client = new MessengerWebSocketClient({
      wsOrigin: 'ws://localhost',
      accessToken: initialExpiredToken,
      currentUserId: USER_ID,
      webSocketFactory,
      auth: { refreshAccessToken },
      random: () => 0.5,
    })

    client.start()
    await flushMicrotasks()
    await vi.advanceTimersByTimeAsync(1_000)
    await flushMicrotasks()

    expect(refreshAccessToken).toHaveBeenCalledOnce()
    expect(webSocketFactory).toHaveBeenCalledTimes(2)
    expect(webSocketFactory.mock.calls[1]?.[1]).toContain(`bearer.${refreshedToken}`)
    expect(client.getSnapshot()).toMatchObject({ transport: 'disconnected' })
    expect(client.getSnapshot().authFailure).toBeUndefined()
    expect(vi.getTimerCount()).toBe(1)

    await vi.advanceTimersByTimeAsync(2_000)
    await flushMicrotasks()

    expect(refreshAccessToken).toHaveBeenCalledOnce()
    expect(webSocketFactory).toHaveBeenCalledTimes(3)
    expect(webSocketFactory.mock.calls[2]?.[1]).toContain(`bearer.${refreshedToken}`)
    expect(client.getSnapshot()).toMatchObject({ transport: 'disconnected' })
    expect(client.getSnapshot().authFailure).toBeUndefined()
    expect(vi.getTimerCount()).toBe(1)

    client.stop()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('stops when AuthAdapter returns an already expired JWT rejected with 1006', async () => {
    const initialExpiredToken = jwtWithPayload({ exp: Math.floor(Date.now() / 1000) - 60 })
    const refreshedExpiredToken = jwtWithPayload({ exp: Math.floor(Date.now() / 1000) - 30 })
    const refreshAccessToken = vi.fn().mockResolvedValue({
      kind: 'success',
      accessToken: refreshedExpiredToken,
    })
    const server = new MockWebSocketServer({
      senderId: USER_ID,
      expectedAccessToken: 'accepted-token',
    })
    const webSocketFactory = vi.fn(server.webSocketFactory)
    const client = new MessengerWebSocketClient({
      wsOrigin: 'ws://localhost',
      accessToken: initialExpiredToken,
      currentUserId: USER_ID,
      webSocketFactory,
      auth: { refreshAccessToken },
      random: () => 0.5,
    })

    client.start()
    await flushMicrotasks()
    await flushMicrotasks()

    expect(refreshAccessToken).toHaveBeenCalledOnce()
    expect(vi.getTimerCount()).toBe(1)

    await vi.advanceTimersByTimeAsync(1_000)
    await flushMicrotasks()

    expect(webSocketFactory).toHaveBeenCalledTimes(2)
    expect(webSocketFactory.mock.calls[1]?.[1]).toContain(`bearer.${refreshedExpiredToken}`)
    expect(refreshAccessToken).toHaveBeenCalledOnce()
    expect(client.getSnapshot()).toMatchObject({
      transport: 'auth_failed',
      authFailure: 'refreshed_token_rejected',
    })
    expect(vi.getTimerCount()).toBe(0)

    await vi.advanceTimersByTimeAsync(60_000)
    expect(webSocketFactory).toHaveBeenCalledTimes(2)
    expect(refreshAccessToken).toHaveBeenCalledOnce()
  })

  it('retries a temporary refresh failure with backoff', async () => {
    const server = new MockWebSocketServer({ senderId: USER_ID })
    const refreshAccessToken = vi
      .fn()
      .mockResolvedValueOnce({ kind: 'temporary_failure' })
      .mockResolvedValueOnce({ kind: 'success', accessToken: 'new' })
    const client = new MessengerWebSocketClient({
      wsOrigin: 'ws://localhost',
      accessToken: 'old',
      currentUserId: USER_ID,
      webSocketFactory: server.webSocketFactory,
      auth: { refreshAccessToken },
      random: () => 0.5,
    })
    client.start()
    await flushMicrotasks()
    latestConnection(server).serverClose(4401, 'expired')
    await flushMicrotasks()
    expect(refreshAccessToken).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1_000)
    await flushMicrotasks()
    expect(refreshAccessToken).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(2_000)
    await flushMicrotasks()
    expect(latestConnection(server).protocols).toContain('bearer.new')
  })

  it('retries a synchronous refresh exception and reconnects after recovery', async () => {
    const server = new MockWebSocketServer({ senderId: USER_ID })
    const refreshAccessToken = vi
      .fn(() => Promise.resolve({ kind: 'success' as const, accessToken: 'new' }))
      .mockImplementationOnce(() => {
        throw new Error('network unavailable')
      })
    const client = new MessengerWebSocketClient({
      wsOrigin: 'ws://localhost',
      accessToken: 'old',
      currentUserId: USER_ID,
      webSocketFactory: server.webSocketFactory,
      auth: { refreshAccessToken },
      random: () => 0.5,
    })
    client.start()
    await flushMicrotasks()
    latestConnection(server).serverClose(4401, 'expired')
    await flushMicrotasks()

    expect(refreshAccessToken).toHaveBeenCalledOnce()
    expect(client.getSnapshot()).toMatchObject({ transport: 'disconnected' })
    expect(client.getSnapshot().authFailure).toBeUndefined()

    await vi.advanceTimersByTimeAsync(999)
    expect(refreshAccessToken).toHaveBeenCalledOnce()
    await vi.advanceTimersByTimeAsync(1)
    await flushMicrotasks()
    expect(refreshAccessToken).toHaveBeenCalledTimes(2)

    await vi.advanceTimersByTimeAsync(1_999)
    expect(client.getSnapshot().transport).toBe('disconnected')
    await vi.advanceTimersByTimeAsync(1)
    await flushMicrotasks()
    expect(latestConnection(server).protocols).toContain('bearer.new')
    expect(client.getSnapshot().transport).toBe('connected')

    client.stop()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('treats a rejected refresh Promise as temporary and reconnects after recovery', async () => {
    const server = new MockWebSocketServer({ senderId: USER_ID })
    const refreshAccessToken = vi
      .fn()
      .mockRejectedValueOnce(new Error('network unavailable'))
      .mockResolvedValueOnce({ kind: 'success', accessToken: 'new' })
    const client = new MessengerWebSocketClient({
      wsOrigin: 'ws://localhost',
      accessToken: 'old',
      currentUserId: USER_ID,
      webSocketFactory: server.webSocketFactory,
      auth: { refreshAccessToken },
      random: () => 0.5,
    })

    client.start()
    await flushMicrotasks()
    latestConnection(server).serverClose(4401, 'expired')
    await flushMicrotasks()

    expect(refreshAccessToken).toHaveBeenCalledOnce()
    expect(client.getSnapshot()).toMatchObject({ transport: 'disconnected' })
    expect(client.getSnapshot().authFailure).toBeUndefined()

    await vi.advanceTimersByTimeAsync(1_000)
    await flushMicrotasks()
    expect(refreshAccessToken).toHaveBeenCalledTimes(2)

    await vi.advanceTimersByTimeAsync(2_000)
    await flushMicrotasks()
    expect(latestConnection(server).protocols).toContain('bearer.new')
    expect(client.getSnapshot().transport).toBe('connected')

    client.stop()
  })

  it('recovers after two consecutive synchronous refresh exceptions', async () => {
    const server = new MockWebSocketServer({ senderId: USER_ID })
    const refreshAccessToken = vi
      .fn(() => Promise.resolve({ kind: 'success' as const, accessToken: 'new' }))
      .mockImplementationOnce(() => {
        throw new Error('first network failure')
      })
      .mockImplementationOnce(() => {
        throw new Error('second network failure')
      })
    const client = new MessengerWebSocketClient({
      wsOrigin: 'ws://localhost',
      accessToken: 'old',
      currentUserId: USER_ID,
      webSocketFactory: server.webSocketFactory,
      auth: { refreshAccessToken },
      random: () => 0.5,
    })

    client.start()
    await flushMicrotasks()
    latestConnection(server).serverClose(4401, 'expired')
    await flushMicrotasks()

    expect(refreshAccessToken).toHaveBeenCalledOnce()
    expect(client.getSnapshot()).toMatchObject({ transport: 'disconnected' })
    expect(client.getSnapshot().authFailure).toBeUndefined()

    await vi.advanceTimersByTimeAsync(1_000)
    await flushMicrotasks()
    expect(refreshAccessToken).toHaveBeenCalledTimes(2)

    await vi.advanceTimersByTimeAsync(2_000)
    await flushMicrotasks()
    expect(refreshAccessToken).toHaveBeenCalledTimes(3)

    await vi.advanceTimersByTimeAsync(4_000)
    await flushMicrotasks()
    expect(latestConnection(server).protocols).toContain('bearer.new')
    expect(client.getSnapshot().transport).toBe('connected')

    client.stop()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('ignores a stale expired-token 1006 notification while refreshing after 4401', async () => {
    const expiredToken = jwtWithPayload({ exp: Math.floor(Date.now() / 1000) - 60 })
    let resolveRefresh!: (result: { kind: 'success'; accessToken: string }) => void
    const refreshAccessToken = vi.fn(
      () =>
        new Promise<{ kind: 'success'; accessToken: string }>((resolve) => {
          resolveRefresh = resolve
        }),
    )
    const server = new MockWebSocketServer({ senderId: USER_ID })
    const client = new MessengerWebSocketClient({
      wsOrigin: 'ws://localhost',
      accessToken: expiredToken,
      currentUserId: USER_ID,
      webSocketFactory: server.webSocketFactory,
      auth: { refreshAccessToken },
      random: () => 0.5,
    })
    client.start()
    await flushMicrotasks()
    const connection = latestConnection(server)
    const onClose = connection.onclose
    expect(onClose).not.toBeNull()
    connection.serverClose(4401, 'expired')
    await flushMicrotasks()

    client.start()
    onClose?.({ code: 1006, reason: 'handshake rejected', wasClean: false })
    await flushMicrotasks()

    expect(server.connections.size).toBe(0)
    expect(refreshAccessToken).toHaveBeenCalledOnce()

    resolveRefresh({ kind: 'success', accessToken: 'new' })
    await flushMicrotasks()
    expect(vi.getTimerCount()).toBe(1)

    await vi.advanceTimersByTimeAsync(1_000)
    await flushMicrotasks()
    expect(refreshAccessToken).toHaveBeenCalledOnce()
    expect(latestConnection(server).protocols).toContain('bearer.new')
    expect(client.getSnapshot().transport).toBe('connected')
  })

  it('does not reconnect after a final refresh rejection', async () => {
    const server = new MockWebSocketServer({ senderId: USER_ID })
    const refreshAccessToken = vi.fn().mockResolvedValue({ kind: 'unauthorized' })
    const client = new MessengerWebSocketClient({
      wsOrigin: 'ws://localhost',
      accessToken: 'old',
      currentUserId: USER_ID,
      webSocketFactory: server.webSocketFactory,
      auth: { refreshAccessToken },
    })
    client.start()
    await flushMicrotasks()
    latestConnection(server).serverClose(4401, 'expired')
    await flushMicrotasks()
    expect(client.getSnapshot()).toMatchObject({
      transport: 'auth_failed',
      authFailure: 'refresh_rejected',
    })
    expect(refreshAccessToken).toHaveBeenCalledOnce()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('recovers after temporary refresh failures exceed the legacy attempt limit', async () => {
    const server = new MockWebSocketServer({ senderId: USER_ID })
    const refreshAccessToken = vi
      .fn()
      .mockResolvedValueOnce({ kind: 'temporary_failure' })
      .mockResolvedValueOnce({ kind: 'temporary_failure' })
      .mockResolvedValueOnce({ kind: 'temporary_failure' })
      .mockResolvedValueOnce({ kind: 'success', accessToken: 'new' })
    const client = new MessengerWebSocketClient({
      wsOrigin: 'ws://localhost',
      accessToken: 'old',
      currentUserId: USER_ID,
      webSocketFactory: server.webSocketFactory,
      auth: { refreshAccessToken },
      random: () => 0.5,
      maxRefreshAttempts: 2,
    })
    client.start()
    await flushMicrotasks()
    latestConnection(server).serverClose(4401, 'expired')
    await flushMicrotasks()
    await vi.advanceTimersByTimeAsync(1_000)
    await flushMicrotasks()
    await vi.advanceTimersByTimeAsync(2_000)
    await flushMicrotasks()
    await vi.advanceTimersByTimeAsync(4_000)
    await flushMicrotasks()

    expect(refreshAccessToken).toHaveBeenCalledTimes(4)
    expect(client.getSnapshot().transport).toBe('disconnected')

    await vi.advanceTimersByTimeAsync(8_000)
    await flushMicrotasks()

    expect(latestConnection(server).protocols).toContain('bearer.new')
    expect(client.getSnapshot().transport).toBe('connected')
  })

  it('caps the temporary refresh backoff base at thirty seconds and clears it on stop', async () => {
    const server = new MockWebSocketServer({ senderId: USER_ID })
    const refreshAccessToken = vi.fn().mockResolvedValue({ kind: 'temporary_failure' })
    const client = new MessengerWebSocketClient({
      wsOrigin: 'ws://localhost',
      accessToken: 'old',
      currentUserId: USER_ID,
      webSocketFactory: server.webSocketFactory,
      auth: { refreshAccessToken },
      random: () => 0.5,
    })
    client.start()
    await flushMicrotasks()
    latestConnection(server).serverClose(4401, 'expired')
    await flushMicrotasks()

    for (const delay of [1_000, 2_000, 4_000, 8_000, 16_000]) {
      await vi.advanceTimersByTimeAsync(delay)
      await flushMicrotasks()
    }

    expect(refreshAccessToken).toHaveBeenCalledTimes(6)
    expect(vi.getTimerCount()).toBe(1)

    await vi.advanceTimersByTimeAsync(29_999)
    expect(refreshAccessToken).toHaveBeenCalledTimes(6)
    await vi.advanceTimersByTimeAsync(1)
    await flushMicrotasks()
    expect(refreshAccessToken).toHaveBeenCalledTimes(7)
    expect(client.getSnapshot()).toMatchObject({ transport: 'disconnected' })
    expect(client.getSnapshot().authFailure).toBeUndefined()

    client.stop()
    expect(vi.getTimerCount()).toBe(0)
    await vi.advanceTimersByTimeAsync(60_000)
    expect(refreshAccessToken).toHaveBeenCalledTimes(7)
  })

  it('never sends reserved close code 1006', async () => {
    let socket: MockWebSocket | undefined
    const factory: WebSocketFactory = (url, protocols) => {
      const server = new MockWebSocketServer({ senderId: USER_ID })
      socket = server.webSocketFactory(url, protocols) as MockWebSocket
      return socket
    }
    const close = vi.spyOn(MockWebSocket.prototype, 'close')
    const client = new MessengerWebSocketClient({
      wsOrigin: 'ws://localhost',
      accessToken: 'access',
      currentUserId: USER_ID,
      webSocketFactory: factory,
    })
    client.start()
    await flushMicrotasks()
    client.stop()
    expect(socket).toBeDefined()
    expect(close).toHaveBeenCalledWith(1000, 'client stopped')
    expect(close).not.toHaveBeenCalledWith(1006, expect.anything())
    close.mockRestore()
  })
})
