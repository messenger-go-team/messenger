import { AppRouter } from '@/app/AppRouter'
import { NetworkStatusBanner } from '@/components/NetworkStatusBanner'
import { AuthProvider } from '@/features/auth/AuthProvider'
import { LaterRemindersProvider } from '@/features/later/LaterRemindersProvider'
import { NotificationProvider } from '@/features/notifications/NotificationProvider'
import { WsProvider } from '@/features/ws/WsProvider'
import { useKeyboardShellSync } from '@/lib/useKeyboardShellSync'

/** Корневой компонент приложения: сессия, WebSocket, Later-напоминания и маршруты. */
function App() {
  // iOS: системная «скрыть клавиатуру» иначе оставляет композер/табы на прежней высоте.
  useKeyboardShellSync()

  return (
    <AuthProvider>
      <NotificationProvider>
        <WsProvider>
          <LaterRemindersProvider>
            {/* The mobile Chats title owns the browser-offline status when visible. */}
            <div className="group/app-shell flex h-full min-h-0 flex-col">
              <NetworkStatusBanner />
              <div className="flex min-h-0 flex-1 flex-col">
                <AppRouter />
              </div>
            </div>
          </LaterRemindersProvider>
        </WsProvider>
      </NotificationProvider>
    </AuthProvider>
  )
}

export default App
