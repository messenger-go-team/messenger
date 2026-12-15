import {
  useContext,
  useEffect,
  useMemo,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from 'react'
import { SoundContext } from '@/features/notifications/sound-context'
import { recoverAuthSession } from '@/features/auth/recoverAuthSession'
import { useAuth } from '@/features/auth/useAuth'
import { LaterReminderToast } from '@/features/later/LaterReminderToast'
import { LaterRemindersContext } from '@/features/later/later-reminders-context'
import { LaterRemindersStore } from '@/features/later/LaterRemindersStore'

interface LaterRemindersProviderProps {
  children: ReactNode
  /** Подмена восстановления сессии на 401 (тесты). */
  recoverAuth?: () => Promise<unknown>
}

/**
 * Владелец GET /later и напоминаний для авторизованной вкладки.
 * Store создаётся на `user.id`: logout или смена аккаунта останавливает прежний
 * (таймеры, ответы в полёте) и начинает с пустого состояния.
 */
export function LaterRemindersProvider({
  children,
  recoverAuth = recoverAuthSession,
}: LaterRemindersProviderProps) {
  const { accessToken, isAuthenticated, user } = useAuth()
  const ownerId = isAuthenticated ? (user?.id ?? null) : null

  const [chatReminderAnchor, setChatReminderAnchor] = useState<HTMLDivElement | null>(null)
  const sounds = useContext(SoundContext)
  const store = useMemo(() => new LaterRemindersStore(ownerId, sounds?.due), [ownerId, sounds])

  // Объявлен раньше start/tokenChanged: эффекты одного коммита идут по порядку.
  useEffect(() => {
    store.setCredentials({ accessToken, recoverAuth })
  })

  useEffect(() => {
    if (!ownerId) return
    store.start()
    return () => store.stop()
  }, [ownerId, store])

  useEffect(() => {
    if (ownerId) store.tokenChanged()
  }, [accessToken, ownerId, store])

  const snapshot = useSyncExternalStore(store.subscribe, store.getSnapshot)

  const value = useMemo(
    () => ({
      ...snapshot,
      refresh: store.refresh,
      setChatReminderAnchor,
      removeEntry: (entryId: string) => store.removeEntry(entryId),
      replaceEntry: (...args: Parameters<LaterRemindersStore['replaceEntry']>) =>
        store.replaceEntry(...args),
      dismissReminder: (entryId: string) => store.dismissReminder(entryId),
    }),
    [snapshot, store],
  )

  return (
    <LaterRemindersContext.Provider value={value}>
      {children}
      {ownerId ? <LaterReminderToast chatAnchor={chatReminderAnchor} /> : null}
    </LaterRemindersContext.Provider>
  )
}
