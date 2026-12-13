import { AVATAR_MAX_BYTES, validateAvatarFile } from '@/api/auth'

/** Совпадает с серверным NormalizeAvatar: сторона и площадь до пересохранения. */
export const AVATAR_MAX_SIDE = 2048
export const AVATAR_MAX_PIXELS = 1_048_576

const PROCESS_ERROR = 'Не удалось обработать изображение.'

export interface AvatarBitmap {
  width: number
  height: number
  close?: () => void
}

export interface PrepareAvatarDeps {
  decode?: (file: Blob) => Promise<AvatarBitmap>
  encode?: (
    image: AvatarBitmap,
    size: { width: number; height: number },
    mime: 'image/jpeg' | 'image/png',
  ) => Promise<Blob>
}

export type PreparedAvatar = { ok: true; file: Blob } | { ok: false; code: string; message: string }

/** Вписывает растр в лимиты Auth, не увеличивая его. */
export function fitAvatarDimensions(
  width: number,
  height: number,
): { width: number; height: number } {
  if (!Number.isFinite(width) || !Number.isFinite(height) || width < 1 || height < 1) {
    return { width: 1, height: 1 }
  }

  const sideScale = Math.min(1, AVATAR_MAX_SIDE / Math.max(width, height))
  const pixelScale = Math.min(1, Math.sqrt(AVATAR_MAX_PIXELS / (width * height)))
  const scale = Math.min(sideScale, pixelScale)
  let nextWidth = Math.max(1, Math.floor(width * scale))
  let nextHeight = Math.max(1, Math.floor(height * scale))

  while (
    nextWidth * nextHeight > AVATAR_MAX_PIXELS ||
    nextWidth > AVATAR_MAX_SIDE ||
    nextHeight > AVATAR_MAX_SIDE
  ) {
    if (nextWidth >= nextHeight && nextWidth > 1) nextWidth -= 1
    else if (nextHeight > 1) nextHeight -= 1
    else break
  }

  return { width: nextWidth, height: nextHeight }
}

function outputMime(type: string): 'image/jpeg' | 'image/png' | null {
  if (type === 'image/jpeg' || type === 'image/jpg') return 'image/jpeg'
  if (type === 'image/png') return 'image/png'
  return null
}

/**
 * Готовит JPEG/PNG к PUT: EXIF-ориентация и уменьшение до лимитов Auth.
 * Если браузер не смог прочитать файл, маленький допустимый файл уходит как есть.
 */
export async function prepareAvatarFile(
  file: Blob,
  deps: PrepareAvatarDeps = {},
): Promise<PreparedAvatar> {
  const mime = outputMime(file.type)
  if (!mime) {
    const validation = validateAvatarFile(file)
    return validation.ok
      ? { ok: false, code: 'unsupported_media_type', message: 'Нужен JPEG или PNG.' }
      : validation
  }

  const decode = deps.decode ?? decodeOrientedBitmap
  const encode = deps.encode ?? encodeFittedBitmap

  let bitmap: AvatarBitmap
  try {
    bitmap = await decode(file)
  } catch {
    const validation = validateAvatarFile(file)
    return validation.ok ? { ok: true, file } : validation
  }

  try {
    const size = fitAvatarDimensions(bitmap.width, bitmap.height)
    const encoded = await encode(bitmap, size, mime)
    if (encoded.size > AVATAR_MAX_BYTES) {
      return {
        ok: false,
        code: 'payload_too_large',
        message: 'Файл слишком большой. Максимум 2 МБ.',
      }
    }
    return { ok: true, file: encoded.type ? encoded : new Blob([encoded], { type: mime }) }
  } catch {
    return { ok: false, code: 'validation_error', message: PROCESS_ERROR }
  } finally {
    bitmap.close?.()
  }
}

async function decodeOrientedBitmap(file: Blob): Promise<AvatarBitmap> {
  if (typeof createImageBitmap !== 'function') {
    throw new Error('createImageBitmap unavailable')
  }
  try {
    return await createImageBitmap(file, { imageOrientation: 'from-image' })
  } catch {
    return createImageBitmap(file)
  }
}

async function encodeFittedBitmap(
  image: AvatarBitmap,
  size: { width: number; height: number },
  mime: 'image/jpeg' | 'image/png',
): Promise<Blob> {
  let width = size.width
  let height = size.height
  let quality = 0.92

  for (let attempt = 0; attempt < 8; attempt += 1) {
    const blob = await renderBitmap(image, width, height, mime, quality)
    if (blob.size <= AVATAR_MAX_BYTES) return blob
    if (mime === 'image/jpeg' && quality > 0.5) {
      quality = Math.round((quality - 0.1) * 100) / 100
      continue
    }
    width = Math.max(1, Math.floor(width * 0.85))
    height = Math.max(1, Math.floor(height * 0.85))
  }

  return renderBitmap(image, width, height, mime, quality)
}

function renderBitmap(
  image: AvatarBitmap,
  width: number,
  height: number,
  mime: 'image/jpeg' | 'image/png',
  quality: number,
): Promise<Blob> {
  const canvas = document.createElement('canvas')
  canvas.width = width
  canvas.height = height
  const context = canvas.getContext('2d')
  if (!context) return Promise.reject(new Error('canvas'))
  context.drawImage(image as CanvasImageSource, 0, 0, width, height)
  return new Promise((resolve, reject) => {
    canvas.toBlob(
      (blob) => {
        if (blob) resolve(blob)
        else reject(new Error('encode'))
      },
      mime,
      quality,
    )
  })
}
