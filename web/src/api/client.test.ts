import { afterEach, expect, it, vi } from 'vitest'
import { apiRequest, apiRequestBlob } from './client'

afterEach(() => {
  vi.restoreAllMocks()
})

// HttpOnly refresh cookie должна отправляться независимо от переданного RequestInit.
it('always includes credentials in API requests', async () => {
  const fetchSpy = vi
    .spyOn(globalThis, 'fetch')
    .mockResolvedValue(new Response(null, { status: 204 }))

  await apiRequest<void>('/auth/logout', {
    method: 'POST',
    credentials: 'omit',
  })

  expect(fetchSpy).toHaveBeenCalledWith(
    expect.stringContaining('/auth/logout'),
    expect.objectContaining({
      method: 'POST',
      credentials: 'include',
    }),
  )
})

// Headers конструируется стандартным API, поэтому поддерживаются все варианты HeadersInit.
it.each<HeadersInit>([
  { Authorization: 'Bearer test' },
  new Headers({ Authorization: 'Bearer test' }),
  [['Authorization', 'Bearer test']],
])('preserves HeadersInit authorization %#', async (headers) => {
  const spy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(null, { status: 204 }))
  await expect(apiRequest<void>('/contacts/example', { headers })).resolves.toBeUndefined()
  expect(new Headers(spy.mock.calls[0]?.[1]?.headers).get('Authorization')).toBe('Bearer test')
})

// Не контрактный ответ proxy всё равно преобразуется в предсказуемый ApiError.
it('reports non-JSON API errors', async () => {
  vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('Unavailable', { status: 503 }))
  await expect(apiRequest('/me')).rejects.toMatchObject({ status: 503, code: 'unknown_error' })
})

// Сетевой сбой fetch не должен всплывать как необработанный TypeError (#47).
it('maps network failures to ApiError network_error', async () => {
  vi.spyOn(globalThis, 'fetch').mockRejectedValue(new TypeError('Failed to fetch'))
  await expect(apiRequest('/chats')).rejects.toMatchObject({
    status: 0,
    code: 'network_error',
  })
})

it('notifies unauthorized handler with Bearer token only when Authorization present', async () => {
  const { setApiUnauthorizedHandler } = await import('./unauthorized')
  const onUnauthorized = vi.fn()
  setApiUnauthorizedHandler(onUnauthorized)
  const unauthorized = new Response(JSON.stringify({ code: 'unauthorized', message: 'expired' }), {
    status: 401,
    headers: { 'Content-Type': 'application/json' },
  })
  vi.spyOn(globalThis, 'fetch').mockResolvedValue(unauthorized)

  await expect(apiRequest('/auth/login', { method: 'POST' })).rejects.toMatchObject({
    status: 401,
  })
  expect(onUnauthorized).not.toHaveBeenCalled()

  await expect(
    apiRequest('/chats', { headers: { Authorization: 'Bearer expired-token' } }),
  ).rejects.toMatchObject({ status: 401 })
  expect(onUnauthorized).toHaveBeenCalledTimes(1)
  expect(onUnauthorized).toHaveBeenCalledWith('expired-token')
  setApiUnauthorizedHandler(null)
})

it('joins a recovery for the same Bearer that finished while the request was in flight', async () => {
  const { notifyApiUnauthorized, setApiUnauthorizedHandler } = await import('./unauthorized')
  const onUnauthorized = vi.fn(async () => ({
    token_type: 'Bearer' as const,
    access_token: 'same-token',
    expires_in: 900 as const,
  }))
  setApiUnauthorizedHandler(onUnauthorized)

  try {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
      // Соседний запрос с тем же Bearer уже восстановил сессию, пока этот был в полёте.
      await notifyApiUnauthorized('same-token')
      return Response.json({ code: 'unauthorized', message: 'expired' }, { status: 401 })
    })
    await expect(
      apiRequest('/chats', { headers: { Authorization: 'Bearer same-token' } }),
    ).rejects.toMatchObject({ status: 401 })
    expect(onUnauthorized).toHaveBeenCalledTimes(1)
  } finally {
    setApiUnauthorizedHandler(null)
  }
})

it('returns a caller-owned 401 without notifying the global handler', async () => {
  const { setApiUnauthorizedHandler } = await import('./unauthorized')
  const onUnauthorized = vi.fn()
  setApiUnauthorizedHandler(onUnauthorized)

  try {
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(
        Response.json({ code: 'unauthorized', message: 'expired' }, { status: 401 }),
      )
    await expect(
      apiRequest('/chats/personal', {
        headers: { Authorization: 'Bearer expired-token' },
        unauthorizedHandling: 'caller',
      }),
    ).rejects.toMatchObject({ status: 401, code: 'unauthorized' })
    expect(onUnauthorized).not.toHaveBeenCalled()
    expect(fetchSpy.mock.calls[0]?.[1]).not.toHaveProperty('unauthorizedHandling')
  } finally {
    setApiUnauthorizedHandler(null)
  }
})

it('returns blob and headers for successful binary responses', async () => {
  const body = new Uint8Array([1, 2, 3])
  vi.spyOn(globalThis, 'fetch').mockResolvedValue(
    new Response(body, {
      status: 200,
      headers: {
        'Content-Type': 'image/png',
        'Avatar-Version': '8f4f2c3a-9ad8-4c6a-8f90-3d24b54a21a0',
      },
    }),
  )

  const result = await apiRequestBlob('/users/x/avatar', {
    headers: { Authorization: 'Bearer token' },
  })
  expect(result.headers.get('Avatar-Version')).toBe('8f4f2c3a-9ad8-4c6a-8f90-3d24b54a21a0')
  expect(await result.blob.arrayBuffer()).toEqual(body.buffer)
})

it('maps binary endpoint JSON errors to ApiError', async () => {
  vi.spyOn(globalThis, 'fetch').mockResolvedValue(
    Response.json({ code: 'avatar_not_found', message: 'missing' }, { status: 404 }),
  )
  await expect(apiRequestBlob('/users/x/avatar')).rejects.toMatchObject({
    status: 404,
    code: 'avatar_not_found',
  })
})
