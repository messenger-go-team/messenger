import { markUnauthorizedRequest, notifyApiUnauthorized } from '@/api/unauthorized'

const API_BASE_URL = (import.meta.env.VITE_API_BASE_URL ?? '').replace(/\/+$/, '')

/** Типизированная ошибка HTTP API с сохранением статуса и машинного кода backend. */
export class ApiError extends Error {
  readonly status: number
  readonly code: string

  constructor(status: number, code: string, message: string) {
    super(message)

    this.name = 'ApiError'
    this.status = status
    this.code = code
  }
}

/** Сетевой сбой (offline / DNS / CORS abort) — status 0. */
export function isNetworkError(error: unknown): boolean {
  return error instanceof ApiError && error.code === 'network_error'
}

function bearerFromHeaders(headersInit: HeadersInit | undefined): string | null {
  const value = new Headers(headersInit).get('Authorization')
  if (!value) return null
  const match = /^Bearer\s+(.+)$/i.exec(value.trim())
  const token = match?.[1]?.trim()
  return token || null
}

/** В режиме caller действие само восстанавливает сессию через общий координатор. */
export type UnauthorizedHandling = 'global' | 'caller'

type ApiRequestOptions = RequestInit & { unauthorizedHandling?: UnauthorizedHandling }

/**
 * Выполняет запрос к настроенному API и преобразует контрактную ошибку в `ApiError`.
 * `credentials: include` нужен для HttpOnly refresh cookie и намеренно имеет приоритет над options.
 * Для успешного 204 возвращает `undefined`; generic `T` описывает ожидаемую схему, но не валидирует JSON runtime.
 * Сетевые сбои fetch → `ApiError(network_error)`; HTTP 401 по умолчанию уведомляет глобальный handler (#47).
 */
export async function apiRequest<T>(
  path: string,
  { unauthorizedHandling = 'global', ...options }: ApiRequestOptions = {},
): Promise<T> {
  const requestMark = markUnauthorizedRequest()
  let response: Response
  try {
    response = await fetch(`${API_BASE_URL}${path}`, {
      ...options,
      credentials: 'include',
      headers: new Headers(options.headers),
    })
  } catch (error) {
    const message =
      error instanceof Error && error.message.trim() ? error.message : 'Failed to fetch'
    throw new ApiError(0, 'network_error', message)
  }

  if (!response.ok) {
    // Только Bearer текущего запроса: login/refresh без Authorization не трогают сессию.
    const bearer =
      response.status === 401 && unauthorizedHandling === 'global'
        ? bearerFromHeaders(options.headers)
        : null
    if (bearer) {
      void notifyApiUnauthorized(bearer, requestMark)
    }

    // Ошибка может прийти без JSON (например, от proxy), поэтому сохраняем безопасный fallback.
    const errorBody: unknown = await response.json().catch(() => null)

    if (
      typeof errorBody === 'object' &&
      errorBody !== null &&
      'code' in errorBody &&
      'message' in errorBody &&
      typeof errorBody.code === 'string' &&
      typeof errorBody.message === 'string'
    ) {
      throw new ApiError(response.status, errorBody.code, errorBody.message)
    }

    throw new ApiError(response.status, 'unknown_error', `HTTP request failed: ${response.status}`)
  }

  if (response.status === 204) {
    return undefined as T
  }

  return (await response.json()) as T
}

/**
 * Как `apiRequest`, но возвращает бинарное тело и заголовки (аватары и прочие non-JSON ответы).
 * Ошибки с JSON-телом мапятся в `ApiError` так же, как у JSON-эндпоинтов.
 */
export async function apiRequestBlob(
  path: string,
  { unauthorizedHandling = 'global', ...options }: ApiRequestOptions = {},
): Promise<{ blob: Blob; headers: Headers }> {
  const requestMark = markUnauthorizedRequest()
  let response: Response
  try {
    response = await fetch(`${API_BASE_URL}${path}`, {
      ...options,
      credentials: 'include',
      headers: new Headers(options.headers),
    })
  } catch (error) {
    const message =
      error instanceof Error && error.message.trim() ? error.message : 'Failed to fetch'
    throw new ApiError(0, 'network_error', message)
  }

  if (!response.ok) {
    const bearer =
      response.status === 401 && unauthorizedHandling === 'global'
        ? bearerFromHeaders(options.headers)
        : null
    if (bearer) {
      void notifyApiUnauthorized(bearer, requestMark)
    }

    const errorBody: unknown = await response.json().catch(() => null)

    if (
      typeof errorBody === 'object' &&
      errorBody !== null &&
      'code' in errorBody &&
      'message' in errorBody &&
      typeof errorBody.code === 'string' &&
      typeof errorBody.message === 'string'
    ) {
      throw new ApiError(response.status, errorBody.code, errorBody.message)
    }

    throw new ApiError(response.status, 'unknown_error', `HTTP request failed: ${response.status}`)
  }

  return {
    blob: await response.blob(),
    headers: response.headers,
  }
}
