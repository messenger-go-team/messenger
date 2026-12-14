import { act, renderHook } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import * as api from '@/api/attachments'
import { useAttachmentDownload } from './useAttachmentDownload'

const scope = { chatId: 'chat', userId: 'a', accessToken: 'access', coordinatorEpoch: null }
const file = { id: 'id', file_name: 'отчёт.txt', media_type: 'text/plain', size_bytes: 6 }
const resultFile = { blob: new Blob(['report']), headers: new Headers() }

afterEach(() => vi.restoreAllMocks())

describe('useAttachmentDownload', () => {
  it('obtains a fresh authenticated blob at click and revokes its temporary URL', async () => {
    const fetch = vi.spyOn(api, 'downloadAttachment').mockResolvedValue(resultFile)
    const create = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:download')
    const revoke = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined)
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (
      this: HTMLAnchorElement,
    ) {
      expect(this.download).toBe(file.file_name)
      expect(this.getAttribute('href')).toBe('blob:download')
    })
    const { result, unmount } = renderHook(() => useAttachmentDownload(scope))
    expect(fetch).not.toHaveBeenCalled()
    await act(() => result.current.download(file))
    expect(fetch).toHaveBeenCalledWith('chat', 'id', 'access', expect.any(AbortSignal))
    expect(create).toHaveBeenCalledWith(resultFile.blob)
    expect(click).toHaveBeenCalledOnce()
    expect(result.current.downloadingIds.size).toBe(0)
    unmount()
    expect(revoke).toHaveBeenCalledWith('blob:download')
  })

  it('does not open a late blob for an attachment from another account', async () => {
    let resolve!: (value: typeof resultFile) => void
    const pending = new Promise<typeof resultFile>((r) => {
      resolve = r
    })
    const fetch = vi.spyOn(api, 'downloadAttachment').mockReturnValueOnce(pending)
    const create = vi.spyOn(URL, 'createObjectURL')
    const { result, rerender } = renderHook(
      ({ userId }) => useAttachmentDownload({ ...scope, userId }),
      {
        initialProps: { userId: 'a' },
      },
    )
    let operation!: ReturnType<typeof result.current.download>
    act(() => {
      operation = result.current.download(file)
    })
    expect(result.current.downloadingIds.has(file.id)).toBe(true)
    rerender({ userId: 'b' })
    expect(fetch.mock.calls[0]?.[3]?.aborted).toBe(true)
    await act(async () => {
      resolve(resultFile)
      await operation
    })
    expect(create).not.toHaveBeenCalled()
    expect(result.current.errors.size).toBe(0)
    expect(result.current.downloadingIds.size).toBe(0)
  })
})
