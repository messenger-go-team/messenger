import { http, HttpResponse, delay } from 'msw'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { login, putMyAvatar } from '@/api/auth'
import {
  __avatarCacheTestGeneration,
  __avatarCacheTestReset,
  AvatarCacheClearedError,
  clearAvatarCache,
  getAvatarObjectUrl,
  invalidateAvatarCache,
} from '@/features/avatar/avatarCache'
import { server } from '../../../mocks/server'

const ALICE_ID = '00000000-0000-4000-8000-000000000001'
const PNG = new Blob([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], { type: 'image/png' })

afterEach(() => {
  __avatarCacheTestReset()
  vi.restoreAllMocks()
})

describe('avatarCache', () => {
  it('reuses the same object URL for the same user+version', async () => {
    const { access_token } = await login({
      username: 'alice_1',
      password: 'correct-horse-battery',
    })
    const { avatar_version } = await putMyAvatar(PNG, access_token)

    const first = await getAvatarObjectUrl(ALICE_ID, avatar_version, access_token)
    const second = await getAvatarObjectUrl(ALICE_ID, avatar_version, access_token)
    expect(second).toBe(first)
  })

  it('clears cached URLs on clearAvatarCache', async () => {
    const { access_token } = await login({
      username: 'alice_1',
      password: 'correct-horse-battery',
    })
    const { avatar_version } = await putMyAvatar(PNG, access_token)
    const url = await getAvatarObjectUrl(ALICE_ID, avatar_version, access_token)
    const revoke = vi.spyOn(URL, 'revokeObjectURL')

    clearAvatarCache()
    expect(revoke).toHaveBeenCalledWith(url)

    const again = await getAvatarObjectUrl(ALICE_ID, avatar_version, access_token)
    expect(again).not.toBe(url)
  })

  it('invalidates only the given user', async () => {
    const { access_token } = await login({
      username: 'alice_1',
      password: 'correct-horse-battery',
    })
    const { avatar_version } = await putMyAvatar(PNG, access_token)
    const url = await getAvatarObjectUrl(ALICE_ID, avatar_version, access_token)
    invalidateAvatarCache(ALICE_ID)
    const again = await getAvatarObjectUrl(ALICE_ID, avatar_version, access_token)
    expect(again).not.toBe(url)
  })

  it('rejects a delayed GET after clear and does not keep the late blob URL', async () => {
    const { access_token } = await login({
      username: 'alice_1',
      password: 'correct-horse-battery',
    })
    const { avatar_version } = await putMyAvatar(PNG, access_token)
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    server.use(
      http.get('/users/:userId/avatar', async () => {
        await gate
        return new HttpResponse(PNG, {
          status: 200,
          headers: {
            'Content-Type': 'image/png',
            'Avatar-Version': avatar_version,
          },
        })
      }),
    )

    const revoke = vi.spyOn(URL, 'revokeObjectURL')
    const create = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:late-avatar')
    const pending = getAvatarObjectUrl(ALICE_ID, avatar_version, access_token)
    await delay(10)
    const generationBefore = __avatarCacheTestGeneration()
    clearAvatarCache()
    expect(__avatarCacheTestGeneration()).toBeGreaterThan(generationBefore)
    release()
    await expect(pending).rejects.toBeInstanceOf(AvatarCacheClearedError)
    // Либо отсекли до createObjectURL, либо отозвали поздно созданный URL.
    if (create.mock.calls.length > 0) {
      expect(revoke).toHaveBeenCalledWith('blob:late-avatar')
    }

    create.mockRestore()
    const fresh = await getAvatarObjectUrl(ALICE_ID, avatar_version, access_token)
    expect(fresh).not.toBe('blob:late-avatar')
  })
})
