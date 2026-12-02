import { afterEach, expect, it, vi } from 'vitest'
import type { AccessTokenResponse } from './auth'
import {
  markUnauthorizedRequest,
  notifyApiUnauthorized,
  setApiUnauthorizedHandler,
} from './unauthorized'

function session(accessToken: string): AccessTokenResponse {
  return { token_type: 'Bearer', access_token: accessToken, expires_in: 900 }
}

function deferred<T>() {
  let resolve: (value: T) => void = () => undefined
  let reject: (error: unknown) => void = () => undefined
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

afterEach(() => {
  setApiUnauthorizedHandler(null)
})

it('shares one in-flight recovery between concurrent 401s with the same Bearer', async () => {
  const pending = deferred<AccessTokenResponse | null>()
  const handler = vi.fn(() => pending.promise)
  setApiUnauthorizedHandler(handler)

  const first = notifyApiUnauthorized('access-1')
  const second = notifyApiUnauthorized('access-1')
  pending.resolve(session('access-2'))

  await expect(first).resolves.toMatchObject({ access_token: 'access-2' })
  await expect(second).resolves.toMatchObject({ access_token: 'access-2' })
  expect(handler).toHaveBeenCalledTimes(1)
})

it('reuses a finished recovery for a request sent before it finished', async () => {
  const handler = vi.fn(async () => session('access-1'))
  setApiUnauthorizedHandler(handler)

  const requestMark = markUnauthorizedRequest()
  await expect(notifyApiUnauthorized('access-1')).resolves.toMatchObject({
    access_token: 'access-1',
  })
  // Тело 401 прочитано после завершения refresh Auth — тот же результат, без второго refresh.
  await expect(notifyApiUnauthorized('access-1', requestMark)).resolves.toMatchObject({
    access_token: 'access-1',
  })
  expect(handler).toHaveBeenCalledTimes(1)
})

it('starts a new recovery for a 401 on a request sent after the previous one finished', async () => {
  const handler = vi.fn(async () => session('access-1'))
  setApiUnauthorizedHandler(handler)

  await notifyApiUnauthorized('access-1')
  const laterRequest = markUnauthorizedRequest()
  await notifyApiUnauthorized('access-1', laterRequest)
  expect(handler).toHaveBeenCalledTimes(2)
})

it('shares a failed recovery without an unhandled rejection on the global path', async () => {
  const failure = new Error('refresh_final_failure')
  const handler = vi.fn(async () => {
    throw failure
  })
  setApiUnauthorizedHandler(handler)
  const requestMark = markUnauthorizedRequest()

  void notifyApiUnauthorized('access-1')
  await expect(notifyApiUnauthorized('access-1', requestMark)).rejects.toBe(failure)
  expect(handler).toHaveBeenCalledTimes(1)
})

it('resolves null without a handler or for a skipped token', async () => {
  await expect(notifyApiUnauthorized('access-1')).resolves.toBeNull()
  setApiUnauthorizedHandler(() => undefined)
  await expect(notifyApiUnauthorized('access-1')).resolves.toBeNull()
  await expect(notifyApiUnauthorized('')).resolves.toBeNull()
})

it('forgets recoveries of a replaced handler', async () => {
  const first = vi.fn(async () => session('access-a'))
  setApiUnauthorizedHandler(first)
  const requestMark = markUnauthorizedRequest()
  await notifyApiUnauthorized('access-1')

  const second = vi.fn(async () => session('access-b'))
  setApiUnauthorizedHandler(second)
  await expect(notifyApiUnauthorized('access-1', requestMark)).resolves.toMatchObject({
    access_token: 'access-b',
  })
  expect(first).toHaveBeenCalledTimes(1)
  expect(second).toHaveBeenCalledTimes(1)
})
