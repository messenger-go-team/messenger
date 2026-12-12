import { Navigate, Outlet } from 'react-router'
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

  return <Outlet />
}
