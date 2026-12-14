import { renderHook } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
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
    expect(fetch).toHaveBeenLastCalledWith('old-chat', 'photo', 'access', signal)
    expect(click).not.toHaveBeenCalled()

    rerender({ ...scope, accessToken: 'renewed' })
    await result.current?.load('photo', signal)
    expect(fetch).toHaveBeenLastCalledWith('old-chat', 'photo', 'renewed', signal)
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
