import type { MessageAttachment } from '@/api/attachments'
import type {
  ErrorEvent,
  KnownServerEvent,
  MessageAckEvent,
  MessageNewEvent,
  MessageSendEvent,
  MessageSendPayload,
  PresenceEvent,
  ReceiptCommandEvent,
  ReceiptCommandPayload,
  ReceiptEvent,
  ReceiptType,
  ProtocolIssue,
  TypingCommand,
  TypingCommandPayload,
  TypingEvent,
  UnknownServerEvent,
} from './types'

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const UTC_TIMESTAMP_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/
const MAX_SEQUENCE = Number.MAX_SAFE_INTEGER
// Wire capacity; live limits (including the smaller UI limit) come from History.
const MAX_ATTACHMENT_IDS = 9

type ParseResult =
  | { kind: 'known'; event: KnownServerEvent }
  | { kind: 'unknown'; event: UnknownServerEvent }
  | { kind: 'invalid'; issue: ProtocolIssue }

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isUuid(value: unknown): value is string {
  return typeof value === 'string' && UUID_PATTERN.test(value)
}

function isTimestamp(value: unknown): value is string {
  if (typeof value !== 'string' || !UTC_TIMESTAMP_PATTERN.test(value)) return false
  return Number.isFinite(Date.parse(value))
}

function isSequence(value: unknown): value is number {
  return Number.isSafeInteger(value) && Number(value) >= 1 && Number(value) <= MAX_SEQUENCE
}

function isReceiptSequence(value: unknown): value is number {
  return Number.isSafeInteger(value) && Number(value) >= 0 && Number(value) <= MAX_SEQUENCE
}

function issue(kind: ProtocolIssue['kind'], message: string): ParseResult {
  return { kind: 'invalid', issue: { kind, message } }
}

function hasBaseEnvelope(value: Record<string, unknown>): boolean {
  return (
    typeof value.type === 'string' &&
    isUuid(value.id) &&
    isTimestamp(value.ts) &&
    isObject(value.payload)
  )
}

function isAckPayload(value: Record<string, unknown>): boolean {
  return (
    isUuid(value.chat_id) &&
    isUuid(value.client_msg_id) &&
    isUuid(value.message_id) &&
    isSequence(value.seq) &&
    isTimestamp(value.created_at)
  )
}

function isNewPayload(value: Record<string, unknown>): boolean {
  const { attachments } = value
  return (
    isAckPayload(value) &&
    isUuid(value.sender_id) &&
    typeof value.body === 'string' &&
    (attachments === undefined ||
      (Array.isArray(attachments) &&
        attachments.every(isAttachmentMetadata) &&
        isAttachmentIdList(attachments.map((item) => item.id)))) &&
    (value.body.length > 0 || (Array.isArray(attachments) && attachments.length > 0))
  )
}

export function isAttachmentMetadata(value: unknown): value is MessageAttachment {
  return (
    isObject(value) &&
    isUuid(value.id) &&
    typeof value.file_name === 'string' &&
    value.file_name.length > 0 &&
    typeof value.media_type === 'string' &&
    value.media_type.length > 0 &&
    isSequence(value.size_bytes) &&
    (value.has_thumbnail === undefined || typeof value.has_thumbnail === 'boolean')
  )
}

function isAttachmentIdList(value: unknown): value is string[] {
  return (
    Array.isArray(value) &&
    value.length <= MAX_ATTACHMENT_IDS &&
    value.every(isUuid) &&
    new Set(value.map((id) => id.toLowerCase())).size === value.length
  )
}

function isReceiptPayload(value: Record<string, unknown>): boolean {
  return isUuid(value.chat_id) && isUuid(value.user_id) && isReceiptSequence(value.seq)
}

function isPresencePayload(value: Record<string, unknown>): boolean {
  if (!isUuid(value.user_id)) return false
  if (value.status === 'online') return value.last_seen_at === null
  return (
    value.status === 'offline' && (value.last_seen_at === null || isTimestamp(value.last_seen_at))
  )
}

function isTypingPayload(value: Record<string, unknown>): boolean {
  return (
    isUuid(value.chat_id) &&
    isUuid(value.user_id) &&
    typeof value.is_typing === 'boolean' &&
    isTimestamp(value.expires_at)
  )
}

function isErrorPayload(value: Record<string, unknown>): boolean {
  return (
    typeof value.code === 'string' &&
    typeof value.message === 'string' &&
    typeof value.retryable === 'boolean' &&
    (typeof value.request_type === 'string' || value.request_type === null) &&
    (isUuid(value.client_msg_id) || value.client_msg_id === null) &&
    (value.retry_after_ms === undefined ||
      (typeof value.retry_after_ms === 'number' &&
        Number.isSafeInteger(value.retry_after_ms) &&
        value.retry_after_ms > 0))
  )
}

export function parseServerMessage(data: unknown): ParseResult {
  if (typeof data !== 'string') {
    return issue('unsupported_data', 'WebSocket event must contain a text message')
  }

  let value: unknown
  try {
    value = JSON.parse(data)
  } catch {
    return issue('invalid_json', 'WebSocket event is not valid JSON')
  }

  if (!isObject(value) || !hasBaseEnvelope(value)) {
    return issue('invalid_envelope', 'WebSocket event has an invalid envelope')
  }

  const payload = value.payload
  if (!isObject(payload)) {
    return issue('invalid_envelope', 'WebSocket event has an invalid payload object')
  }

  switch (value.type) {
    case 'message.ack':
      if (!isAckPayload(payload)) {
        return issue('invalid_payload', 'message.ack has an invalid payload')
      }
      return { kind: 'known', event: value as unknown as MessageAckEvent }
    case 'message.new':
      if (!isNewPayload(payload)) {
        return issue('invalid_payload', 'message.new has an invalid payload')
      }
      return { kind: 'known', event: value as unknown as MessageNewEvent }
    case 'message.delivered':
    case 'message.read':
      if (!isReceiptPayload(payload)) {
        return issue('invalid_payload', `${value.type} has an invalid payload`)
      }
      return { kind: 'known', event: value as unknown as ReceiptEvent }
    case 'presence':
      if (!isPresencePayload(payload)) {
        return issue('invalid_payload', 'presence has an invalid payload')
      }
      return { kind: 'known', event: value as unknown as PresenceEvent }
    case 'typing':
      if (!isTypingPayload(payload)) {
        return issue('invalid_payload', 'typing has an invalid payload')
      }
      return { kind: 'known', event: value as unknown as TypingEvent }
    case 'error':
      if (!isErrorPayload(payload)) {
        return issue('invalid_payload', 'error has an invalid payload')
      }
      return { kind: 'known', event: value as unknown as ErrorEvent }
    default:
      return { kind: 'unknown', event: value as unknown as UnknownServerEvent }
  }
}

export function createMessageSendEvent(
  payload: MessageSendPayload,
  id: string,
  timestamp: string,
): MessageSendEvent {
  return { type: 'message.send', id, ts: timestamp, payload }
}

export function serializeClientEvent(
  event: MessageSendEvent | ReceiptCommandEvent | TypingCommand,
): string {
  return JSON.stringify(event)
}

export function createTypingCommand(
  payload: TypingCommandPayload,
  id: string,
  timestamp: string,
): TypingCommand {
  return { type: 'typing', id, ts: timestamp, payload }
}

export function createReceiptCommand(
  type: ReceiptType,
  payload: ReceiptCommandPayload,
  id: string,
  timestamp: string,
): ReceiptCommandEvent {
  return { type, id, ts: timestamp, payload }
}

function hasUnpairedSurrogate(value: string): boolean {
  for (let index = 0; index < value.length; index++) {
    const codeUnit = value.charCodeAt(index)
    if (codeUnit >= 0xd800 && codeUnit <= 0xdbff) {
      if (index + 1 >= value.length) return true
      const next = value.charCodeAt(index + 1)
      if (next < 0xdc00 || next > 0xdfff) return true
      index++
    } else if (codeUnit >= 0xdc00 && codeUnit <= 0xdfff) {
      return true
    }
  }
  return false
}

export function isValidOutgoingMessage(payload: unknown): payload is MessageSendPayload {
  if (
    !isObject(payload) ||
    !isUuid(payload.chat_id) ||
    !isUuid(payload.client_msg_id) ||
    Object.keys(payload).some(
      (key) => !['chat_id', 'client_msg_id', 'body', 'attachment_ids'].includes(key),
    ) ||
    (payload.attachment_ids !== undefined && !isAttachmentIdList(payload.attachment_ids)) ||
    (payload.body !== undefined && typeof payload.body !== 'string')
  ) {
    return false
  }
  const body = payload.body ?? ''
  if (body === '') return (payload.attachment_ids?.length ?? 0) > 0
  if (hasUnpairedSurrogate(body)) return false
  return (
    Array.from(body).length <= 4096 && !/^\p{White_Space}+$/u.test(body) && !body.includes('\0')
  )
}

export function isValidUuid(value: string): boolean {
  return isUuid(value)
}
