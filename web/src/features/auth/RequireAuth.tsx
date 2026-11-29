import { Navigate, Outlet } from 'react-router'
import { ListSkeleton } from '@/components/ListSkeleton'
import { NetworkStatusBanner } from '@/components/NetworkStatusBanner'
import { useAuth } from '@/features/auth/useAuth'

/** Закрывает маршруты без сессии; до готовности Auth показывает заглушку. */
export function RequireAuth() {
  const { isAuthenticated, isReady } = useAuth()

  if (!isReady) {
    return (
      <main
        className="flex min-h-screen items-center justify-center bg-background p-6"
        role="status"
        aria-label="Загрузка сессии"
      >
        <div className="w-full max-w-sm">
          <ListSkeleton rows={4} label="Загрузка сессии" />
        </div>
      </main>
    )
  }

  if (!isAuthenticated) {
    return <Navigate to="/login" replace />
  }

  return (
    <div className="flex h-full min-h-0 flex-col">
      <NetworkStatusBanner />
      <div className="flex min-h-0 flex-1 flex-col">
        <Outlet />
      </div>
    </div>
  )
}
