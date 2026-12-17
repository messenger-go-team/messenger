import { ApiError, apiRequest, apiRequestBlob } from '@/api/client'
import { markUnauthorizedRequest } from '@/api/unauthorized'
import { isCoordinatorEpochCurrent, recoverAuthSession } from '@/features/auth/recoverAuthSession'

export interface MessageAttachment {
  id: string
  file_name: string
  media_type: string
  size_bytes: number
  has_thumbnail?: boolean
}

export interface AttachmentLimits {
  uploads_enabled: boolean
  max_files_per_message: number
  max_file_bytes: number
  max_message_bytes: number
  allowed_media_types: string[]
}

export interface AttachmentUpload {
  attachment: MessageAttachment
  expires_at: string
}

const extensions = new Map([
  ['image/jpeg', ['.jpg', '.jpeg']],
  ['image/png', ['.png']],
  ['image/webp', ['.webp']],
  ['application/pdf', ['.pdf']],
  ['text/plain', ['.txt']],
])

export function attachmentMediaType(fileName: string): string | undefined {
  const name = fileName.toLowerCase()
  for (const [type, suffixes] of extensions) {
    if (suffixes.some((suffix) => name.endsWith(suffix))) return type
  }
}

export function attachmentAcceptValue(limits: AttachmentLimits, mode: 'media' | 'file'): string {
  return limits.allowed_media_types
    .filter((type) => mode === 'file' || type.startsWith('image/'))
    .flatMap((type) => {
      const suffixes = extensions.get(type)
      return suffixes ? [type, ...suffixes] : []
    })
    .join(',')
}

export function validAttachmentFileName(name: string): boolean {
  // Match History's UTF-8 byte limit. Browser File.type alone is not authoritative.
  return (
    name.length !== 0 &&
    !Array.from(name).some((char) => {
      const cp = char.codePointAt(0) ?? 0
      return cp < 32 || (cp >= 127 && cp <= 159) || char === '/' || char === '\\'
    }) &&
    new TextEncoder().encode(name).length <= 255
  )
}

export function formatAttachmentSize(bytes: number): string {
  const format = new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 1 })
  if (bytes >= 1024 ** 3) return `${format.format(bytes / 1024 ** 3)} ГБ`
  if (bytes >= 1024 ** 2) return `${format.format(bytes / 1024 ** 2)} МБ`
  if (bytes >= 1024) return `${format.format(bytes / 1024)} КБ`
  return `${format.format(bytes)} Б`
}

function assertPositiveSafeInteger(n: unknown): n is number {
  return typeof n === 'number' && Number.isSafeInteger(n) && n > 0
}

function invalidResponse(): ApiError {
  return new ApiError(502, 'invalid_attachment_response', 'Сервер вернул неверный ответ')
}

function headers(accessToken: string): HeadersInit {
  return { Authorization: `Bearer ${accessToken}` }
}

export async function getAttachmentLimits(
  accessToken: string,
  signal?: AbortSignal,
): Promise<AttachmentLimits> {
  const limits = await apiRequest<AttachmentLimits>('/attachments/limits', {
    headers: headers(accessToken),
    signal,
    cache: 'no-store',
    unauthorizedHandling: 'caller',
  })
  if (
    !limits ||
    typeof limits.uploads_enabled !== 'boolean' ||
    !assertPositiveSafeInteger(limits.max_files_per_message) ||
    limits.max_files_per_message > 9 ||
    !assertPositiveSafeInteger(limits.max_file_bytes) ||
    !assertPositiveSafeInteger(limits.max_message_bytes) ||
    !Array.isArray(limits.allowed_media_types) ||
    !limits.allowed_media_types.length ||
    !limits.allowed_media_types.every((type) => extensions.has(type))
  ) {
    throw invalidResponse()
  }
  // The current web release accepts up to three files. A lower server limit always wins.
  return { ...limits, max_files_per_message: Math.min(3, limits.max_files_per_message) }
}

export async function uploadAttachment(
  chatId: string,
  file: File,
  accessToken: string,
  signal?: AbortSignal,
): Promise<AttachmentUpload> {
  const body = new FormData()
  body.append('file', file)
  const result = await apiRequest<AttachmentUpload>(
    `/chats/${encodeURIComponent(chatId)}/attachments`,
    {
      method: 'POST',
      body,
      headers: headers(accessToken),
      signal,
      cache: 'no-store',
      unauthorizedHandling: 'caller',
    },
  )
  const attachment = result?.attachment
  if (
    !attachment ||
    typeof attachment.id !== 'string' ||
    !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(attachment.id) ||
    typeof attachment.file_name !== 'string' ||
    !validAttachmentFileName(attachment.file_name) ||
    !extensions.has(attachment.media_type) ||
    !assertPositiveSafeInteger(attachment.size_bytes) ||
    attachment.size_bytes !== file.size ||
    (attachment.has_thumbnail !== undefined && typeof attachment.has_thumbnail !== 'boolean') ||
    typeof result.expires_at !== 'string' ||
    !Number.isFinite(Date.parse(result.expires_at))
  ) {
    throw invalidResponse()
  }
  return result
}

export function downloadAttachment(
  chatId: string,
  attachmentId: string,
  accessToken: string,
  signal?: AbortSignal,
): Promise<{ blob: Blob; headers: Headers }> {
  return apiRequestBlob(
    `/chats/${encodeURIComponent(chatId)}/attachments/${encodeURIComponent(attachmentId)}`,
    {
      headers: headers(accessToken),
      signal,
      cache: 'no-store',
      unauthorizedHandling: 'caller',
    },
  )
}

export function fetchAttachmentThumbnail(
  chatId: string,
  attachmentId: string,
  accessToken: string,
  signal?: AbortSignal,
): Promise<{ blob: Blob; headers: Headers }> {
  return apiRequestBlob(
    `/chats/${encodeURIComponent(chatId)}/attachments/${encodeURIComponent(attachmentId)}/thumbnail`,
    {
      headers: headers(accessToken),
      signal,
      cache: 'no-store',
      unauthorizedHandling: 'caller',
    },
  )
}

export interface AttachmentScope {
  chatId: string
  userId: string
  accessToken: string | null
  coordinatorEpoch: number | null
  disabled?: boolean
}

export function attachmentScopeKey({
  chatId,
  userId,
  accessToken,
  coordinatorEpoch,
  disabled,
}: AttachmentScope): string | null {
  return !disabled && accessToken && userId && chatId
    ? JSON.stringify([userId, coordinatorEpoch, chatId])
    : null
}

export async function requestForAttachmentSession<T>(
  accessToken: string,
  coordinatorEpoch: number | null,
  signal: AbortSignal,
  isCurrent: () => boolean,
  request: (token: string) => Promise<T>,
): Promise<T> {
  function assertCurrent() {
    if (
      signal.aborted ||
      !isCurrent() ||
      (coordinatorEpoch !== null && !isCoordinatorEpochCurrent(coordinatorEpoch))
    ) {
      throw new DOMException('Attachment request no longer current', 'AbortError')
    }
  }
  assertCurrent()
  const requestMark = markUnauthorizedRequest()
  let response: T
  try {
    response = await request(accessToken)
  } catch (error) {
    assertCurrent()
    if (!(error instanceof ApiError) || error.status !== 401 || coordinatorEpoch === null) {
      throw error
    }
    // Retry a rejected request once; this never repeats a successful POST.
    const refreshed = await recoverAuthSession({
      coordinatorEpoch,
      rejectedAccessToken: accessToken,
      requestMark,
    })
    assertCurrent()
    try {
      response = await request(refreshed.access_token)
    } catch (retryError) {
      assertCurrent()
      throw retryError
    }
  }
  assertCurrent()
  return response
}

/** Distinguish a missing download from a denial of access to the entire chat. */
export function isAttachmentChatDenial(error: unknown): boolean {
  return (
    error instanceof ApiError &&
    ((error.status === 403 && error.code === 'chat_membership_required') ||
      (error.status === 404 && error.code === 'not_found'))
  )
}

export function attachmentErrorMessage(
  error: unknown,
  action: 'limits' | 'upload' | 'download',
): string {
  if (error instanceof ApiError) {
    if (error.status === 401) return 'Сессия истекла. Войдите снова.'
    if (error.status === 403 || error.status === 404) {
      return action === 'download' ? 'Вложение недоступно.' : 'Нет доступа к вложениям в чате.'
    }
    if (error.code === 'network_error') return 'Нет связи. Проверьте подключение и повторите.'
    if (error.status === 413) return 'Слишком большой файл.'
    if (error.status === 415) return 'Формат файла не поддерживается.'
    if (error.status === 422) return 'Проверьте имя и содержимое файла.'
    if (error.status === 507) return 'На сервере недостаточно места.'
    if (error.code === 'attachment_upload_busy') return 'Сервер занят. Повторите чуть позже.'
    if (error.code === 'attachment_uploads_disabled') return 'Загрузка файлов временно отключена.'
  }
  if (action === 'limits') return 'Не удалось получить лимиты вложений.'
  if (action === 'download') return 'Не удалось скачать файл.'
  return 'Не удалось загрузить файл.'
}
