import { describe, expect, it } from 'vitest'
import {
  createMessageSendEvent,
  createReceiptCommand,
  createTypingCommand,
  isValidOutgoingMessage,
  parseServerMessage,
} from './protocol'

const ENVELOPE_ID = '10000000-0000-4000-8000-000000000001'
const CHAT_ID = '20000000-0000-4000-8000-000000000001'
const CLIENT_ID = '30000000-0000-4000-8000-000000000001'
const MESSAGE_ID = '40000000-0000-4000-8000-000000000001'
const FILE_ID = '70000000-0000-4000-8000-00000000000a'

function envelope(type: string, payload: object) {
  return JSON.stringify({ type, id: ENVELOPE_ID, ts: '2026-11-08T12:00:00Z', payload })
}

describe('WebSocket protocol', () => {
  it('distinguishes typing commands from server events and validates activity payloads', () => {
    const ts = '2026-11-08T12:00:00Z'
    const user = { user_id: CLIENT_ID }
    const typing = { chat_id: CHAT_ID, is_typing: true }
    const command = createTypingCommand(typing, ENVELOPE_ID, ts)
    expect(command.payload).toEqual({ chat_id: CHAT_ID, is_typing: true })
    expect(parseServerMessage(JSON.stringify(command)).kind).toBe('invalid')
    expect(
      parseServerMessage(envelope('typing', { ...typing, ...user, expires_at: ts })).kind,
    ).toBe('known')
    expect(
      parseServerMessage(envelope('typing', { ...typing, ...user, expires_at: 'later' })).kind,
    ).toBe('invalid')
    expect(
      parseServerMessage(envelope('presence', { ...user, status: 'offline', last_seen_at: null }))
        .kind,
    ).toBe('known')
    expect(
      parseServerMessage(envelope('presence', { ...user, status: 'online', last_seen_at: ts }))
        .kind,
    ).toBe('invalid')
  })

  it('creates a receipt without actor fields and validates server receipt sequences', () => {
    expect(
      createReceiptCommand(
        'message.read',
        { chat_id: CHAT_ID, seq: 42 },
        ENVELOPE_ID,
        '2026-11-08T12:00:00Z',
      ).payload,
    ).toEqual({ chat_id: CHAT_ID, seq: 42 })
    expect(
      parseServerMessage(
        envelope('message.delivered', {
          chat_id: CHAT_ID,
          user_id: CLIENT_ID,
          seq: 0,
        }),
      ).kind,
    ).toBe('known')
    expect(
      parseServerMessage(
        envelope('message.read', { chat_id: CHAT_ID, user_id: CLIENT_ID, seq: 1.5 }),
      ).kind,
    ).toBe('invalid')
  })

  it('creates a contract-compatible message.send event', () => {
    expect(
      createMessageSendEvent(
        { chat_id: CHAT_ID, client_msg_id: CLIENT_ID, body: 'Привет!' },
        ENVELOPE_ID,
        '2026-11-08T12:00:00Z',
      ),
    ).toEqual({
      type: 'message.send',
      id: ENVELOPE_ID,
      ts: '2026-11-08T12:00:00Z',
      payload: { chat_id: CHAT_ID, client_msg_id: CLIENT_ID, body: 'Привет!' },
    })
  })

  it('parses message.ack and ignores additional fields', () => {
    const result = parseServerMessage(
      envelope('message.ack', {
        chat_id: CHAT_ID,
        client_msg_id: CLIENT_ID,
        message_id: MESSAGE_ID,
        seq: 1,
        created_at: '2026-11-08T12:00:00Z',
        future_field: true,
      }),
    )
    expect(result.kind).toBe('known')
  })

  it('parses message.new', () => {
    const result = parseServerMessage(
      envelope('message.new', {
        chat_id: CHAT_ID,
        client_msg_id: CLIENT_ID,
        message_id: MESSAGE_ID,
        sender_id: '60000000-0000-4000-8000-000000000001',
        seq: 1,
        body: 'Привет!',
        created_at: '2026-11-08T12:00:00Z',
      }),
    )
    expect(result.kind).toBe('known')
  })

  it('accepts file-only message.new and rejects malformed attachment metadata', () => {
    const basePayload = {
      chat_id: CHAT_ID,
      client_msg_id: CLIENT_ID,
      message_id: MESSAGE_ID,
      sender_id: '60000000-0000-4000-8000-000000000001',
      seq: 1,
      body: '',
      created_at: '2026-11-08T12:00:00Z',
    }
    const file = {
      id: FILE_ID,
      file_name: 'отчёт.pdf',
      media_type: 'application/pdf',
      size_bytes: 4096,
    }
    const parse = (attachments: unknown) =>
      parseServerMessage(envelope('message.new', { ...basePayload, attachments }))
    expect(parse([file])).toMatchObject({
      kind: 'known',
      event: { payload: { attachments: [file] } },
    })
    expect(parse([]).kind).toBe('invalid')
    expect(parse(null).kind).toBe('invalid')
    expect(parse([{ ...file, size_bytes: 0 }]).kind).toBe('invalid')
    expect(parse([file, { ...file, id: FILE_ID.toUpperCase() }]).kind).toBe('invalid')
  })

  it('parses a correlated error', () => {
    const result = parseServerMessage(
      envelope('error', {
        code: 'forbidden',
        message: 'Нет доступа',
        retryable: false,
        request_type: 'message.send',
        client_msg_id: CLIENT_ID,
      }),
    )
    expect(result.kind).toBe('known')
  })

  it.each([
    [20_000, 'known'],
    [0, 'invalid'],
    [-1, 'invalid'],
    [0.5, 'invalid'],
    ['20000', 'invalid'],
    [Number.MAX_SAFE_INTEGER + 1, 'invalid'],
  ])('validates the optional retry hint %s', (retryAfterMs, kind) => {
    const result = parseServerMessage(
      envelope('error', {
        code: 'rate_limited',
        message: 'retry later',
        retryable: true,
        request_type: 'message.send',
        client_msg_id: CLIENT_ID,
        retry_after_ms: retryAfterMs,
      }),
    )
    expect(result.kind).toBe(kind)
  })

  it('keeps an unknown server event non-fatal', () => {
    expect(parseServerMessage(envelope('future.event', { value: 1 })).kind).toBe('unknown')
  })

  it.each([
    ['invalid JSON', '{', 'invalid_json'],
    ['array envelope', '[]', 'invalid_envelope'],
    ['invalid payload', envelope('message.ack', { chat_id: CHAT_ID, seq: '1' }), 'invalid_payload'],
  ])('rejects %s at runtime', (_name, input, expectedIssue) => {
    const result = parseServerMessage(input)
    expect(result.kind).toBe('invalid')
    if (result.kind === 'invalid') expect(result.issue.kind).toBe(expectedIssue)
  })

  it('validates message body by Unicode code points without trimming it', () => {
    expect(
      isValidOutgoingMessage({ chat_id: CHAT_ID, client_msg_id: CLIENT_ID, body: '  a  ' }),
    ).toBe(true)
    expect(
      isValidOutgoingMessage({ chat_id: CHAT_ID, client_msg_id: CLIENT_ID, body: ' \n ' }),
    ).toBe(false)
    expect(isValidOutgoingMessage({ chat_id: CHAT_ID, client_msg_id: CLIENT_ID, body: '\0' })).toBe(
      false,
    )
  })

  it('validates the ordered IDs with an omitted or empty body only when there are files', () => {
    const keys = { chat_id: CHAT_ID, client_msg_id: CLIENT_ID }
    const upload = { ...keys, attachment_ids: [FILE_ID] }
    expect(isValidOutgoingMessage(upload)).toBe(true)
    expect(isValidOutgoingMessage({ ...upload, body: '' })).toBe(true)
    expect(isValidOutgoingMessage({ ...upload, body: '  подпись  ' })).toBe(true)
    expect(isValidOutgoingMessage({ ...upload, body: ' \n ' })).toBe(false)
    expect(isValidOutgoingMessage({ ...upload, body: null })).toBe(false)
    expect(isValidOutgoingMessage({ ...keys, body: '' })).toBe(false)
    expect(isValidOutgoingMessage({ ...keys, body: '', attachment_ids: [] })).toBe(false)
    expect(isValidOutgoingMessage({ ...keys, body: 'text', attachment_ids: [] })).toBe(true)
    expect(isValidOutgoingMessage({ ...keys, body: 'text', attachment_ids: null })).toBe(false)
    expect(
      isValidOutgoingMessage({ ...keys, attachment_ids: [FILE_ID, FILE_ID.toUpperCase()] }),
    ).toBe(false)
    expect(isValidOutgoingMessage({ ...keys, attachment_ids: ['not-an-upload-id'] })).toBe(false)
    expect(isValidOutgoingMessage({ ...upload, filename: 'unexpected' })).toBe(false)
  })

  it('rejects unpaired UTF-16 surrogates but preserves valid Unicode and literal text', () => {
    const payload = (body: string) => ({ chat_id: CHAT_ID, client_msg_id: CLIENT_ID, body })

    expect(isValidOutgoingMessage(payload(String.fromCharCode(0xd800)))).toBe(false)
    expect(isValidOutgoingMessage(payload(String.fromCharCode(0xdc00)))).toBe(false)
    expect(isValidOutgoingMessage(payload(`${String.fromCharCode(0xd800)}a`))).toBe(false)
    expect(isValidOutgoingMessage(payload(`a${String.fromCharCode(0xdc00)}`))).toBe(false)
    const supported = '😀\ufffd\\uD800'
    expect(isValidOutgoingMessage(payload(supported))).toBe(true)
    expect(
      createMessageSendEvent(payload(supported), ENVELOPE_ID, '2026-11-08T12:00:00Z').payload.body,
    ).toBe(supported)
  })
})
