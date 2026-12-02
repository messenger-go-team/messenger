import { refresh as refreshRequest, type AccessTokenResponse } from '@/api/auth'
import { getSharedRefreshCoordinator } from '@/features/auth/refreshCoordinator'

/** Один refresh через общий координатор (как Later на 401). */
export function recoverAuthSession(): Promise<AccessTokenResponse> {
  return getSharedRefreshCoordinator((signal) => refreshRequest({ signal })).requestRefresh()
}
