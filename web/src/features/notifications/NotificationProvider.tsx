import { useEffect, useMemo, type ReactNode } from 'react'
import { useAuth } from '@/features/auth/useAuth'
import { createForegroundSounds } from './sounds'
import { usePushNavigation } from './usePushNavigation'
import { SoundContext } from './sound-context'

export function NotificationProvider({ children }: { children: ReactNode }) {
  const { user, coordinatorEpoch } = useAuth()
  usePushNavigation()
  const owner = user?.id
  // A new login may have the same user ID. Never reuse pending playback across sessions.
  const sounds = useMemo(
    () => (owner && coordinatorEpoch !== null ? createForegroundSounds(owner) : null),
    [owner, coordinatorEpoch],
  )
  useEffect(() => sounds?.listen(), [sounds])
  return <SoundContext.Provider value={sounds}>{children}</SoundContext.Provider>
}
