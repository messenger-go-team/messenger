import { refresh as refreshRequest, type AccessTokenResponse } from '@/api/auth'
import { getSharedRefreshCoordinator } from '@/features/auth/refreshCoordinator'

export type RecoverAuthOptions = {
  /** Эпоха координатора из AuthContext вместе с токеном, получившим 401. */
  coordinatorEpoch: number
  rejectedAccessToken: string
}

function sharedCoordinator() {
  return getSharedRefreshCoordinator((signal) => refreshRequest({ signal }))
}

/**
 * Refresh через общий координатор.
 * Без options используется текущая эпоха (Later). С options действует эпоха исходного токена.
 * Кэш с отклонённым JWT пропускается, а успешный POST может вернуть тот же JWT.
 */
export function recoverAuthSession(options?: RecoverAuthOptions): Promise<AccessTokenResponse> {
  if (!options) return sharedCoordinator().requestRefresh()
  return sharedCoordinator().requestRefreshForEpoch(options.coordinatorEpoch, {
    rejectedAccessToken: options.rejectedAccessToken,
  })
}

/** Эпоха из общего store: вход под другим аккаунтом в соседней вкладке виден сразу. */
export function isCoordinatorEpochCurrent(coordinatorEpoch: number): boolean {
  return sharedCoordinator().getSessionEpoch() === coordinatorEpoch
}
