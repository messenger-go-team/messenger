import type { MessageAttachment } from '@/api/attachments'
import {
  createReceiptCommand,
  createMessageSendEvent,
  createTypingCommand,
  isAttachmentMetadata,
  isValidOutgoingMessage,
  isValidUuid,
  parseServerMessage,
  serializeClientEvent,
} from './protocol'
import { ExponentialBackoff } from './reconnect'
import {
  MESSENGER_PROTOCOL,
  type AuthFailureReason,
  type AuthAdapter,
  type ErrorEvent,
  type HistoryAdapter,
  type HistoryMessage,
  type HistorySyncState,
  type KnownServerEvent,
  type MessageAckEvent,
  type MessageNewEvent,
  type MessageSendPayload,
  type PendingMessage,
  type PresenceEvent,
  type PresencePayload,
  type ProtocolIssue,
  type PublicReceipts,
  type ReceiptEvent,
  type ReceiptType,
  type StoredMessage,
  type TransportState,
  type TypingEvent,
  type TypingPayload,
  type UnknownServerEvent,
  type WebSocketClientSnapshot,
  type WebSocketFactory,
  type WebSocketLike,
} from './types'

const OPEN = 1
const ACK_TIMEOUT_CLOSE_CODE = 4000
const HISTORY_SYNC_INTERVAL_MS = 30_000
// History can see a commit before Chat fans it out via live Pub/Sub. Retain
// only a short, bounded window of unseen WS candidates for this signed-in client.
const HISTORY_SOUND_WINDOW_MS = 60_000
const MAX_HISTORY_SOUND_CANDIDATES = 2048
const RECEIPT_ACK_TIMEOUT_MS = 10_000
const MAX_TIMEOUT_DELAY_MS = 2_147_483_647
const TYPING_MIN_INTERVAL_MS = 2_000
const TYPING_IDLE_MS = 3_000
const TYPING_MAX_DISPLAY_MS = 5_000
const NON_RETRYABLE_PROTOCOL_CLOSES = new Set([1000, 1002, 1003, 1007, 1009])

/** UTC timestamps sort in order without the Z suffix, including submillisecond precision. */
function serverTimeKey(timestamp: string): string {
  return timestamp
    .slice(0, -1)
    .replace(/(\.\d*?)0+$/, '$1')
    .replace(/\.$/, '')
}

function accessTokenExpiresAt(token: string): number | null {
  try {
    const parts = token.split('.')
    if (parts.length !== 3) return null
    const payload = parts[1]
    if (!payload || !/^[A-Za-z0-9_-]+$/.test(payload) || payload.length % 4 === 1) return null

    const base64 = payload.replace(/-/g, '+').replace(/_/g, '/')
    const paddedBase64 = base64.padEnd(base64.length + ((4 - (base64.length % 4)) % 4), '=')
    const binary = atob(paddedBase64)
    const bytes = Uint8Array.from(binary, (character) => character.charCodeAt(0))
    const decoded: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))

    if (
      typeof decoded !== 'object' ||
      decoded === null ||
      Array.isArray(decoded) ||
      !('exp' in decoded)
    ) {
      return null
    }

    const expiresAt = decoded.exp

    return typeof expiresAt === 'number' && Number.isFinite(expiresAt) ? expiresAt : null
  } catch {
    return null
  }
}

function isAccessTokenExpired(token: string): boolean {
  const expiresAt = accessTokenExpiresAt(token)
  return expiresAt !== null && expiresAt <= Date.now() / 1000
}

export interface WebSocketClientOptions {
  wsOrigin?: string
  accessToken: string
  currentUserId: string
  webSocketFactory?: WebSocketFactory
  auth?: AuthAdapter
  history?: HistoryAdapter
  createId?: () => string
  now?: () => Date
  random?: () => number
  ackTimeoutMs?: number
  stableConnectionMs?: number
  maxAutomaticAttempts?: number
  /** @deprecated Retained for compatibility; temporary failures retry until success or stop. */
  maxRefreshAttempts?: number
  onServerEvent?: (event: KnownServerEvent) => void
  onNewIncoming?: (chatId: string) => void
  onUnknownEvent?: (event: UnknownServerEvent) => void
  onProtocolIssue?: (issue: ProtocolIssue) => void
}

interface MutablePending extends PendingMessage {
  retryTimer?: ReturnType<typeof setTimeout>
  ackTimer?: ReturnType<typeof setTimeout>
  retryBackoff: ExponentialBackoff
  automaticRetry: boolean
  sentEnvelopeIds: Set<string>
}

interface SendAttempt {
  pending: MutablePending
  envelopeId: string
}

interface MutableReceiptCommand {
  type: ReceiptType
  chatId: string
  seq: number
  desiredSeq: number
  envelopeId?: string
  timeout?: ReturnType<typeof setTimeout>
  retryTimer?: ReturnType<typeof setTimeout>
  backoff: ExponentialBackoff
}

interface TypingState {
  serverTime: string
  payload: TypingPayload
  deadline: number
  timer?: ReturnType<typeof setTimeout>
}

function defaultFactory(url: string, protocols: string[]): WebSocketLike {
  return new WebSocket(url, protocols) as unknown as WebSocketLike
}

function defaultWsOrigin(): string {
  const configured = import.meta.env.VITE_WS_ORIGIN as string | undefined
  if (configured) return configured.replace(/\/+$/, '')
  const scheme = window.location.protocol === 'https:' ? 'wss:' : 'ws:'
  return `${scheme}//${window.location.host}`
}

function copyAttachment({
  id,
  file_name,
  media_type,
  size_bytes,
  has_thumbnail,
}: MessageAttachment): MessageAttachment {
  return {
    id: id.toLowerCase(),
    file_name,
    media_type,
    size_bytes,
    ...(has_thumbnail === true ? { has_thumbnail } : {}),
  }
}

function messagePayload(
  chatId: string,
  clientMsgId: string,
  body: string,
  attachments: readonly MessageAttachment[] = [],
): MessageSendPayload {
  return {
    chat_id: chatId,
    client_msg_id: clientMsgId,
    body,
    ...(attachments.length
      ? { attachment_ids: attachments.map((attachment) => attachment.id) }
      : {}),
  }
}

function clonePending(message: MutablePending): PendingMessage {
  return {
    chatId: message.chatId,
    clientMsgId: message.clientMsgId,
    body: message.body,
    ...(message.attachments ? { attachments: message.attachments.map(copyAttachment) } : {}),
    status: message.status,
    attempts: message.attempts,
    queuedAt: message.queuedAt,
    messageId: message.messageId,
    seq: message.seq,
    createdAt: message.createdAt,
    errorCode: message.errorCode,
  }
}

export class MessengerWebSocketClient {
  private readonly wsOrigin: string
  private accessToken: string
  private readonly currentUserId: string
  private readonly webSocketFactory: WebSocketFactory
  private readonly auth?: AuthAdapter
  private readonly history?: HistoryAdapter
  private readonly createId: () => string
  private readonly now: () => Date
  private readonly random: () => number
  private readonly ackTimeoutMs: number
  private readonly stableConnectionMs: number
  private readonly maxAutomaticAttempts: number
  private readonly onServerEvent?: (event: KnownServerEvent) => void
  private readonly onNewIncoming?: (chatId: string) => void
  private readonly onUnknownEvent?: (event: UnknownServerEvent) => void
  private readonly onProtocolIssue?: (issue: ProtocolIssue) => void
  private readonly reconnectBackoff: ExponentialBackoff
  private readonly historyRetryBackoff: ExponentialBackoff
  private readonly listeners = new Set<(snapshot: WebSocketClientSnapshot) => void>()
  private readonly pending = new Map<string, MutablePending>()
  private inFlight?: SendAttempt
  private rateLimitTimer?: ReturnType<typeof setTimeout>
  private flushingPending = false
  private readonly messagesById = new Map<string, StoredMessage>()
  private readonly messageIdBySequence = new Map<string, string>()
  private readonly receipts = new Map<string, PublicReceipts>()
  private readonly presence = new Map<string, { serverTime: string; payload: PresencePayload }>()
  private readonly typing = new Map<string, TypingState>()
  private lastTypingSentAt = -Infinity
  private typingChatId: string | null = null
  private typingIdleTimer?: ReturnType<typeof setTimeout>
  private readonly receiptCommands = new Map<string, MutableReceiptCommand>()
  private liveMessageVersion = 0
  private recoveryVersion = 0
  private initialHistoryRequest = true
  private readonly syncedCursors = new Map<string, number>()
  private socket: WebSocketLike | null = null
  private transport: TransportState = 'idle'
  private historyState: HistorySyncState = 'not_started'
  private recoveringHistory = false
  private waitingInitialHistoryForSound = true
  private authFailure: AuthFailureReason | undefined
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null
  private stableTimer: ReturnType<typeof setTimeout> | null = null
  private generation = 0
  private stopped = false
  private refreshPromise: Promise<void> | null = null
  private refreshGuard = false
  private refreshedTokenLifetime: { accessToken: string; expiresAt: number } | null = null
  private historyGeneration = 0
  private historyPromise: Promise<void> | null = null
  private historyRetryTimer: ReturnType<typeof setTimeout> | null = null
  private historyPeriodicTimer: ReturnType<typeof setTimeout> | null = null
  private visibilityDocument: Document | null = null
  private bufferingMessages = false
  private bufferedMessages: MessageNewEvent[] = []
  private readonly receivedLiveDuringSync = new Set<string>()
  private readonly historySoundCandidates = new Map<
    string,
    { chatId: string; seq: number; expiresAt: number }
  >()
  private readonly handleVisibilityChange = (): void => {
    if (this.stopped || !this.history) return
    if (!this.isPageVisible()) {
      if (this.typingChatId) this.setTyping(this.typingChatId, false)
      this.clearHistoryPeriodicTimer()
      return
    }
    if (this.canSynchronizeVisibleHistory()) void this.synchronizeHistory()
  }

  constructor(options: WebSocketClientOptions) {
    if (!isValidUuid(options.currentUserId)) throw new Error('currentUserId must be a UUID')
    this.wsOrigin = (options.wsOrigin ?? defaultWsOrigin()).replace(/\/+$/, '')
    this.accessToken = options.accessToken
    this.currentUserId = options.currentUserId.toLowerCase()
    this.webSocketFactory = options.webSocketFactory ?? defaultFactory
    this.auth = options.auth
    this.history = options.history
    this.createId = options.createId ?? crypto.randomUUID.bind(crypto)
    this.now = options.now ?? (() => new Date())
    this.random = options.random ?? Math.random
    this.ackTimeoutMs = options.ackTimeoutMs ?? 10_000
    this.stableConnectionMs = options.stableConnectionMs ?? 30_000
    this.maxAutomaticAttempts = options.maxAutomaticAttempts ?? 5
    this.onServerEvent = options.onServerEvent
    this.onNewIncoming = options.onNewIncoming
    this.onUnknownEvent = options.onUnknownEvent
    this.onProtocolIssue = options.onProtocolIssue
    this.reconnectBackoff = new ExponentialBackoff({ random: this.random })
    this.historyRetryBackoff = new ExponentialBackoff({ random: this.random })
  }

  start(): void {
    if (this.stopped) return
    this.attachVisibilityListener()
    if (
      this.socket ||
      this.refreshPromise ||
      this.reconnectTimer !== null ||
      (this.transport !== 'idle' && this.transport !== 'disconnected')
    )
      return
    this.openSocket(this.transport === 'disconnected')
  }

  stop(): void {
    if (this.stopped) return
    this.stopped = true
    this.generation++
    this.historyGeneration++
    this.historyPromise = null
    this.clearReconnectTimer()
    this.clearHistoryRetryTimer()
    this.clearHistoryPeriodicTimer()
    this.clearStableTimer()
    this.clearPendingTimers()
    this.clearReceiptCommands()
    this.clearChatActivity()
    this.bufferingMessages = false
    this.bufferedMessages = []
    this.receivedLiveDuringSync.clear()
    this.historySoundCandidates.clear()
    this.detachVisibilityListener()
    const socket = this.socket
    this.socket = null
    if (socket) {
      if (socket.readyState !== 3) socket.close(1000, 'client stopped')
      socket.onopen = null
      socket.onmessage = null
      socket.onerror = null
      socket.onclose = null
    }
    this.setTransport('stopped')
    this.listeners.clear()
  }

  subscribe(listener: (snapshot: WebSocketClientSnapshot) => void): () => void {
    this.listeners.add(listener)
    listener(this.getSnapshot())
    return () => this.listeners.delete(listener)
  }

  getSnapshot(): WebSocketClientSnapshot {
    const now = performance.now()
    return {
      transport: this.transport,
      history: this.historyState,
      liveMessageVersion: this.liveMessageVersion,
      recoveryVersion: this.recoveryVersion,
      authFailure: this.authFailure,
      pending: Array.from(this.pending.values(), clonePending),
      messages: Array.from(this.messagesById.values()).sort(
        (left, right) => left.chat_id.localeCompare(right.chat_id) || left.seq - right.seq,
      ),
      receipts: Array.from(this.receipts.values()),
      presence: Array.from(this.presence.values(), (entry) => entry.payload),
      typing: Array.from(this.typing.values())
        .filter((entry) => entry.deadline > now)
        .map((entry) => entry.payload),
    }
  }

  getSyncedCursor(chatId: string): number {
    return this.syncedCursors.get(chatId.toLowerCase()) ?? 0
  }

  getReceipts(chatId: string, userId: string): PublicReceipts | undefined {
    return this.receipts.get(`${chatId.toLowerCase()}:${userId.toLowerCase()}`)
  }

  /** Merge a History snapshot without rolling back newer WS events. */
  mergeReceiptSnapshot(snapshot: {
    chat_id: string
    members: readonly {
      user_id: string
      last_delivered_seq: number
      last_read_seq: number
    }[]
  }): void {
    if (!isValidUuid(snapshot.chat_id)) return
    let changed = false
    for (const member of snapshot.members) {
      changed =
        this.mergeReceipt(
          snapshot.chat_id,
          member.user_id,
          member.last_delivered_seq,
          member.last_read_seq,
        ) || changed
    }
    this.settleReceiptCommands()
    this.queueDeliveredForKnownRange(snapshot.chat_id)
    if (changed) this.emit()
  }

  /** Queue the latest safe cursor; a retry keeps the original seq and uses a new envelope id. */
  sendReceipt(type: ReceiptType, chatId: string, seq: number): void {
    if (this.stopped || !isValidUuid(chatId) || !Number.isSafeInteger(seq) || seq <= 0) return
    chatId = chatId.toLowerCase()
    const own = this.getReceipts(chatId, this.currentUserId)
    const confirmed = type === 'message.read' ? (own?.readSeq ?? 0) : (own?.deliveredSeq ?? 0)
    if (seq <= confirmed) return
    const key = `${chatId}:${type}`
    const existing = this.receiptCommands.get(key)
    if (existing) {
      existing.desiredSeq = Math.max(existing.desiredSeq, seq)
      if (!existing.envelopeId && !existing.retryTimer) {
        this.flushReceiptCommands()
      }
      return
    }
    this.receiptCommands.set(key, {
      type,
      chatId,
      seq,
      desiredSeq: seq,
      backoff: new ExponentialBackoff({ random: this.random }),
    })
    this.flushReceiptCommands()
  }

  /** Typing belongs to the current socket. Only an edit can start it. */
  setTyping(chatId: string, isTyping: boolean): void {
    if (!isValidUuid(chatId)) return
    chatId = chatId.toLowerCase()
    const socket = this.socket
    if (!isTyping) {
      if (this.typingChatId !== chatId) return
      this.clearTypingIdleTimer()
    }
    if (this.transport !== 'connected' || socket?.readyState !== OPEN) return

    const now = performance.now()
    if (!isTyping || now - this.lastTypingSentAt >= TYPING_MIN_INTERVAL_MS) {
      const event = createTypingCommand(
        { chat_id: chatId, is_typing: isTyping },
        this.createId(),
        this.now().toISOString(),
      )
      try {
        socket.send(serializeClientEvent(event))
      } catch {
        return
      }
      if (isTyping && this.socket === socket) {
        this.lastTypingSentAt = now
        this.typingChatId = chatId
      }
    }
    if (isTyping && this.typingChatId === chatId) {
      clearTimeout(this.typingIdleTimer)
      this.typingIdleTimer = setTimeout(() => this.setTyping(chatId, false), TYPING_IDLE_MS)
    }
  }

  forgetPeerActivity(chatId: string, userId: string): void {
    const key = `${chatId.toLowerCase()}:${userId.toLowerCase()}`
    const typing = this.typing.get(key)
    clearTimeout(typing?.timer)
    this.typing.delete(key)
    const presenceRemoved = this.presence.delete(userId.toLowerCase())
    if (presenceRemoved || typing) this.emit()
  }

  sendMessage(
    chatId: string,
    body: string,
    attachmentsOrClientId: readonly MessageAttachment[] | string = [],
    clientMsgId?: string,
  ): PendingMessage {
    if (this.stopped) throw new Error('WebSocket client is stopped')
    chatId = chatId.toLowerCase()
    const id = (
      typeof attachmentsOrClientId === 'string'
        ? attachmentsOrClientId
        : (clientMsgId ?? this.createId())
    ).toLowerCase()
    const attachments = typeof attachmentsOrClientId === 'string' ? [] : attachmentsOrClientId
    if (!attachments.every(isAttachmentMetadata)) throw new Error('Invalid attachment metadata')
    const files = attachments.map(copyAttachment)
    const payload = messagePayload(chatId, id, body, files)
    if (!isValidOutgoingMessage(payload)) throw new Error('Invalid message.send payload')
    const existing = this.pending.get(id)
    if (existing) {
      if (
        existing.chatId !== chatId ||
        existing.body !== body ||
        (existing.attachments?.length ?? 0) !== files.length ||
        files.some((attachment, index) => attachment.id !== existing.attachments?.[index]?.id)
      ) {
        throw new Error('client_msg_id is already associated with another message')
      }
      if (existing.status === 'failed') this.retryMessage(id)
      return clonePending(existing)
    }
    return this.enqueueMessage(chatId, id, body, files)
  }

  /** A rejected upload ID cannot be resent under the old idempotency key. */
  replaceUnavailableAttachmentMessage(
    chatId: string,
    clientMsgId: string,
    body: string,
    attachments: readonly MessageAttachment[],
  ): PendingMessage | null {
    if (this.stopped) return null
    chatId = chatId.toLowerCase()
    const previous = this.pending.get(clientMsgId.toLowerCase())
    if (
      !previous ||
      previous.chatId !== chatId ||
      previous.status !== 'failed' ||
      previous.errorCode !== 'attachment_unavailable' ||
      !previous.attachments?.length
    ) {
      return null
    }
    const id = this.createId().toLowerCase()
    if (
      this.pending.has(id) ||
      !attachments.length ||
      !attachments.every(isAttachmentMetadata) ||
      attachments.some((file) =>
        previous.attachments?.some((old) => old.id === file.id.toLowerCase()),
      )
    ) {
      throw new Error('Replacement requires newly uploaded attachments')
    }
    const files = attachments.map(copyAttachment)
    if (!isValidOutgoingMessage(messagePayload(chatId, id, body, files))) {
      throw new Error('Invalid replacement message.send payload')
    }
    // Both outbox changes share one snapshot; readers never see two pending bubbles.
    return this.enqueueMessage(chatId, id, body, files, previous.clientMsgId)
  }

  private enqueueMessage(
    chatId: string,
    id: string,
    body: string,
    files: MessageAttachment[],
    replaceClientMsgId?: string,
  ): PendingMessage {
    this.setTyping(chatId, false)

    const pending: MutablePending = {
      chatId,
      clientMsgId: id,
      body,
      ...(files.length ? { attachments: files } : {}),
      status: 'pending',
      attempts: 0,
      queuedAt: this.now().toISOString(),
      retryBackoff: new ExponentialBackoff({ random: this.random }),
      automaticRetry: true,
      sentEnvelopeIds: new Set(),
    }
    if (replaceClientMsgId) this.pending.delete(replaceClientMsgId)
    this.pending.set(id, pending)
    this.emit()
    this.flushPending()
    return clonePending(pending)
  }

  retryMessage(clientMsgId: string): void {
    if (this.stopped) return
    const pending = this.pending.get(clientMsgId.toLowerCase())
    if (!pending || pending.status !== 'failed' || pending.errorCode === 'attachment_unavailable') {
      return
    }
    pending.status = 'pending'
    pending.errorCode = undefined
    pending.automaticRetry = true
    pending.attempts = 0
    pending.retryBackoff.reset()
    this.clearMessageTimers(pending)
    this.emit()
    this.flushPending()
  }

  synchronizeHistory(): Promise<void> {
    this.clearHistoryRetryTimer()
    this.clearHistoryPeriodicTimer()
    if (this.historyPromise) return this.historyPromise
    const promise = this.runHistorySync().finally(() => {
      if (this.historyPromise === promise) this.historyPromise = null
    })
    this.historyPromise = promise
    return promise
  }

  private openSocket(reconnecting: boolean): void {
    if (this.stopped || this.socket) return
    this.clearReconnectTimer()
    this.setTransport(reconnecting ? 'reconnecting' : 'connecting')
    if (this.stopped) return
    const generation = ++this.generation
    let socket: WebSocketLike
    try {
      socket = this.webSocketFactory(`${this.wsOrigin}/ws`, [
        MESSENGER_PROTOCOL,
        `bearer.${this.accessToken}`,
      ])
    } catch {
      this.scheduleReconnect()
      if (!this.stopped) this.setTransport('disconnected')
      return
    }
    this.socket = socket

    socket.onopen = () => {
      if (!this.isCurrent(socket, generation)) return
      if (socket.protocol !== MESSENGER_PROTOCOL) {
        socket.close(1000, 'unexpected subprotocol')
        return
      }
      // A replacement socket must catch up with History before sending queued messages.
      this.recoveringHistory = reconnecting && this.history !== undefined
      // Catch-up is HTTP only. A replacement socket receives live broadcasts
      // even while its History page is still pending.
      if (reconnecting) this.waitingInitialHistoryForSound = false
      this.authFailure = undefined
      this.setTransport('connected')
      if (!this.isCurrent(socket, generation)) return
      this.clearStableTimer()
      this.stableTimer = setTimeout(() => {
        this.reconnectBackoff.reset()
        this.refreshGuard = false
        this.refreshedTokenLifetime = null
      }, this.stableConnectionMs)
      if (this.history) void this.synchronizeHistory()
      else this.flushPending()
      this.flushReceiptCommands()
    }

    socket.onmessage = (event) => {
      if (!this.isCurrent(socket, generation)) return
      this.handleIncoming(event.data)
    }

    socket.onerror = () => {
      // Browser WebSocket intentionally hides handshake status and response body.
    }

    socket.onclose = (event) => {
      if (!this.isCurrent(socket, generation)) return
      this.handleDisconnect(event.code)
    }
  }

  private handleDisconnect(code: number, timedOut?: MutablePending): void {
    const socket = this.socket
    this.socket = null
    // A fanout accepted around the disconnect can first reach the replacement
    // socket. Keep unconsumed candidates until their bounded expiry or stop.
    this.clearChatActivity()
    if (timedOut) socket?.close(code, 'message acknowledgement timed out')
    this.clearStableTimer()
    const shouldRefresh =
      code === 4401 ||
      ((code === 1006 || code === ACK_TIMEOUT_CLOSE_CODE) && isAccessTokenExpired(this.accessToken))
    const shouldReconnect = !NON_RETRYABLE_PROTOCOL_CLOSES.has(code)
    // ACK timers belong to the old socket. Send backoff survives a recoverable close.
    this.clearPendingTimers(shouldRefresh || shouldReconnect)
    this.resetReceiptAttempts()
    this.historyGeneration++
    this.historyPromise = null
    this.clearHistoryRetryTimer()
    this.clearHistoryPeriodicTimer()
    const historyWasSyncing = this.historyState === 'syncing'
    if (this.bufferingMessages) this.commitBufferedMessages()
    if (historyWasSyncing) this.setHistoryState('error')
    if (this.stopped) return
    if (timedOut) this.scheduleMessageRetry(timedOut)
    // Arm recovery before notifying subscribers that the socket is disconnected.
    if (shouldRefresh) void this.refreshAndReconnect()
    else if (shouldReconnect) this.scheduleReconnect()
    if (this.transport !== 'auth_failed') this.setTransport('disconnected')
  }

  private isCurrent(socket: WebSocketLike, generation: number): boolean {
    return this.socket === socket && this.generation === generation
  }

  private scheduleReconnect(): void {
    if (this.stopped || this.reconnectTimer || this.socket) return
    const delay = this.reconnectBackoff.nextDelay()
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null
      this.openSocket(true)
    }, delay)
  }

  private async refreshAndReconnect(): Promise<void> {
    if (this.stopped) return
    const auth = this.auth
    if (!auth) {
      this.setAuthFailed('missing_refresh_adapter')
      return
    }
    if (this.refreshGuard && !this.hasRefreshedTokenNaturallyExpired()) {
      this.setAuthFailed('refreshed_token_rejected')
      return
    }
    if (this.refreshPromise) return this.refreshPromise
    const refreshPromise = (async () => {
      try {
        const result = await Promise.resolve().then(() => auth.refreshAccessToken())
        if (this.stopped) return
        if (result.kind === 'success') {
          this.accessToken = result.accessToken
          this.refreshGuard = true
          const expiresAt = accessTokenExpiresAt(result.accessToken)
          this.refreshedTokenLifetime =
            expiresAt !== null && expiresAt > Date.now() / 1000
              ? { accessToken: result.accessToken, expiresAt }
              : null
          this.scheduleReconnect()
        } else if (result.kind === 'temporary_failure') {
          this.scheduleRefreshRetry()
        } else {
          this.setAuthFailed('refresh_rejected')
        }
      } catch {
        if (!this.stopped) this.scheduleRefreshRetry()
      }
    })()
    this.refreshPromise = refreshPromise
    try {
      await refreshPromise
    } finally {
      if (this.refreshPromise === refreshPromise) this.refreshPromise = null
    }
  }

  private hasRefreshedTokenNaturallyExpired(): boolean {
    const lifetime = this.refreshedTokenLifetime
    return (
      lifetime !== null &&
      lifetime.accessToken === this.accessToken &&
      lifetime.expiresAt <= Date.now() / 1000
    )
  }

  private scheduleRefreshRetry(): void {
    if (this.stopped || this.reconnectTimer) {
      return
    }
    const delay = this.reconnectBackoff.nextDelay()
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null
      void this.refreshAndReconnect()
    }, delay)
  }

  private handleIncoming(data: unknown): void {
    const parsed = parseServerMessage(data)
    if (parsed.kind === 'invalid') {
      this.onProtocolIssue?.(parsed.issue)
      return
    }
    if (parsed.kind === 'unknown') {
      this.onUnknownEvent?.(parsed.event)
      return
    }
    this.onServerEvent?.(parsed.event)
    switch (parsed.event.type) {
      case 'message.ack':
        this.handleAck(parsed.event)
        break
      case 'message.new':
        this.handleNew(parsed.event)
        break
      case 'message.delivered':
      case 'message.read':
        this.handleReceipt(parsed.event)
        break
      case 'presence':
        this.handlePresence(parsed.event)
        break
      case 'typing':
        this.handleTyping(parsed.event)
        break
      case 'error':
        this.handleError(parsed.event)
        break
    }
  }

  private handlePresence(event: PresenceEvent): void {
    const userId = event.payload.user_id.toLowerCase()
    const serverTime = serverTimeKey(event.ts)
    const previous = this.presence.get(userId)
    if (previous && serverTime <= previous.serverTime) return
    this.presence.set(userId, { serverTime, payload: { ...event.payload, user_id: userId } })
    this.emit()
  }

  private handleTyping(event: TypingEvent): void {
    const userId = event.payload.user_id.toLowerCase()
    if (userId === this.currentUserId) return
    const chatId = event.payload.chat_id.toLowerCase()
    const key = `${chatId}:${userId}`
    const serverTime = serverTimeKey(event.ts)
    const previous = this.typing.get(key)
    if (previous && serverTime <= previous.serverTime) return

    clearTimeout(previous?.timer)
    const remaining = Math.min(
      TYPING_MAX_DISPLAY_MS,
      Date.parse(event.payload.expires_at) - this.now().getTime(),
    )
    const active = event.payload.is_typing && remaining > 0
    this.typing.set(key, {
      serverTime,
      payload: { ...event.payload, chat_id: chatId, user_id: userId },
      deadline: active ? performance.now() + remaining : -Infinity,
      timer: active ? setTimeout(() => this.expireTyping(key), remaining) : undefined,
    })
    this.emit()
  }

  private expireTyping(key: string): void {
    const typing = this.typing.get(key)
    if (!typing) return
    typing.deadline = -Infinity
    typing.timer = undefined
    this.emit()
  }

  private clearTypingIdleTimer(): void {
    clearTimeout(this.typingIdleTimer)
    this.typingIdleTimer = undefined
    this.typingChatId = null
  }

  private clearChatActivity(): void {
    this.clearTypingIdleTimer()
    this.lastTypingSentAt = -Infinity
    this.presence.clear()
    for (const entry of this.typing.values()) clearTimeout(entry.timer)
    this.typing.clear()
  }

  private handleAck(event: MessageAckEvent): void {
    const pending = this.pending.get(event.payload.client_msg_id.toLowerCase())
    if (
      !pending ||
      pending.chatId !== event.payload.chat_id.toLowerCase() ||
      !pending.sentEnvelopeIds.has(event.id)
    ) {
      return
    }
    this.markSent(pending, event.payload)
  }

  private handleNew(event: MessageNewEvent): void {
    const pending = this.pending.get(event.payload.client_msg_id.toLowerCase())
    if (
      pending &&
      event.payload.sender_id.toLowerCase() === this.currentUserId &&
      pending.chatId === event.payload.chat_id.toLowerCase()
    ) {
      this.markSent(pending, event.payload)
    }
    // A routine GET may already have merged this same message and advanced
    // its cursor. Keep the candidate until the first matching live frame.
    const { message_id, chat_id, sender_id, seq } = event.payload
    const id = message_id.toLowerCase()
    const chat = chat_id.toLowerCase()
    const bySequence = this.messageIdBySequence.get(chat + ':' + seq)
    const candidate = this.historySoundCandidates.get(id)
    const matchesCandidate = candidate?.chatId === chat && candidate.seq === seq
    if (matchesCandidate) this.historySoundCandidates.delete(id)
    const isNew =
      (matchesCandidate && candidate.expiresAt > performance.now()) ||
      (!this.messagesById.has(id) && seq > this.getSyncedCursor(chat))
    const notify =
      (!this.history || !this.waitingInitialHistoryForSound) &&
      sender_id.toLowerCase() !== this.currentUserId &&
      isNew &&
      !this.receivedLiveDuringSync.has(id) &&
      (!bySequence || bySequence === id)
    if (this.bufferingMessages) {
      this.receivedLiveDuringSync.add(id)
      this.bufferedMessages.push(event)
    } else {
      this.mergeNew(event)
      this.queueDeliveredForKnownRange(event.payload.chat_id)
      this.liveMessageVersion += 1
      this.emit()
    }
    if (notify && !this.stopped) this.onNewIncoming?.(chat_id)
  }

  private handleError(event: ErrorEvent): void {
    if (
      event.payload.request_type === 'message.delivered' ||
      event.payload.request_type === 'message.read'
    ) {
      this.handleReceiptError(event)
      return
    }
    const clientMsgId = event.payload.client_msg_id
    if (!clientMsgId || event.payload.request_type !== 'message.send') return
    const pending = this.pending.get(clientMsgId.toLowerCase())
    if (!pending || this.inFlight?.pending !== pending || this.inFlight.envelopeId !== event.id) {
      return
    }
    this.clearMessageTimers(pending)
    pending.errorCode = event.payload.code
    if (
      event.payload.retryable &&
      event.payload.code !== 'attachment_unavailable' &&
      pending.automaticRetry
    ) {
      this.scheduleMessageRetry(
        pending,
        event.payload.code === 'rate_limited',
        event.payload.retry_after_ms ?? 0,
      )
    } else {
      pending.status = 'failed'
      pending.automaticRetry = false
      this.emit()
      this.flushPending()
    }
  }

  private handleReceipt(event: ReceiptEvent): void {
    const { chat_id: chatId, user_id: userId, seq } = event.payload
    const changed = this.mergeReceipt(
      chatId,
      userId,
      event.type === 'message.delivered' ? seq : 0,
      event.type === 'message.read' ? seq : 0,
    )
    this.settleReceiptCommands()
    if (userId.toLowerCase() === this.currentUserId) this.queueDeliveredForKnownRange(chatId)
    if (changed) this.emit()
  }

  private mergeReceipt(chatId: string, userId: string, delivered: number, read: number): boolean {
    if (
      !isValidUuid(userId) ||
      !Number.isSafeInteger(delivered) ||
      !Number.isSafeInteger(read) ||
      delivered < 0 ||
      read < 0
    ) {
      return false
    }
    const key = `${chatId.toLowerCase()}:${userId.toLowerCase()}`
    const previous = this.receipts.get(key)
    const readSeq = Math.max(previous?.readSeq ?? 0, read)
    const deliveredSeq = Math.max(previous?.deliveredSeq ?? 0, delivered, readSeq)
    if (previous?.readSeq === readSeq && previous.deliveredSeq === deliveredSeq) return false
    this.receipts.set(key, {
      chatId: chatId.toLowerCase(),
      userId: userId.toLowerCase(),
      deliveredSeq,
      readSeq,
    })
    return true
  }

  private handleReceiptError(event: ErrorEvent): void {
    const type = event.payload.request_type
    if (type !== 'message.delivered' && type !== 'message.read') return
    for (const [key, command] of this.receiptCommands) {
      if (command.type !== type || command.envelopeId !== event.id) continue
      this.clearReceiptAttempt(command)
      if (event.payload.retryable) this.scheduleReceiptRetry(command)
      else this.receiptCommands.delete(key)
      break
    }
  }

  private settleReceiptCommands(): void {
    for (const [key, command] of this.receiptCommands) {
      const own = this.getReceipts(command.chatId, this.currentUserId)
      const confirmed =
        command.type === 'message.read' ? (own?.readSeq ?? 0) : (own?.deliveredSeq ?? 0)
      if (confirmed < command.seq) continue
      this.clearReceiptAttempt(command)
      if (confirmed >= command.desiredSeq) {
        this.receiptCommands.delete(key)
      } else {
        command.seq = command.desiredSeq
        command.backoff.reset()
      }
    }
    this.flushReceiptCommands()
  }

  private flushReceiptCommands(): void {
    const socket = this.socket
    if (this.stopped || !socket || socket.readyState !== OPEN || this.transport !== 'connected') {
      return
    }
    for (const command of this.receiptCommands.values()) {
      if (command.envelopeId || command.retryTimer) continue
      const event = createReceiptCommand(
        command.type,
        { chat_id: command.chatId, seq: command.seq },
        this.createId(),
        this.now().toISOString(),
      )
      command.envelopeId = event.id
      try {
        socket.send(serializeClientEvent(event))
      } catch {
        this.clearReceiptAttempt(command)
        this.scheduleReceiptRetry(command)
        continue
      }
      // A test socket may deliver a correlated response during send().
      if (command.envelopeId !== event.id) continue
      command.timeout = setTimeout(() => {
        if (command.envelopeId !== event.id) return
        this.clearReceiptAttempt(command)
        this.scheduleReceiptRetry(command)
      }, RECEIPT_ACK_TIMEOUT_MS)
    }
  }

  private scheduleReceiptRetry(command: MutableReceiptCommand): void {
    if (this.stopped || command.retryTimer) return
    command.retryTimer = setTimeout(() => {
      command.retryTimer = undefined
      this.flushReceiptCommands()
    }, command.backoff.nextDelay())
  }

  private clearReceiptAttempt(command: MutableReceiptCommand): void {
    if (command.timeout) clearTimeout(command.timeout)
    command.timeout = undefined
    command.envelopeId = undefined
  }

  private resetReceiptAttempts(): void {
    for (const command of this.receiptCommands.values()) {
      this.clearReceiptAttempt(command)
      if (command.retryTimer) clearTimeout(command.retryTimer)
      command.retryTimer = undefined
    }
  }

  private clearReceiptCommands(): void {
    this.resetReceiptAttempts()
    this.receiptCommands.clear()
  }

  private queueDeliveredForKnownRange(chatId: string): void {
    chatId = chatId.toLowerCase()
    const base = this.getReceipts(chatId, this.currentUserId)?.deliveredSeq ?? 0
    let edge = Math.max(base, this.getSyncedCursor(chatId))
    while (this.messageIdBySequence.has(`${chatId}:${edge + 1}`)) edge += 1
    let incoming = 0
    for (const message of this.messagesById.values()) {
      if (
        message.chat_id === chatId &&
        message.sender_id !== this.currentUserId &&
        message.seq > base &&
        message.seq <= edge
      ) {
        incoming = Math.max(incoming, message.seq)
      }
    }
    if (incoming > base) this.sendReceipt('message.delivered', chatId, incoming)
  }

  private markSent(
    pending: MutablePending,
    server: {
      message_id: string
      seq: number
      created_at: string
      attachments?: readonly MessageAttachment[]
    },
  ): void {
    this.clearMessageTimers(pending)
    pending.status = 'sent'
    pending.automaticRetry = false
    pending.errorCode = undefined
    pending.messageId = server.message_id.toLowerCase()
    pending.seq = server.seq
    pending.createdAt = server.created_at
    if (server.attachments) pending.attachments = server.attachments.map(copyAttachment)
    this.emit()
    this.flushPending()
  }

  private flushPending(): void {
    if (this.flushingPending) return
    this.flushingPending = true
    try {
      for (const pending of this.pending.values()) {
        const socket = this.socket
        if (
          this.stopped ||
          !socket ||
          socket.readyState !== OPEN ||
          this.transport !== 'connected' ||
          this.recoveringHistory ||
          this.rateLimitTimer !== undefined ||
          this.inFlight
        ) {
          return
        }
        if (
          pending.status !== 'pending' ||
          !pending.automaticRetry ||
          pending.retryTimer !== undefined
        ) {
          continue
        }
        if (pending.attempts >= this.maxAutomaticAttempts) {
          this.markRetryLimitReached(pending)
          continue
        }
        this.dispatchPending(pending, socket)
      }
    } finally {
      this.flushingPending = false
    }
  }

  private dispatchPending(pending: MutablePending, socket: WebSocketLike): void {
    const event = createMessageSendEvent(
      messagePayload(pending.chatId, pending.clientMsgId, pending.body, pending.attachments),
      this.createId(),
      this.now().toISOString(),
    )
    pending.attempts++
    const attempt = { pending, envelopeId: event.id }
    this.inFlight = attempt
    pending.sentEnvelopeIds.add(event.id)
    try {
      socket.send(serializeClientEvent(event))
    } catch {
      if (this.inFlight === attempt) {
        pending.sentEnvelopeIds.delete(event.id)
        pending.errorCode = 'send_failed'
        this.emit()
        this.scheduleMessageRetry(pending)
      }
      return
    }
    if (this.inFlight === attempt) {
      pending.errorCode = undefined
      pending.ackTimer = setTimeout(() => {
        if (this.inFlight !== attempt || this.socket !== socket) return
        // History may still be processing this attempt. Retire the socket before
        // releasing the slot, even if the browser's close handshake takes time.
        this.handleDisconnect(ACK_TIMEOUT_CLOSE_CODE, pending)
      }, this.ackTimeoutMs)
    }
    this.emit()
  }

  private scheduleMessageRetry(
    pending: MutablePending,
    rateLimited = false,
    retryAfterMs = 0,
  ): void {
    if (
      this.stopped ||
      pending.status !== 'pending' ||
      !pending.automaticRetry ||
      pending.retryTimer !== undefined
    ) {
      return
    }
    this.clearMessageTimers(pending)
    // The server limit applies to every message.send from this user.
    if (rateLimited) {
      this.pauseSendQueue(Math.max(pending.retryBackoff.nextDelay(), retryAfterMs))
    }
    if (pending.attempts >= this.maxAutomaticAttempts) {
      this.markRetryLimitReached(pending)
    } else if (!rateLimited) {
      const delay = pending.retryBackoff.nextDelay()
      pending.retryTimer = setTimeout(() => {
        pending.retryTimer = undefined
        this.flushPending()
      }, delay)
    }
    this.flushPending()
  }

  private pauseSendQueue(delayMs: number): void {
    // Browsers store timeout delays as signed 32-bit integers.
    const timeout = Math.min(delayMs, MAX_TIMEOUT_DELAY_MS)
    this.rateLimitTimer = setTimeout(() => {
      if (delayMs > timeout) {
        this.pauseSendQueue(delayMs - timeout)
        return
      }
      this.rateLimitTimer = undefined
      this.flushPending()
    }, timeout)
  }

  private markRetryLimitReached(pending: MutablePending): void {
    pending.status = 'failed'
    pending.errorCode = 'retry_limit_reached'
    pending.automaticRetry = false
    this.emit()
  }

  private async runHistorySync(): Promise<void> {
    if (!this.history || this.stopped || this.transport !== 'connected') return
    const syncGeneration = ++this.historyGeneration
    this.bufferingMessages = true
    this.bufferedMessages = []
    this.setHistoryState('syncing')
    const stagedCursors = new Map(this.syncedCursors)
    try {
      const mode = this.recoveringHistory
        ? 'reconnect'
        : this.initialHistoryRequest
          ? 'initial'
          : undefined
      this.initialHistoryRequest = false
      const chats = await this.history.listChats(this.accessToken, mode)
      if (syncGeneration !== this.historyGeneration || this.stopped) return
      for (const chat of chats) {
        const chatId = chat.id.toLowerCase()
        let cursor = stagedCursors.get(chatId) ?? 0
        let hasMore = true
        while (hasMore) {
          const page = await this.history.getMessages(chatId, this.accessToken, {
            afterSeq: cursor,
            limit: 100,
          })
          if (syncGeneration !== this.historyGeneration || this.stopped) return
          for (const message of page.messages) this.mergeHistory(message)
          hasMore = page.has_more_after
          if (page.next_after_seq !== null) {
            if (page.next_after_seq <= cursor) throw new Error('History cursor did not advance')
            cursor = page.next_after_seq
          } else if (hasMore) {
            throw new Error('History returned has_more_after without next_after_seq')
          }
        }
        stagedCursors.set(chatId, cursor)
      }
      if (syncGeneration !== this.historyGeneration || this.stopped) return
      this.commitBufferedMessages()
      this.syncedCursors.clear()
      for (const [chatId, cursor] of stagedCursors) this.syncedCursors.set(chatId, cursor)
      for (const chatId of stagedCursors.keys()) this.queueDeliveredForKnownRange(chatId)
      if (this.recoveringHistory) this.recoveryVersion += 1
      this.recoveringHistory = false
      this.waitingInitialHistoryForSound = false
      this.setHistoryState('ready')
      this.historyRetryBackoff.reset()
      this.flushPending()
      this.scheduleHistoryPeriodicSync()
    } catch {
      if (syncGeneration !== this.historyGeneration || this.stopped) return
      // End the one-time initial hydration silence, even if HTTP fails.
      // Subsequent live frames don't depend on History retrying successfully.
      this.waitingInitialHistoryForSound = false
      this.commitBufferedMessages()
      this.setHistoryState('error')
      this.scheduleHistoryRetry()
    }
  }

  private scheduleHistoryRetry(): void {
    this.clearHistoryPeriodicTimer()
    if (this.historyRetryTimer || !this.canSynchronizeHistory()) return
    const retryGeneration = this.historyGeneration
    const delay = this.historyRetryBackoff.nextDelay()
    this.historyRetryTimer = setTimeout(() => {
      this.historyRetryTimer = null
      if (retryGeneration !== this.historyGeneration || !this.canSynchronizeHistory()) {
        return
      }
      void this.synchronizeHistory()
    }, delay)
  }

  private scheduleHistoryPeriodicSync(): void {
    this.clearHistoryPeriodicTimer()
    if (!this.canSynchronizeVisibleHistory()) return
    this.historyPeriodicTimer = setTimeout(() => {
      this.historyPeriodicTimer = null
      if (this.canSynchronizeVisibleHistory()) void this.synchronizeHistory()
    }, HISTORY_SYNC_INTERVAL_MS)
  }

  private canSynchronizeHistory(): boolean {
    return (
      !this.stopped &&
      Boolean(this.history) &&
      this.transport === 'connected' &&
      this.socket?.readyState === OPEN
    )
  }

  private canSynchronizeVisibleHistory(): boolean {
    return this.canSynchronizeHistory() && this.isPageVisible()
  }

  private isPageVisible(): boolean {
    if (this.visibilityDocument) return this.visibilityDocument.visibilityState === 'visible'
    if (typeof document === 'undefined') return true
    return document.visibilityState === 'visible'
  }

  private attachVisibilityListener(): void {
    if (!this.history || this.visibilityDocument || typeof document === 'undefined') return
    this.visibilityDocument = document
    this.visibilityDocument.addEventListener('visibilitychange', this.handleVisibilityChange)
  }

  private detachVisibilityListener(): void {
    if (!this.visibilityDocument) return
    this.visibilityDocument.removeEventListener('visibilitychange', this.handleVisibilityChange)
    this.visibilityDocument = null
  }

  private commitBufferedMessages(): void {
    const messages = this.bufferedMessages
    this.bufferedMessages = []
    this.bufferingMessages = false
    this.receivedLiveDuringSync.clear()
    for (const event of messages) this.mergeNew(event)
    if (messages.length > 0) this.liveMessageVersion += 1
    this.emit()
  }

  private mergeNew(event: MessageNewEvent): void {
    this.mergeMessage({
      id: event.payload.message_id,
      chat_id: event.payload.chat_id,
      client_msg_id: event.payload.client_msg_id,
      seq: event.payload.seq,
      sender_id: event.payload.sender_id,
      body: event.payload.body,
      created_at: event.payload.created_at,
      ...(event.payload.attachments
        ? { attachments: event.payload.attachments.map(copyAttachment) }
        : {}),
    })
  }

  private mergeHistory(message: HistoryMessage): void {
    const count = this.messagesById.size
    this.mergeMessage(message)
    const id = message.id.toLowerCase()
    const chatId = message.chat_id.toLowerCase()
    // Reconnect History is also silent, but may win the same race with live
    // fanout. Already known and initial bootstrap rows aren't candidates.
    if (
      this.waitingInitialHistoryForSound ||
      this.messagesById.size === count ||
      message.sender_id.toLowerCase() === this.currentUserId ||
      this.receivedLiveDuringSync.has(id) ||
      message.seq <= this.getSyncedCursor(chatId)
    )
      return
    const now = performance.now()
    for (const [oldest, candidate] of this.historySoundCandidates) {
      if (
        candidate.expiresAt > now &&
        this.historySoundCandidates.size < MAX_HISTORY_SOUND_CANDIDATES
      )
        break
      this.historySoundCandidates.delete(oldest)
    }
    this.historySoundCandidates.set(id, {
      chatId,
      seq: message.seq,
      expiresAt: now + HISTORY_SOUND_WINDOW_MS,
    })
  }

  private mergeMessage(message: StoredMessage): void {
    message = {
      ...message,
      id: message.id.toLowerCase(),
      chat_id: message.chat_id.toLowerCase(),
      sender_id: message.sender_id.toLowerCase(),
    }
    if (message.client_msg_id !== undefined)
      message.client_msg_id = message.client_msg_id.toLowerCase()
    const sequenceKey = `${message.chat_id}:${message.seq}`
    const existingBySequence = this.messageIdBySequence.get(sequenceKey)
    if (existingBySequence && existingBySequence !== message.id) return
    const existing = this.messagesById.get(message.id)
    if (existing) {
      this.messagesById.set(message.id, {
        ...message,
        ...(message.attachments === undefined && existing.attachments
          ? { attachments: existing.attachments }
          : {}),
        client_msg_id: message.client_msg_id ?? existing.client_msg_id,
      })
      return
    }
    this.messagesById.set(message.id, message)
    this.messageIdBySequence.set(sequenceKey, message.id)
  }

  private clearMessageTimers(pending: MutablePending, preserveRetry = false): void {
    if (pending.ackTimer) clearTimeout(pending.ackTimer)
    pending.ackTimer = undefined
    if (this.inFlight?.pending === pending) this.inFlight = undefined
    if (!preserveRetry && pending.retryTimer !== undefined) {
      clearTimeout(pending.retryTimer)
      pending.retryTimer = undefined
    }
  }

  private clearPendingTimers(preserveRetries = false): void {
    if (!preserveRetries && this.rateLimitTimer !== undefined) {
      clearTimeout(this.rateLimitTimer)
      this.rateLimitTimer = undefined
    }
    for (const pending of this.pending.values()) this.clearMessageTimers(pending, preserveRetries)
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer)
    this.reconnectTimer = null
  }

  private clearHistoryRetryTimer(): void {
    if (this.historyRetryTimer) clearTimeout(this.historyRetryTimer)
    this.historyRetryTimer = null
  }

  private clearHistoryPeriodicTimer(): void {
    if (this.historyPeriodicTimer) clearTimeout(this.historyPeriodicTimer)
    this.historyPeriodicTimer = null
  }

  private clearStableTimer(): void {
    if (this.stableTimer) clearTimeout(this.stableTimer)
    this.stableTimer = null
  }

  private setTransport(state: TransportState): void {
    if (this.transport === state) return
    this.transport = state
    this.emit()
  }

  private setHistoryState(state: HistorySyncState): void {
    if (this.historyState === state) return
    this.historyState = state
    this.emit()
  }

  private setAuthFailed(reason: AuthFailureReason): void {
    this.clearReconnectTimer()
    this.clearStableTimer()
    this.clearPendingTimers()
    this.authFailure = reason
    this.setTransport('auth_failed')
  }

  private emit(): void {
    const snapshot = this.getSnapshot()
    for (const listener of this.listeners) listener(snapshot)
  }
}
