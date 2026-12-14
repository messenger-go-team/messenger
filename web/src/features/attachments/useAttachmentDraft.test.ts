import { act, renderHook } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import * as api from '@/api/attachments'
import { useAttachmentDraft } from './useAttachmentDraft'

const scope = { chatId: 'chat', userId: 'a', accessToken: 'access', coordinatorEpoch: null }
const limits = {
  uploads_enabled: true,
  max_files_per_message: 3,
  max_file_bytes: 10,
  max_message_bytes: 15,
  allowed_media_types: ['image/png', 'text/plain'],
}
const note = new File(['test'], 'a.txt')
const png = new File(['png'], 'b.png', { type: 'image/png' })

function uploaded(file: File, id: string, ttl = 60_000): api.AttachmentUpload {
  return {
    attachment: {
      id,
      file_name: file.name,
      media_type: api.attachmentMediaType(file.name)!,
      size_bytes: file.size,
    },
    expires_at: new Date(Date.now() + ttl).toISOString(),
  }
}

afterEach(() => vi.restoreAllMocks())

describe('useAttachmentDraft', () => {
  it('uploads only after limits are available and only when count, file and total sizes pass', async () => {
    vi.spyOn(api, 'getAttachmentLimits').mockResolvedValue(limits)
    const upload = vi.spyOn(api, 'uploadAttachment')
    const { result } = renderHook(() => useAttachmentDraft(scope))
    act(() => result.current.addFiles([note]))
    expect(result.current.files).toHaveLength(0)
    await act(() => result.current.loadLimits())
    act(() => result.current.addFiles([note, note, note, note]))
    expect(result.current.totalBytes).toBe(0)
    expect(result.current.selectionError).toContain('Лимит вложений: 3')
    expect(await result.current.prepare()).toBeNull()
    expect(upload).not.toHaveBeenCalled()
    act(() => result.current.clear())
    act(() =>
      result.current.addFiles([new File(['12345678'], 'a.txt'), new File(['12345678'], 'b.txt')]),
    )
    expect(result.current.validationError).toContain('Общий размер')
    expect(await result.current.prepare()).toBeNull()
    act(() => result.current.clear())
    act(() => result.current.addFiles([new File(['12345678901'], 'a.txt')]))
    expect(result.current.validationError).toMatch(/большой файл/)
    expect(upload).not.toHaveBeenCalled()
  })

  it('does not create previews or replace an existing valid selection for an oversized batch', async () => {
    vi.spyOn(api, 'getAttachmentLimits').mockResolvedValue({ ...limits, max_files_per_message: 1 })
    vi.spyOn(api, 'uploadAttachment').mockResolvedValue(uploaded(note, 'id-a'))
    const create = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:preview')
    const { result } = renderHook(() => useAttachmentDraft(scope))
    await act(() => result.current.loadLimits())
    act(() => result.current.addFiles([note]))
    act(() => result.current.addFiles(Array<File>(100).fill(png)))
    expect(result.current.files.map(({ file }) => file)).toEqual([note])
    expect(result.current.selectionError).toContain('Лимит вложений: 1')
    expect(result.current.validationError).toBeNull()
    expect(create).not.toHaveBeenCalled()
    await act(async () => expect((await result.current.prepare())?.[0]?.id).toBe('id-a'))
  })

  it('keeps selection order and does not upload the already ready file when one fails', async () => {
    vi.spyOn(api, 'getAttachmentLimits').mockResolvedValue(limits)
    const upload = vi
      .spyOn(api, 'uploadAttachment')
      .mockResolvedValueOnce(uploaded(note, 'id-a'))
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce(uploaded(png, 'id-b'))
    const { result } = renderHook(() => useAttachmentDraft(scope))
    await act(() => result.current.loadLimits())
    act(() => result.current.addFiles([note, png]))
    await act(async () => expect(await result.current.prepare()).toBeNull())
    expect(result.current.files.map((file) => file.status)).toEqual(['ready', 'error'])
    await act(async () =>
      expect((await result.current.prepare())?.map((file) => file.id)).toEqual(['id-a', 'id-b']),
    )
    expect(upload.mock.calls.map(([, file]) => file)).toEqual([note, png, png])
  })

  it('reuploads an expired ID before a fresh message rather than returning that ID', async () => {
    vi.spyOn(api, 'getAttachmentLimits').mockResolvedValue(limits)
    const upload = vi
      .spyOn(api, 'uploadAttachment')
      .mockResolvedValueOnce(uploaded(note, 'old', -1))
      .mockResolvedValueOnce(uploaded(note, 'new'))
    const { result } = renderHook(() => useAttachmentDraft(scope))
    await act(() => result.current.loadLimits())
    act(() => result.current.addFiles([note]))
    await act(async () => expect(await result.current.prepare()).toBeNull())
    expect(result.current.files[0]?.error).toMatch(/истёк/)
    await act(async () => expect((await result.current.prepare())?.[0]?.id).toBe('new'))
    expect(upload).toHaveBeenCalledTimes(2)
  })

  it('revokes previews, aborts the upload and ignores late completion after changing chats', async () => {
    vi.spyOn(api, 'getAttachmentLimits').mockResolvedValue(limits)
    let resolve!: (value: api.AttachmentUpload) => void
    const pending = new Promise<api.AttachmentUpload>((r) => {
      resolve = r
    })
    const upload = vi.spyOn(api, 'uploadAttachment').mockReturnValueOnce(pending)
    const create = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:preview')
    const revoke = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined)
    const { result, rerender } = renderHook(
      ({ chatId }) => useAttachmentDraft({ ...scope, chatId }),
      {
        initialProps: { chatId: 'first' },
      },
    )
    await act(() => result.current.loadLimits())
    act(() => result.current.addFiles([png]))
    expect(create).toHaveBeenCalledWith(png)
    let preparation!: ReturnType<typeof result.current.prepare>
    await act(async () => {
      preparation = result.current.prepare()
    })
    const signal = upload.mock.calls[0]?.[3]
    expect(signal?.aborted).toBe(false)
    rerender({ chatId: 'second' })
    expect(revoke).toHaveBeenCalledWith('blob:preview')
    expect(signal?.aborted).toBe(true)
    await act(async () => {
      resolve(uploaded(png, 'stale'))
      expect(await preparation).toBeNull()
    })
    expect(result.current.files).toHaveLength(0)
    expect(result.current.limits).toBeNull()
  })
})
