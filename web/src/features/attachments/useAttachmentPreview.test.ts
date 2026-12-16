import { renderHook } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ApiError } from '@/api/client'
import * as api from '@/api/attachments'
import { useAttachmentPreview } from './useAttachmentPreview'

const scope = { chatId: 'old-chat', userId: 'a', accessToken: 'access', coordinatorEpoch: null }
const resultFile = { blob: new Blob(['image']), headers: new Headers() }

afterEach(() => vi.restoreAllMocks())

describe('useAttachmentPreview', () => {
  it('uses the existing authenticated download endpoint without opening a download', async () => {
    const fetch = vi.spyOn(api, 'downloadAttachment').mockResolvedValue(resultFile)
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click')
    const { result, rerender } = renderHook(useAttachmentPreview, { initialProps: scope })
    const signal = new AbortController().signal
    expect(fetch).not.toHaveBeenCalled()
    await expect(result.current?.load('photo', signal)).resolves.toBe(resultFile.blob)
    expect(fetch).toHaveBeenLastCalledWith('old-chat', 'photo', 'access', expect.any(AbortSignal))
    expect(click).not.toHaveBeenCalled()

    rerender({ ...scope, accessToken: 'renewed' })
    await result.current?.load('photo', signal)
    expect(fetch).toHaveBeenCalledTimes(2)
    expect(fetch).toHaveBeenLastCalledWith('old-chat', 'photo', 'renewed', expect.any(AbortSignal))
  })

  it('loads only the separately scoped derivative and rejects invalid thumbnail payloads', async () => {
    const thumb = new Blob([new Uint8Array(48 * 1024)], { type: 'image/png' })
    const fetch = vi
      .spyOn(api, 'fetchAttachmentThumbnail')
      .mockResolvedValueOnce({ ...resultFile, blob: thumb })
      .mockResolvedValueOnce({ ...resultFile, blob: new Blob([thumb, 'x'], { type: 'image/png' }) })
      .mockResolvedValueOnce({ ...resultFile, blob: new Blob(['svg'], { type: 'image/svg+xml' }) })
      .mockRejectedValueOnce(new ApiError(404, 'attachment_not_found', 'No derivative'))
      .mockRejectedValueOnce(new ApiError(403, 'chat_membership_required', 'Chat access revoked'))
    const original = vi.spyOn(api, 'downloadAttachment')
    const deny = vi.fn()
    const { result } = renderHook(() => useAttachmentPreview(scope, deny))
    const signal = new AbortController().signal

    await expect(result.current?.loadThumbnail('photo', signal)).resolves.toBe(thumb)
    expect(fetch).toHaveBeenLastCalledWith('old-chat', 'photo', 'access', expect.any(AbortSignal))
    await expect(result.current?.loadThumbnail('photo', signal)).rejects.toThrow(
      'Invalid attachment thumbnail',
    )
    await expect(result.current?.loadThumbnail('photo', signal)).rejects.toThrow(
      'Invalid attachment thumbnail',
    )
    await expect(result.current?.loadThumbnail('photo', signal)).rejects.toMatchObject({
      status: 404,
    })
    expect(deny).not.toHaveBeenCalled()
    await expect(result.current?.loadThumbnail('photo', signal)).rejects.toMatchObject({
      status: 403,
    })
    expect(deny).toHaveBeenCalledOnce()
    expect(original).not.toHaveBeenCalled()
  })

  it('accepts a 10 MiB response but rejects one byte over the ceiling', async () => {
    const bytes = new Blob([new Uint8Array(10 * 1024 * 1024)])
    vi.spyOn(api, 'downloadAttachment')
      .mockResolvedValueOnce({ ...resultFile, blob: bytes })
      .mockResolvedValueOnce({ ...resultFile, blob: new Blob([bytes, 'x']) })
    const { result } = renderHook(() => useAttachmentPreview(scope))
    const signal = new AbortController().signal

    await expect(result.current?.load('photo', signal)).resolves.toBe(bytes)
    await expect(result.current?.load('photo', signal)).rejects.toThrow(
      'Attachment preview is too large',
    )
  })

  it('requests the same photo again and does not reuse bytes when History now returns 404', async () => {
    const fetch = vi
      .spyOn(api, 'downloadAttachment')
      .mockResolvedValueOnce(resultFile)
      .mockRejectedValueOnce(new ApiError(404, 'attachment_not_found', 'Attachment unavailable'))
    const deny = vi.fn()
    const { result } = renderHook(() => useAttachmentPreview(scope, deny))
    const tile = new AbortController()
    await expect(result.current?.load('photo', tile.signal)).resolves.toBe(resultFile.blob)
    tile.abort()
    await expect(result.current?.load('photo', new AbortController().signal)).rejects.toMatchObject(
      { status: 404, code: 'attachment_not_found' },
    )
    expect(fetch).toHaveBeenCalledTimes(2)
    expect(deny).not.toHaveBeenCalled()
  })

  it('cancels the request for a tile that leaves and starts a fresh request on return', async () => {
    let finish!: (value: typeof resultFile) => void
    const fetch = vi
      .spyOn(api, 'downloadAttachment')
      .mockReturnValueOnce(new Promise((resolve) => (finish = resolve)))
      .mockResolvedValueOnce(resultFile)
    const { result } = renderHook(useAttachmentPreview, { initialProps: scope })
    const tile = new AbortController()
    const first = result.current?.load('photo', tile.signal)
    tile.abort()
    expect(fetch.mock.calls[0][3]?.aborted).toBe(true)
    await expect(result.current?.load('photo', new AbortController().signal)).resolves.toBe(
      resultFile.blob,
    )
    expect(fetch).toHaveBeenCalledTimes(2)
    finish(resultFile)
    await expect(first).rejects.toMatchObject({ name: 'AbortError' })
  })

  it('notifies the chat only on a chat-wide denial, not on a missing file', async () => {
    const fetch = vi
      .spyOn(api, 'downloadAttachment')
      .mockRejectedValueOnce(new ApiError(404, 'attachment_not_found', 'File only'))
      .mockRejectedValueOnce(new ApiError(403, 'chat_membership_required', 'Chat access revoked'))
    const deny = vi.fn()
    const { result } = renderHook(() => useAttachmentPreview(scope, deny))
    const signal = new AbortController().signal
    await expect(result.current?.load('missing', signal)).rejects.toMatchObject({ status: 404 })
    expect(deny).not.toHaveBeenCalled()
    await expect(result.current?.load('denied', signal)).rejects.toMatchObject({ status: 403 })
    expect(deny).toHaveBeenCalledOnce()
    await expect(result.current?.load('another', signal)).rejects.toMatchObject({
      name: 'AbortError',
    })
    expect(fetch).toHaveBeenCalledTimes(2)
  })

  it('rejects a completed fetch from a chat which was left', async () => {
    let finish!: (value: typeof resultFile) => void
    const fetch = vi
      .spyOn(api, 'downloadAttachment')
      .mockReturnValue(new Promise((resolve) => (finish = resolve)))
    const { result, rerender } = renderHook(useAttachmentPreview, { initialProps: scope })
    const pending = result.current?.load('photo', new AbortController().signal)
    rerender({ ...scope, chatId: 'another-chat' })
    expect(fetch.mock.calls[0][3]?.aborted).toBe(true)
    finish(resultFile)
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
  })
})
