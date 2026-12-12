import { apiRequest, apiRequestBlob, type UnauthorizedHandling } from './client'

/** Максимальный размер аватара по OpenAPI (2 MiB). */
export const AVATAR_MAX_BYTES = 2_097_152

const AVATAR_CONTENT_TYPES = new Set(['image/jpeg', 'image/png'])

/** Ответ PUT /me/avatar. */
export interface AvatarUploadResponse {
  avatar_version: string
}

/** Успешная выдача GET /users/{id}/avatar. */
export interface UserAvatarResult {
  blob: Blob
  version: string | null
}

/** Клиентская проверка типа и размера до PUT (EXIF-ориентация — отдельный шаг, см. findings). */
export function validateAvatarFile(
  file: Blob,
): { ok: true } | { ok: false; code: string; message: string } {
  if (!AVATAR_CONTENT_TYPES.has(file.type)) {
    return {
      ok: false,
      code: 'unsupported_media_type',
      message: 'Нужен JPEG или PNG.',
    }
  }
  if (file.size > AVATAR_MAX_BYTES) {
    return {
      ok: false,
      code: 'payload_too_large',
      message: 'Файл слишком большой. Максимум 2 МБ.',
    }
  }
  return { ok: true }
}

/** Загружает или заменяет фото текущего пользователя (сырое тело JPEG/PNG, не multipart). */
export function putMyAvatar(file: Blob, accessToken: string): Promise<AvatarUploadResponse> {
  return apiRequest<AvatarUploadResponse>('/me/avatar', {
    method: 'PUT',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': file.type || 'application/octet-stream',
    },
    body: file,
  })
}

/** Удаляет собственное фото профиля (204; 404 avatar_not_found если фото нет). */
export function deleteMyAvatar(accessToken: string): Promise<void> {
  return apiRequest<void>('/me/avatar', {
    method: 'DELETE',
    headers: {
      Authorization: `Bearer ${accessToken}`,
    },
  })
}

/** Авторизованно скачивает фото пользователя; 404 → ApiError avatar_not_found. */
export async function getUserAvatar(
  userId: string,
  accessToken: string,
): Promise<UserAvatarResult> {
  const { blob, headers } = await apiRequestBlob(`/users/${encodeURIComponent(userId)}/avatar`, {
    method: 'GET',
    headers: {
      Authorization: `Bearer ${accessToken}`,
    },
  })

  return {
    blob,
    version: headers.get('Avatar-Version'),
  }
}

/** Credentials для login endpoint. */
export interface LoginRequest {
  username: string
  password: string
}

/** Контракт короткоживущего Bearer token; refresh token остаётся в HttpOnly cookie. */
export interface AccessTokenResponse {
  token_type: 'Bearer'
  access_token: string
  expires_in: 900
}

/** Публичные регистрационные данные, отправляемые Auth API. */
export interface RegisterRequest {
  username: string
  password: string
}

/** Публичный профиль пользователя без credentials. */
export interface User {
  id: string
  username: string
  created_at: string
  avatar_version?: string | null
}

/** Аутентифицирует пользователя и возвращает короткоживущий Bearer JWT. */
export function login(credentials: LoginRequest) {
  return apiRequest<AccessTokenResponse>('/auth/login', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(credentials),
  })
}

/** Регистрирует пользователя; ответ содержит только публичные поля профиля. */
export function register(data: RegisterRequest): Promise<User> {
  return apiRequest<User>('/auth/register', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(data),
  })
}

/** Загружает профиль владельца переданного access token. */
export function getMe(accessToken: string): Promise<User> {
  return apiRequest<User>('/me', {
    method: 'GET',
    headers: {
      Authorization: `Bearer ${accessToken}`,
    },
  })
}

/** Получает новую пару сессии через HttpOnly refresh cookie, отправляемую `apiRequest`. */
export function refresh(init?: { signal?: AbortSignal }): Promise<AccessTokenResponse> {
  return apiRequest<AccessTokenResponse>('/auth/refresh', {
    method: 'POST',
    signal: init?.signal,
  })
}

/** Отзывает refresh-сессию; успешный HTTP 204 преобразуется в `undefined`. */
export function logout(): Promise<void> {
  return apiRequest<void>('/auth/logout', {
    method: 'POST',
  })
}

/** Минимальный профиль, используемый поиском, контактами и участниками чата. */
export interface UserSummary {
  id: string
  username: string
  avatar_version?: string | null
}

/** Ответ поиска пользователей по prefix. */
export interface SearchUsersResponse {
  users: UserSummary[]
}

/** Ищет публичные профили по username prefix; URLSearchParams выполняет безопасное кодирование. */
export function searchUsers(prefix: string, accessToken: string): Promise<SearchUsersResponse> {
  const params = new URLSearchParams({ prefix })

  return apiRequest<SearchUsersResponse>(`/users/search?${params.toString()}`, {
    method: 'GET',
    headers: {
      Authorization: `Bearer ${accessToken}`,
    },
  })
}

/** Список контактов, принадлежащий текущему аутентифицированному пользователю. */
export interface ContactsResponse {
  contacts: UserSummary[]
}

/** Возвращает независимый список контактов владельца access token. */
export function getContacts(accessToken: string): Promise<ContactsResponse> {
  return apiRequest<ContactsResponse>('/contacts', {
    method: 'GET',
    headers: {
      Authorization: `Bearer ${accessToken}`,
    },
  })
}

/** Идемпотентно добавляет пользователя в контакты и ожидает пустой ответ 204. */
export function addContact(
  contactId: string,
  accessToken: string,
  unauthorizedHandling?: UnauthorizedHandling,
): Promise<void> {
  return apiRequest<void>(`/contacts/${encodeURIComponent(contactId)}`, {
    unauthorizedHandling,
    method: 'PUT',
    headers: {
      Authorization: `Bearer ${accessToken}`,
    },
  })
}

/** Идемпотентно удаляет пользователя из контактов и ожидает пустой ответ 204. */
export function removeContact(
  contactId: string,
  accessToken: string,
  unauthorizedHandling?: UnauthorizedHandling,
): Promise<void> {
  return apiRequest<void>(`/contacts/${encodeURIComponent(contactId)}`, {
    unauthorizedHandling,
    method: 'DELETE',
    headers: {
      Authorization: `Bearer ${accessToken}`,
    },
  })
}
