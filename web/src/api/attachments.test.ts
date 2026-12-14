// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { http, HttpResponse } from 'msw'
import { login } from '@/api/auth'
import { ApiError } from '@/api/client'
import { setApiUnauthorizedHandler } from '@/api/unauthorized'
import { INITIAL_CHAT_ID } from '../../mocks/data/history'
import {
  getMockAttachments,
  markMockAttachmentsSent,
  resetMockAttachments,
} from '../../mocks/data/attachments'
import { server } from '../../mocks/server'
import {
  attachmentAcceptValue,
  attachmentErrorMessage,
  downloadAttachment,
  getAttachmentLimits,
  requestForAttachmentSession,
  uploadAttachment,
} from './attachments'

const aliceId = '00000000-0000-4000-8000-000000000001'
const limits = {
  uploads_enabled: true,
  max_files_per_message: 3,
  max_file_bytes: 4096,
  max_message_bytes: 9000,
  allowed_media_types: ['image/png', 'text/plain'],
}

beforeEach(() => {
  // Node's native FormData/Blob are compatible with its fetch body streams;
  // the app's relative API paths still need a browser-like origin in this test.
  const origin = new URL('http://localhost:3000')
  vi.stubGlobal('location', origin)
  const interceptedFetch = globalThis.fetch
  vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) =>
    interceptedFetch(typeof input === 'string' ? new URL(input, origin) : input, init),
  )
})

afterEach(() => {
  resetMockAttachments()
  setApiUnauthorizedHandler(null)
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('attachment API', () => {
  it('uses the server byte and MIME limits with an upper bound of three files in web', async () => {
    let serverMax = 9
    server.use(
      http.get('/attachments/limits', ({ request }) => {
        expect(request.headers.get('authorization')).toBe('Bearer token')
        return HttpResponse.json({ ...limits, max_files_per_message: serverMax })
      }),
    )
    const result = await getAttachmentLimits('token')
    expect(result).toEqual(limits)
    expect(attachmentAcceptValue(result, 'media')).toBe('image/png,.png')
    expect(attachmentAcceptValue(result, 'file')).toBe('image/png,.png,text/plain,.txt')
    serverMax = 1
    expect((await getAttachmentLimits('token')).max_files_per_message).toBe(1)
  })

  it('sends one multipart file and downloads only an attached upload with a valid session', async () => {
    const { access_token: token } = await login({
      username: 'alice_1',
      password: 'correct-horse-battery',
    })
    const file = new File(['report'], 'отчёт.txt', { type: 'text/plain' })
    const { attachment } = await uploadAttachment(INITIAL_CHAT_ID, file, token)
    expect(attachment).toMatchObject({
      file_name: file.name,
      size_bytes: file.size,
      media_type: 'text/plain',
    })
    await expect(downloadAttachment(INITIAL_CHAT_ID, attachment.id, token)).rejects.toMatchObject({
      status: 404,
    })
    expect(getMockAttachments(INITIAL_CHAT_ID, aliceId, [attachment.id])).toEqual([attachment])
    markMockAttachmentsSent([attachment.id])
    expect(getMockAttachments(INITIAL_CHAT_ID, aliceId, [attachment.id])).toBeNull()
    await expect(
      downloadAttachment(INITIAL_CHAT_ID, attachment.id, 'invalid'),
    ).rejects.toMatchObject({
      status: 401,
    })
    const { blob, headers } = await downloadAttachment(INITIAL_CHAT_ID, attachment.id, token)
    expect(await blob.text()).toBe('report')
    expect(headers.get('Cache-Control')).toBe('no-store')
  })

  it('leaves multipart boundaries to fetch and handles a non-JSON proxy rejection', async () => {
    server.use(
      http.post('/chats/:chatId/attachments', async ({ request }) => {
        expect(request.headers.get('content-type')).toMatch(/^multipart\/form-data; boundary=/)
        const form = await request.formData()
        expect([...form.keys()]).toEqual(['file'])
        expect(request.headers.get('authorization')).toBe('Bearer token')
        return HttpResponse.text('Payload too big', { status: 413 })
      }),
    )
    const error = await uploadAttachment(
      INITIAL_CHAT_ID,
      new File(['1'], 'note.txt'),
      'token',
    ).catch((error: unknown) => error)
    expect(attachmentErrorMessage(error, 'upload')).toBe('Слишком большой файл.')
  })

  it('retries once with the recovered bearer, but does not refresh after scope changes', async () => {
    const refresh = vi.fn(async () => ({
      token_type: 'Bearer' as const,
      expires_in: 900 as const,
      access_token: 'fresh',
    }))
    setApiUnauthorizedHandler(refresh)
    const request = vi.fn(async (token: string) => {
      if (token !== 'fresh') throw new ApiError(401, 'unauthorized', 'Expired')
      return 'ok'
    })
    const controller = new AbortController()
    await expect(
      requestForAttachmentSession('expired', 0, controller.signal, () => true, request),
    ).resolves.toBe('ok')
    expect(request.mock.calls).toEqual([['expired'], ['fresh']])
    expect(refresh).toHaveBeenCalledTimes(1)
    let current = true
    await expect(
      requestForAttachmentSession(
        'late',
        0,
        controller.signal,
        () => current,
        async () => {
          current = false
          throw new ApiError(401, 'unauthorized', 'Expired')
        },
      ),
    ).rejects.toHaveProperty('name', 'AbortError')
    expect(refresh).toHaveBeenCalledTimes(1)
  })
})
