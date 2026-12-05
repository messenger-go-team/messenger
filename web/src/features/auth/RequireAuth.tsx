import { Navigate, Outlet } from 'react-router'
import { NetworkStatusBanner } from '@/components/NetworkStatusBanner'
import { SessionBootstrapStatus } from '@/features/auth/SessionBootstrapStatus'
import { SessionExpiredScreen } from '@/features/auth/SessionExpiredScreen'
import { hasSessionExpired } from '@/features/auth/sessionEnded'
import { useAuth } from '@/features/auth/useAuth'

/** Закрывает маршруты без сессии; до готовности Auth показывает заглушку. */
export function RequireAuth() {
  const { isAuthenticated, isReady, sessionLoadError } = useAuth()

  if (!isReady || sessionLoadError) {
    return <SessionBootstrapStatus variant="app" />
  }

  if (!isAuthenticated) {
    return hasSessionExpired() ? <SessionExpiredScreen /> : <Navigate to="/login" replace />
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
