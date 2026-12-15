import { apiRequest } from './client'

export interface PushConfig {
  enabled: boolean
  public_key: string
  endpoint_hashes: string[]
}

const path = '/notifications/push'
function options(accessToken: string, signal: AbortSignal) {
  return {
    cache: 'no-store',
    redirect: 'error',
    signal,
    headers: { Authorization: `Bearer ${accessToken}` },
  } as const
}

export function getPushConfig(accessToken: string, signal: AbortSignal) {
  return apiRequest<PushConfig>(path, options(accessToken, signal))
}

export function savePushSubscription(
  accessToken: string,
  subscription: PushSubscription,
  signal: AbortSignal,
) {
  const { keys } = subscription.toJSON()
  if (!keys?.p256dh || !keys.auth) throw new Error('Missing subscription keys')
  const init = options(accessToken, signal)
  return apiRequest<void>(path, {
    ...init,
    method: 'PUT',
    unauthorizedHandling: 'caller',
    headers: { ...init.headers, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      endpoint: subscription.endpoint,
      keys: { auth: keys.auth, p256dh: keys.p256dh },
    }),
  })
}

export function removePushSubscription(accessToken: string, endpoint: string, signal: AbortSignal) {
  const init = options(accessToken, signal)
  return apiRequest<void>(path, {
    ...init,
    method: 'DELETE',
    unauthorizedHandling: 'caller',
    headers: { ...init.headers, 'Content-Type': 'application/json' },
    body: JSON.stringify({ endpoint }),
  })
}
