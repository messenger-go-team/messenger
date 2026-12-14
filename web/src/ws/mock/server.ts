import type { MessageAttachment } from '@/api/attachments'
import { getMockAttachments, markMockAttachmentsSent } from '../../../mocks/data/attachments'
import { addMockHistoryMessage, historyLastSeq } from '../../../mocks/data/history'
import { isValidOutgoingMessage, isValidUuid } from '../protocol'
import {
  MESSENGER_PROTOCOL,
  type ErrorPayload,
  type MessageAckEvent,
  type MessageNewEvent,
  type MessageSendEvent,
  type ReceiptCommandEvent,
  type ReceiptEvent,
  type TypingCommand,
  type WebSocketCloseEventLike,
  type WebSocketFactory,
  type WebSocketLike,
  type WebSocketMessageEventLike,
} from '../types'

const CONNECTING = 0
const OPEN = 1
const CLOSING = 2
const CLOSED = 3

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

interface StoredMockMessage {
  chatId: string
  clientMsgId: string
  messageId: string
  senderId: string
  seq: number
  body: string
  attachments?: readonly MessageAttachment[]
  createdAt: string
}

export interface MockWebSocketServerOptions {
  senderId: string
  now?: () => Date
  createId?: () => string
  expectedAccessToken?: string
  ackDelayMs?: number
  newDelayMs?: number
  dropAcks?: number
  /** Override the upload lookup for transport-only fixtures. */
  resolveAttachments?: typeof getMockAttachments
}

export class MockWebSocketServer {
  readonly webSocketFactory: WebSocketFactory
  readonly connections = new Set<MockWebSocket>()
  readonly received: MessageSendEvent[] = []
  readonly receivedReceipts: ReceiptCommandEvent[] = []
  readonly receivedTyping: TypingCommand[] = []
  private readonly senderId: string
  private readonly now: () => Date
  private readonly createId: () => string
  private readonly expectedAccessToken?: string
  private readonly resolveAttachments: typeof getMockAttachments
  private readonly messages = new Map<string, StoredMockMessage>()
  private readonly nextSequence = new Map<string, number>()
  private readonly receipts = new Map<string, { delivered: number; read: number }>()
  private ackDelayMs: number
  private newDelayMs: number
  private dropAcks: number
  private queuedError: ErrorPayload | null = null

  constructor(options: MockWebSocketServerOptions) {
    this.senderId = options.senderId
    this.now = options.now ?? (() => new Date())
    this.createId = options.createId ?? crypto.randomUUID.bind(crypto)
    this.expectedAccessToken = options.expectedAccessToken
    this.resolveAttachments = options.resolveAttachments ?? getMockAttachments
    this.ackDelayMs = options.ackDelayMs ?? 0
    this.newDelayMs = options.newDelayMs ?? 0
    this.dropAcks = options.dropAcks ?? 0
    this.webSocketFactory = (url, protocols) => this.connect(url, protocols)
  }

  setAckDelay(delayMs: number): void {
    this.ackDelayMs = delayMs
  }

  setNewDelay(delayMs: number): void {
    this.newDelayMs = delayMs
  }

  dropNextAcks(count = 1): void {
    this.dropAcks += count
  }

  failNextCommand(payload: ErrorPayload): void {
    this.queuedError = payload
  }

  disconnectAll(code = 1013, reason = 'mock disconnect'): void {
    for (const connection of Array.from(this.connections)) connection.serverClose(code, reason)
  }

  get storedMessages(): readonly StoredMockMessage[] {
    return Array.from(this.messages.values())
  }

  /** Поднимает курсор seq, чтобы новые ack не пересекались с уже известной REST-историей. */
  ensureSequenceAtLeast(chatId: string, seq: number): void {
    const current = this.nextSequence.get(chatId) ?? 0
    if (seq > current) this.nextSequence.set(chatId, seq)
  }

  private connect(url: string, protocols: string[]): MockWebSocket {
    const socket = new MockWebSocket(this, url, protocols)
    this.connections.add(socket)
    queueMicrotask(() => {
      const bearer = protocols.filter((protocol) => protocol.startsWith('bearer.'))
      const tokenAccepted =
        this.expectedAccessToken === undefined || bearer[0] === `bearer.${this.expectedAccessToken}`
      if (
        protocols.filter((protocol) => protocol === MESSENGER_PROTOCOL).length !== 1 ||
        bearer.length !== 1 ||
        !tokenAccepted
      ) {
        socket.failHandshake()
        return
      }
      socket.serverOpen()
    })
    return socket
  }

  receive(socket: MockWebSocket, data: string): void {
    let event: unknown
    try {
      event = JSON.parse(data)
    } catch {
      event = undefined
    }
    if (!isObject(event)) {
      this.sendError(socket, this.createId(), {
        code: 'invalid_json',
        message: 'Invalid JSON',
        retryable: false,
        request_type: null,
        client_msg_id: null,
      })
      return
    }
    const requestType = typeof event.type === 'string' ? event.type : null
    const errorId =
      typeof event.id === 'string' && isValidUuid(event.id) ? event.id : this.createId()
    if (requestType === 'typing') {
      if (
        !isObject(event.payload) ||
        Object.keys(event.payload).sort().join(',') !== 'chat_id,is_typing' ||
        typeof event.payload.chat_id !== 'string' ||
        !isValidUuid(event.payload.chat_id) ||
        typeof event.payload.is_typing !== 'boolean'
      ) {
        this.sendError(socket, errorId, {
          code: 'invalid_payload',
          message: 'Invalid typing command',
          retryable: false,
          request_type: requestType,
          client_msg_id: null,
        })
        return
      }
      this.receivedTyping.push(event as unknown as TypingCommand)
      return
    }
    if (requestType === 'message.delivered' || requestType === 'message.read') {
      if (
        !isObject(event.payload) ||
        Object.keys(event.payload).sort().join(',') !== 'chat_id,seq' ||
        typeof event.payload.chat_id !== 'string' ||
        !isValidUuid(event.payload.chat_id) ||
        !Number.isSafeInteger(event.payload.seq) ||
        Number(event.payload.seq) < 0
      ) {
        this.sendError(socket, errorId, {
          code: 'invalid_payload',
          message: 'Invalid receipt',
          retryable: false,
          request_type: requestType,
          client_msg_id: null,
        })
        return
      }
      const command = event as unknown as ReceiptCommandEvent
      this.receivedReceipts.push(command)
      if (this.queuedError?.request_type === requestType) {
        const payload = this.queuedError
        this.queuedError = null
        this.sendError(socket, errorId, { ...payload, client_msg_id: null })
        return
      }
      const key = `${this.senderId}:${command.payload.chat_id}`
      const previous = this.receipts.get(key) ?? { delivered: 0, read: 0 }
      const read =
        requestType === 'message.read'
          ? Math.max(previous.read, command.payload.seq)
          : previous.read
      const delivered = Math.max(previous.delivered, command.payload.seq, read)
      this.receipts.set(key, { delivered, read })
      const broadcast = (type: ReceiptEvent['type'], seq: number) => {
        const receipt: ReceiptEvent = {
          type,
          id: this.createId(),
          ts: this.now().toISOString(),
          payload: { chat_id: command.payload.chat_id, user_id: this.senderId, seq },
        }
        setTimeout(() => {
          for (const connection of this.connections) {
            if (connection.readyState === OPEN) connection.serverMessage(JSON.stringify(receipt))
          }
        }, 0)
      }
      broadcast(requestType, requestType === 'message.read' ? read : delivered)
      if (requestType === 'message.read' && delivered > previous.delivered) {
        broadcast('message.delivered', delivered)
      }
      return
    }
    if (requestType !== null && requestType !== 'message.send') {
      this.sendError(socket, errorId, {
        code: 'unsupported_type',
        message: 'Unsupported command type',
        retryable: false,
        request_type: requestType,
        client_msg_id: null,
      })
      return
    }
    if (!this.isMessageSend(event)) {
      const payload = isObject(event.payload) ? event.payload : null
      const clientMsgId = payload?.client_msg_id
      this.sendError(socket, errorId, {
        code: 'invalid_payload',
        message: 'Invalid message.send',
        retryable: false,
        request_type: requestType,
        client_msg_id:
          requestType === 'message.send' &&
          typeof clientMsgId === 'string' &&
          isValidUuid(clientMsgId)
            ? clientMsgId
            : null,
      })
      return
    }
    this.received.push(event)
    if (this.queuedError?.request_type === requestType) {
      const payload = this.queuedError
      this.queuedError = null
      this.sendError(socket, event.id, {
        ...payload,
        client_msg_id: payload.client_msg_id ?? event.payload.client_msg_id,
      })
      return
    }

    const key = `${this.senderId}:${event.payload.chat_id}:${event.payload.client_msg_id}`
    const existing = this.messages.get(key)
    const body = event.payload.body ?? ''
    const ids = (event.payload.attachment_ids ?? []).map((id) => id.toLowerCase())
    if (
      existing &&
      (existing.body !== body ||
        (existing.attachments?.length ?? 0) !== ids.length ||
        ids.some((id, index) => id !== existing.attachments?.[index]?.id))
    ) {
      this.sendError(socket, event.id, {
        code: 'idempotency_conflict',
        message: 'client_msg_id is already associated with another body or attachment list',
        retryable: false,
        request_type: 'message.send',
        client_msg_id: event.payload.client_msg_id,
      })
      return
    }

    const attachments =
      existing?.attachments ??
      (ids.length > 0 ? this.resolveAttachments(event.payload.chat_id, this.senderId, ids) : [])
    if (!attachments) {
      this.sendError(socket, event.id, {
        code: 'attachment_unavailable',
        message: 'Attachment upload is unavailable',
        retryable: false,
        request_type: 'message.send',
        client_msg_id: event.payload.client_msg_id,
      })
      return
    }

    const stored = existing ?? this.storeMessage(event, body, attachments)
    if (!existing && ids.length > 0) markMockAttachmentsSent(ids)
    if (this.dropAcks > 0) this.dropAcks--
    else {
      const ack: MessageAckEvent = {
        type: 'message.ack',
        id: event.id,
        ts: this.now().toISOString(),
        payload: {
          chat_id: stored.chatId,
          client_msg_id: stored.clientMsgId,
          message_id: stored.messageId,
          seq: stored.seq,
          created_at: stored.createdAt,
        },
      }
      setTimeout(() => socket.serverMessage(JSON.stringify(ack)), this.ackDelayMs)
    }
    if (!existing) {
      const message: MessageNewEvent = {
        type: 'message.new',
        id: this.createId(),
        ts: this.now().toISOString(),
        payload: {
          chat_id: stored.chatId,
          client_msg_id: stored.clientMsgId,
          message_id: stored.messageId,
          sender_id: stored.senderId,
          seq: stored.seq,
          body: stored.body,
          created_at: stored.createdAt,
          ...(stored.attachments ? { attachments: stored.attachments } : {}),
        },
      }
      setTimeout(() => {
        for (const connection of this.connections) {
          if (connection.readyState === OPEN) connection.serverMessage(JSON.stringify(message))
        }
      }, this.newDelayMs)
    }
  }

  remove(socket: MockWebSocket): void {
    this.connections.delete(socket)
  }

  private storeMessage(
    event: MessageSendEvent,
    body: string,
    attachments: readonly MessageAttachment[],
  ): StoredMockMessage {
    const chatId = event.payload.chat_id
    const seq = Math.max(this.nextSequence.get(chatId) ?? 0, historyLastSeq(chatId)) + 1
    this.nextSequence.set(chatId, seq)
    const stored: StoredMockMessage = {
      chatId,
      clientMsgId: event.payload.client_msg_id,
      messageId: this.createId(),
      senderId: this.senderId,
      seq,
      body,
      ...(attachments.length ? { attachments } : {}),
      createdAt: this.now().toISOString(),
    }
    this.messages.set(`${this.senderId}:${chatId}:${stored.clientMsgId}`, stored)
    try {
      addMockHistoryMessage({
        id: stored.messageId,
        chat_id: stored.chatId,
        seq: stored.seq,
        sender_id: stored.senderId,
        body: stored.body,
        created_at: stored.createdAt,
        ...(stored.attachments ? { attachments: stored.attachments } : {}),
      })
    } catch {
      // WS-only fixtures may target a chat that is not in the History mock.
    }
    return stored
  }

  private sendError(socket: MockWebSocket, id: string, payload: ErrorPayload): void {
    socket.serverMessage(
      JSON.stringify({ type: 'error', id, ts: this.now().toISOString(), payload }),
    )
  }

  private isMessageSend(value: unknown): value is MessageSendEvent {
    if (!isObject(value)) return false
    const event = value
    const envelopeKeys = Object.keys(value).sort()
    return (
      JSON.stringify(envelopeKeys) === JSON.stringify(['id', 'payload', 'ts', 'type']) &&
      event.type === 'message.send' &&
      typeof event.id === 'string' &&
      isValidUuid(event.id) &&
      typeof event.ts === 'string' &&
      Number.isFinite(Date.parse(event.ts)) &&
      isValidOutgoingMessage(event.payload)
    )
  }
}

export class MockWebSocket implements WebSocketLike {
  readyState = CONNECTING
  protocol = ''
  onopen: (() => void) | null = null
  onmessage: ((event: WebSocketMessageEventLike) => void) | null = null
  onerror: (() => void) | null = null
  onclose: ((event: WebSocketCloseEventLike) => void) | null = null
  private readonly server: MockWebSocketServer
  readonly url: string
  readonly protocols: readonly string[]

  constructor(server: MockWebSocketServer, url: string, protocols: readonly string[]) {
    this.server = server
    this.url = url
    this.protocols = protocols
  }

  send(data: string): void {
    if (this.readyState !== OPEN) throw new Error('Mock WebSocket is not open')
    this.server.receive(this, data)
  }

  close(code = 1000, reason = ''): void {
    if (code === 1006) throw new Error('1006 is a reserved close code')
    if (this.readyState === CLOSED) return
    this.readyState = CLOSING
    queueMicrotask(() => this.finishClose(code, reason, true))
  }

  serverOpen(): void {
    if (this.readyState !== CONNECTING) return
    this.readyState = OPEN
    this.protocol = MESSENGER_PROTOCOL
    this.onopen?.()
  }

  serverMessage(data: string): void {
    if (this.readyState === OPEN) this.onmessage?.({ data })
  }

  serverClose(code: number, reason: string): void {
    if (this.readyState === CLOSED) return
    this.readyState = CLOSING
    this.finishClose(code, reason, code === 1000)
  }

  failHandshake(): void {
    if (this.readyState !== CONNECTING) return
    this.onerror?.()
    this.finishClose(1006, '', false)
  }

  private finishClose(code: number, reason: string, wasClean: boolean): void {
    this.readyState = CLOSED
    this.server.remove(this)
    this.onclose?.({ code, reason, wasClean })
  }
}
