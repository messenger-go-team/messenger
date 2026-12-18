import { useEffect, useMemo, type ReactNode } from 'react'
import { useAuth } from '@/features/auth/useAuth'
import { retryPushCleanup, supportsPush } from './push'
import { createForegroundSounds } from './sounds'
import { usePushNavigation } from './usePushNavigation'
import { SoundContext } from './sound-context'

export function NotificationProvider({ children }: { children: ReactNode }) {
  const { user, coordinatorEpoch, accessToken } = useAuth()
  usePushNavigation()
  const owner = user?.id
  // A new login may have the same user ID. Never reuse pending playback across sessions.
  const sounds = useMemo(
    () => (owner && coordinatorEpoch !== null ? createForegroundSounds(owner) : null),
    [owner, coordinatorEpoch],
  )
  useEffect(() => sounds?.listen(), [sounds])
  useEffect(() => {
    if (!owner || coordinatorEpoch === null || !accessToken || !supportsPush()) return
    const session = { owner, epoch: coordinatorEpoch }
    const token = accessToken
    const retry = () => void retryPushCleanup(session, token, true).catch(() => undefined)
    void retryPushCleanup(session, token).catch(() => undefined)
    window.addEventListener('online', retry)
    navigator.serviceWorker.addEventListener('controllerchange', retry)
    return () => {
      window.removeEventListener('online', retry)
      navigator.serviceWorker.removeEventListener('controllerchange', retry)
    }
  }, [owner, coordinatorEpoch, accessToken])
  return <SoundContext.Provider value={sounds}>{children}</SoundContext.Provider>
}
