import { describe, expect, it, vi } from 'vitest'
import { AVATAR_MAX_BYTES } from '@/api/auth'
import {
  AVATAR_MAX_PIXELS,
  AVATAR_MAX_SIDE,
  fitAvatarDimensions,
  prepareAvatarFile,
  type AvatarBitmap,
} from '@/features/avatar/prepareAvatar'

function bitmap(width: number, height: number): AvatarBitmap {
  return { width, height, close: vi.fn() }
}

describe('fitAvatarDimensions', () => {
  it.each([
    [4032, 3024],
    [3024, 4032],
    [4000, 3000],
    [2048, 2048],
    [1920, 1080],
    [1280, 720],
    [100, 100],
  ])('fits %i×%i into the Auth limits', (width, height) => {
    const fitted = fitAvatarDimensions(width, height)
    expect(fitted.width).toBeGreaterThan(0)
    expect(fitted.height).toBeGreaterThan(0)
    expect(fitted.width).toBeLessThanOrEqual(AVATAR_MAX_SIDE)
    expect(fitted.height).toBeLessThanOrEqual(AVATAR_MAX_SIDE)
    expect(fitted.width * fitted.height).toBeLessThanOrEqual(AVATAR_MAX_PIXELS)
    expect(fitted.width).toBeLessThanOrEqual(width)
    expect(fitted.height).toBeLessThanOrEqual(height)
  })

  it('keeps a small image unchanged', () => {
    expect(fitAvatarDimensions(120, 80)).toEqual({ width: 120, height: 80 })
  })
})

describe('prepareAvatarFile', () => {
  it('rejects a non-image before decoding', async () => {
    const decode = vi.fn()
    const result = await prepareAvatarFile(new Blob([new Uint8Array([1])], { type: 'image/gif' }), {
      decode,
    })
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.message).toBe('Нужен JPEG или PNG.')
    expect(decode).not.toHaveBeenCalled()
  })

  it('downscales a phone-sized JPEG and asks the browser to apply EXIF orientation', async () => {
    const source = bitmap(4032, 3024)
    const encode = vi.fn(async () => new Blob([new Uint8Array(32)], { type: 'image/jpeg' }))
    const createImageBitmap = vi.fn(async () => source)
    vi.stubGlobal('createImageBitmap', createImageBitmap)

    const file = new File([new Uint8Array([0xff, 0xd8, 0xff])], 'phone.jpg', {
      type: 'image/jpeg',
    })
    try {
      const prepared = await prepareAvatarFile(file, { encode })

      expect(createImageBitmap).toHaveBeenCalledWith(file, { imageOrientation: 'from-image' })
      expect(prepared.ok).toBe(true)
      if (prepared.ok) expect(prepared.file.type).toBe('image/jpeg')
      expect(encode).toHaveBeenCalledWith(source, fitAvatarDimensions(4032, 3024), 'image/jpeg')
      expect(fitAvatarDimensions(4032, 3024)).not.toEqual({ width: 4032, height: 3024 })
      expect(source.close).toHaveBeenCalled()
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('uses the oriented bitmap size for a portrait EXIF photo', async () => {
    const source = bitmap(3024, 4032)
    const encode = vi.fn(
      async (
        image: AvatarBitmap,
        size: { width: number; height: number },
        mime: 'image/jpeg' | 'image/png',
      ) => {
        expect(image).toBe(source)
        expect(size).toEqual(fitAvatarDimensions(3024, 4032))
        expect(mime).toBe('image/jpeg')
        return new Blob([new Uint8Array(16)], { type: 'image/jpeg' })
      },
    )
    const prepared = await prepareAvatarFile(
      new Blob([new Uint8Array([0xff, 0xd8])], { type: 'image/jpeg' }),
      { decode: async () => source, encode },
    )
    expect(prepared.ok).toBe(true)
    expect(encode).toHaveBeenCalledOnce()
  })

  it('refuses an encoded image that is still over 2 MiB', async () => {
    const result = await prepareAvatarFile(new Blob([new Uint8Array([1])], { type: 'image/png' }), {
      decode: async () => bitmap(800, 600),
      encode: async () => new Blob([new Uint8Array(AVATAR_MAX_BYTES + 1)], { type: 'image/png' }),
    })
    expect(result).toMatchObject({
      ok: false,
      code: 'payload_too_large',
    })
  })

  it('does not upload the original file when decoding fails', async () => {
    const file = new Blob([new Uint8Array([0xff, 0xd8, 0xff])], { type: 'image/jpeg' })
    const result = await prepareAvatarFile(file, {
      decode: async () => {
        throw new Error('decode')
      },
    })
    expect(result).toEqual({
      ok: false,
      code: 'validation_error',
      message: 'Не удалось обработать изображение.',
    })
  })
})
