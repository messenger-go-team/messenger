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
    expect(fetch).toHaveBeenCalledOnce()
    await result.current?.load('next-photo', signal)
    expect(fetch).toHaveBeenLastCalledWith(
      'old-chat',
      'next-photo',
      'renewed',
      expect.any(AbortSignal),
    )
  })

  it('shares an in-flight photo across visibility changes, then reuses the bounded session cache', async () => {
    let finish!: (value: typeof resultFile) => void
    const fetch = vi
      .spyOn(api, 'downloadAttachment')
      .mockReturnValueOnce(new Promise((resolve) => (finish = resolve)))
    const { result } = renderHook(useAttachmentPreview, { initialProps: scope })
    const tile = new AbortController()
    const first = result.current?.load('photo', tile.signal)
    tile.abort()
    const again = result.current?.load('photo', new AbortController().signal)
    expect(fetch).toHaveBeenCalledOnce()
    expect(fetch.mock.calls[0][3]?.aborted).toBe(false)
    finish(resultFile)
    await expect(first).resolves.toBe(resultFile.blob)
    await expect(again).resolves.toBe(resultFile.blob)
    await expect(result.current?.load('photo', new AbortController().signal)).resolves.toBe(
      resultFile.blob,
    )
    expect(fetch).toHaveBeenCalledOnce()
  })

  it('bounds cache entries and never keeps blobs across chats', async () => {
    const fetch = vi.spyOn(api, 'downloadAttachment').mockResolvedValue(resultFile)
    const { result, rerender } = renderHook(useAttachmentPreview, { initialProps: scope })
    const signal = new AbortController().signal
    for (let i = 0; i < 13; i++) await result.current?.load(String(i), signal)
    await result.current?.load('12', signal)
    expect(fetch).toHaveBeenCalledTimes(13)
    await result.current?.load('0', signal)
    expect(fetch).toHaveBeenCalledTimes(14)
    rerender({ ...scope, chatId: 'another-chat' })
    await result.current?.load('12', signal)
    expect(fetch).toHaveBeenLastCalledWith('another-chat', '12', 'access', expect.any(AbortSignal))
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
    expect(fetch.mock.calls[1][3]?.aborted).toBe(true)
    await expect(result.current?.load('another', signal)).rejects.toMatchObject({
      name: 'AbortError',
    })
    expect(fetch).toHaveBeenCalledTimes(2)
  })

  it('rejects a completed fetch from a chat which was left', async () => {
    let finish!: (value: typeof resultFile) => void
    vi.spyOn(api, 'downloadAttachment').mockReturnValue(
      new Promise((resolve) => (finish = resolve)),
    )
    const { result, rerender } = renderHook(useAttachmentPreview, { initialProps: scope })
    const pending = result.current?.load('photo', new AbortController().signal)
    rerender({ ...scope, chatId: 'another-chat' })
    finish(resultFile)
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
  })
})
