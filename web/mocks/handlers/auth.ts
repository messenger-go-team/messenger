import { http, HttpResponse } from 'msw'
import {
  addUser,
  findUserByUsername,
  findUserById,
  createRefreshSession,
  consumeRefreshSession,
  revokeRefreshSession,
  searchUsersByPrefix,
  listContacts,
  addContact,
  removeContact,
  clearAvatar,
  getAvatar,
  setAvatar,
  toPublicUser,
  MOCK_AVATAR_MAX_BYTES,
} from '../data/auth'
import { resolveRefreshToken } from '../lib/cookies'
import { createAccessToken, verifyAccessToken } from '../lib/tokens'
import { normalizeUuid } from '../lib/validation'

const MIN_PASSWORD_LENGTH = 8

/** Проверяет корректность UTF-16 и OpenAPI `minLength` в Unicode code points. */
function isValidPassword(password: unknown): password is string {
  if (typeof password !== 'string') {
    return false
  }

  for (let index = 0; index < password.length; index += 1) {
    const codeUnit = password.charCodeAt(index)

    if (codeUnit >= 0xd800 && codeUnit <= 0xdbff) {
      const nextCodeUnit = password.charCodeAt(index + 1)

      if (!(nextCodeUnit >= 0xdc00 && nextCodeUnit <= 0xdfff)) {
        return false
      }

      index += 1
    } else if (codeUnit >= 0xdc00 && codeUnit <= 0xdfff) {
      return false
    }
  }

  return Array.from(password).length >= MIN_PASSWORD_LENGTH
}

/**
 * MSW handlers для Auth, поиска пользователей и контактов.
 * Они повторяют HTTP-контракт, а mutable state и операции над ним находятся в `mocks/data/auth`.
 */
export const authHandlers = [
  // Регистрация валидирует exact object, чтобы дополнительные поля не расходились с OpenAPI.
  http.post('/auth/register', async ({ request }) => {
    let body: unknown

    try {
      body = await request.json()
    } catch {
      return HttpResponse.json(
        { code: 'validation_error', message: 'Invalid JSON body' },
        { status: 422 },
      )
    }

    if (
      typeof body !== 'object' ||
      body === null ||
      Array.isArray(body) ||
      Object.keys(body).some((key) => key !== 'username' && key !== 'password') ||
      !('username' in body) ||
      typeof body.username !== 'string' ||
      !/^[A-Za-z0-9_]{3,32}$/.test(body.username) ||
      !('password' in body) ||
      !isValidPassword(body.password)
    ) {
      return HttpResponse.json(
        { code: 'validation_error', message: 'Invalid registration data' },
        { status: 422 },
      )
    }

    if (findUserByUsername(body.username)) {
      return HttpResponse.json(
        { code: 'username_taken', message: 'Username already exists' },
        { status: 409 },
      )
    }

    const user = {
      id: crypto.randomUUID(),
      username: body.username,
      password: body.password,
      created_at: new Date().toISOString(),
    }

    addUser(user)

    return HttpResponse.json(toPublicUser(user), { status: 201 })
  }),

  // Login выдаёт короткоживущий JWT, а refresh token оставляет в защищённой cookie.
  http.post('/auth/login', async ({ request }) => {
    let body: unknown

    try {
      body = await request.json()
    } catch {
      return HttpResponse.json(
        {
          code: 'validation_error',
          message: 'Invalid JSON body',
        },
        { status: 422 },
      )
    }

    if (
      typeof body !== 'object' ||
      body === null ||
      Array.isArray(body) ||
      Object.keys(body).some((key) => key !== 'username' && key !== 'password') ||
      !('username' in body) ||
      typeof body.username !== 'string' ||
      !/^[A-Za-z0-9_]{3,32}$/.test(body.username) ||
      !('password' in body) ||
      !isValidPassword(body.password)
    ) {
      return HttpResponse.json(
        {
          code: 'validation_error',
          message: 'Invalid username or password format',
        },
        { status: 422 },
      )
    }

    const user = findUserByUsername(body.username)

    if (!user || user.password !== body.password) {
      return HttpResponse.json(
        {
          code: 'invalid_credentials',
          message: 'Invalid credentials',
        },
        { status: 401 },
      )
    }

    const accessToken = await createAccessToken(user.id)
    const refreshToken = createRefreshSession(user.id)

    return HttpResponse.json(
      {
        token_type: 'Bearer',
        access_token: accessToken,
        expires_in: 900,
      },
      {
        status: 200,
        headers: {
          'Set-Cookie': `refresh_token=${refreshToken}; Max-Age=2592000; Path=/auth; HttpOnly; Secure; SameSite=Lax`,
        },
      },
    )
  }),

  // Refresh-сессия одноразовая: consume удаляет старую запись до выпуска новой пары token.
  http.post('/auth/refresh', async ({ request, cookies }) => {
    const refreshToken = resolveRefreshToken(cookies, request.headers.get('cookie'))

    if (!refreshToken) {
      return HttpResponse.json(
        {
          code: 'invalid_refresh_token',
          message: 'Refresh token is required',
        },
        { status: 401 },
      )
    }

    const userId = consumeRefreshSession(refreshToken)

    if (!userId) {
      return HttpResponse.json(
        {
          code: 'invalid_refresh_token',
          message: 'Invalid or expired refresh token',
        },
        { status: 401 },
      )
    }

    const user = findUserById(userId)

    if (!user) {
      return HttpResponse.json(
        {
          code: 'invalid_refresh_token',
          message: 'User not found',
        },
        { status: 401 },
      )
    }

    const accessToken = await createAccessToken(user.id)
    const newRefreshToken = createRefreshSession(user.id)

    return HttpResponse.json(
      {
        token_type: 'Bearer',
        access_token: accessToken,
        expires_in: 900,
      },
      {
        status: 200,
        headers: {
          'Set-Cookie': `refresh_token=${newRefreshToken}; Max-Age=2592000; Path=/auth; HttpOnly; Secure; SameSite=Lax`,
        },
      },
    )
  }),

  http.post('/auth/logout', ({ request, cookies }) => {
    const refreshToken = resolveRefreshToken(cookies, request.headers.get('cookie'))

    if (!refreshToken || !revokeRefreshSession(refreshToken)) {
      return HttpResponse.json(
        {
          code: 'invalid_refresh_token',
          message: 'Invalid or missing refresh token',
        },
        { status: 401 },
      )
    }

    return new HttpResponse(null, {
      status: 204,
      headers: {
        'Set-Cookie': 'refresh_token=; Max-Age=0; Path=/auth; HttpOnly; Secure; SameSite=Lax',
      },
    })
  }),

  // `/me` дополнительно проверяет, что `sub` JWT всё ещё существует в mock user store.
  http.get('/me', async ({ request }) => {
    const authorization = request.headers.get('Authorization')

    if (!authorization?.startsWith('Bearer ')) {
      return HttpResponse.json(
        {
          code: 'unauthorized',
          message: 'Authorization token is required',
        },
        { status: 401 },
      )
    }

    const token = authorization.slice('Bearer '.length)
    const userId = await verifyAccessToken(token)

    if (!userId) {
      return HttpResponse.json(
        {
          code: 'unauthorized',
          message: 'Invalid or expired access token',
        },
        { status: 401 },
      )
    }

    const user = findUserById(userId)

    if (!user) {
      return HttpResponse.json(
        {
          code: 'unauthorized',
          message: 'User not found',
        },
        { status: 401 },
      )
    }

    return HttpResponse.json(toPublicUser(user), { status: 200 })
  }),

  http.put('/me/avatar', async ({ request }) => {
    const authorization = request.headers.get('Authorization')

    if (!authorization?.startsWith('Bearer ')) {
      return HttpResponse.json(
        {
          code: 'unauthorized',
          message: 'Authorization token is required',
        },
        { status: 401 },
      )
    }

    const token = authorization.slice('Bearer '.length)
    const userId = await verifyAccessToken(token)

    if (!userId) {
      return HttpResponse.json(
        {
          code: 'unauthorized',
          message: 'Invalid or expired access token',
        },
        { status: 401 },
      )
    }

    const user = findUserById(userId)

    if (!user) {
      return HttpResponse.json(
        {
          code: 'unauthorized',
          message: 'User not found',
        },
        { status: 401 },
      )
    }

    const contentType = (request.headers.get('Content-Type') ?? '')
      .split(';')[0]
      ?.trim()
      .toLowerCase()

    if (contentType !== 'image/jpeg' && contentType !== 'image/png') {
      return HttpResponse.json(
        {
          code: 'unsupported_media_type',
          message: 'Content-Type must be image/jpeg or image/png',
        },
        { status: 415 },
      )
    }

    const bytes = await request.arrayBuffer()

    if (bytes.byteLength > MOCK_AVATAR_MAX_BYTES) {
      return HttpResponse.json(
        {
          code: 'payload_too_large',
          message: 'Avatar exceeds 2097152 bytes',
        },
        { status: 413 },
      )
    }

    if (bytes.byteLength === 0) {
      return HttpResponse.json(
        {
          code: 'validation_error',
          message: 'Avatar body is required',
        },
        { status: 422 },
      )
    }

    const avatar_version = setAvatar(user.id, bytes, contentType)

    return HttpResponse.json({ avatar_version }, { status: 200 })
  }),

  http.delete('/me/avatar', async ({ request }) => {
    const authorization = request.headers.get('Authorization')

    if (!authorization?.startsWith('Bearer ')) {
      return HttpResponse.json(
        {
          code: 'unauthorized',
          message: 'Authorization token is required',
        },
        { status: 401 },
      )
    }

    const token = authorization.slice('Bearer '.length)
    const userId = await verifyAccessToken(token)

    if (!userId) {
      return HttpResponse.json(
        {
          code: 'unauthorized',
          message: 'Invalid or expired access token',
        },
        { status: 401 },
      )
    }

    const user = findUserById(userId)

    if (!user) {
      return HttpResponse.json(
        {
          code: 'unauthorized',
          message: 'User not found',
        },
        { status: 401 },
      )
    }

    if (!clearAvatar(user.id)) {
      return HttpResponse.json(
        {
          code: 'avatar_not_found',
          message: 'User or avatar not found',
        },
        { status: 404 },
      )
    }

    return new HttpResponse(null, { status: 204 })
  }),

  http.get('/users/:userId/avatar', async ({ request, params }) => {
    const authorization = request.headers.get('Authorization')

    if (!authorization?.startsWith('Bearer ')) {
      return HttpResponse.json(
        {
          code: 'unauthorized',
          message: 'Authorization token is required',
        },
        { status: 401 },
      )
    }

    const token = authorization.slice('Bearer '.length)
    const requesterId = await verifyAccessToken(token)

    if (!requesterId || !findUserById(requesterId)) {
      return HttpResponse.json(
        {
          code: 'unauthorized',
          message: 'Invalid or expired access token',
        },
        { status: 401 },
      )
    }

    const userId = normalizeUuid(params.userId)

    if (!userId) {
      return HttpResponse.json(
        {
          code: 'validation_error',
          message: 'Invalid user ID',
        },
        { status: 422 },
      )
    }

    if (!findUserById(userId)) {
      return HttpResponse.json(
        {
          code: 'avatar_not_found',
          message: 'User or avatar not found',
        },
        { status: 404 },
      )
    }

    const avatar = getAvatar(userId)

    if (!avatar) {
      return HttpResponse.json(
        {
          code: 'avatar_not_found',
          message: 'User or avatar not found',
        },
        { status: 404 },
      )
    }

    return new HttpResponse(avatar.bytes, {
      status: 200,
      headers: {
        'Content-Type': avatar.contentType,
        'Avatar-Version': avatar.version,
        'Cache-Control': 'private, no-store',
        'X-Content-Type-Options': 'nosniff',
      },
    })
  }),

  http.get('/users/search', async ({ request }) => {
    const authorization = request.headers.get('authorization')

    if (!authorization?.startsWith('Bearer ')) {
      return HttpResponse.json(
        {
          code: 'unauthorized',
          message: 'Missing or invalid access token',
        },
        { status: 401 },
      )
    }

    const token = authorization.slice('Bearer '.length)
    const userId = await verifyAccessToken(token)

    if (!userId || !findUserById(userId)) {
      return HttpResponse.json(
        {
          code: 'unauthorized',
          message: 'Missing or invalid access token',
        },
        { status: 401 },
      )
    }

    const url = new URL(request.url)
    const prefix = url.searchParams.get('prefix')

    if (!prefix || !/^[A-Za-z0-9_]{1,32}$/.test(prefix)) {
      return HttpResponse.json(
        {
          code: 'validation_error',
          message: 'Invalid search prefix',
        },
        { status: 422 },
      )
    }

    return HttpResponse.json({
      users: searchUsersByPrefix(prefix),
    })
  }),

  http.get('/contacts', async ({ request }) => {
    const authorization = request.headers.get('authorization')

    if (!authorization?.startsWith('Bearer ')) {
      return HttpResponse.json(
        {
          code: 'unauthorized',
          message: 'Missing or invalid access token',
        },
        { status: 401 },
      )
    }

    const token = authorization.slice('Bearer '.length)
    const userId = await verifyAccessToken(token)

    if (!userId || !findUserById(userId)) {
      return HttpResponse.json(
        {
          code: 'unauthorized',
          message: 'Missing or invalid access token',
        },
        { status: 401 },
      )
    }

    return HttpResponse.json({
      contacts: listContacts(userId),
    })
  }),

  http.put('/contacts/:contactId', async ({ request, params }) => {
    const authorization = request.headers.get('authorization')

    if (!authorization?.startsWith('Bearer ')) {
      return HttpResponse.json(
        {
          code: 'unauthorized',
          message: 'Missing or invalid access token',
        },
        { status: 401 },
      )
    }

    const token = authorization.slice('Bearer '.length)
    const userId = await verifyAccessToken(token)

    if (!userId || !findUserById(userId)) {
      return HttpResponse.json(
        {
          code: 'unauthorized',
          message: 'Missing or invalid access token',
        },
        { status: 401 },
      )
    }

    const contactId = normalizeUuid(params.contactId)

    if (!contactId) {
      return HttpResponse.json(
        {
          code: 'validation_error',
          message: 'Invalid contact ID',
        },
        { status: 422 },
      )
    }

    if (contactId === userId) {
      return HttpResponse.json(
        {
          code: 'validation_error',
          message: 'Cannot add the current user as a contact',
        },
        { status: 422 },
      )
    }

    if (!findUserById(contactId)) {
      return HttpResponse.json(
        {
          code: 'not_found',
          message: 'Contact user not found',
        },
        { status: 404 },
      )
    }

    // Владельцем набора всегда является пользователь из JWT, а не параметр запроса.
    addContact(userId, contactId)

    return new HttpResponse(null, { status: 204 })
  }),
  http.delete('/contacts/:contactId', async ({ request, params }) => {
    const authorization = request.headers.get('authorization')

    if (!authorization?.startsWith('Bearer ')) {
      return HttpResponse.json(
        {
          code: 'unauthorized',
          message: 'Missing or invalid access token',
        },
        { status: 401 },
      )
    }

    const token = authorization.slice('Bearer '.length)
    const userId = await verifyAccessToken(token)

    if (!userId || !findUserById(userId)) {
      return HttpResponse.json(
        {
          code: 'unauthorized',
          message: 'Missing or invalid access token',
        },
        { status: 401 },
      )
    }

    const contactId = normalizeUuid(params.contactId)

    if (!contactId) {
      return HttpResponse.json(
        {
          code: 'validation_error',
          message: 'Invalid contact ID',
        },
        { status: 422 },
      )
    }

    // Удаление отсутствующей записи остаётся идемпотентным и возвращает тот же 204.
    removeContact(userId, contactId)

    return new HttpResponse(null, { status: 204 })
  }),
]
