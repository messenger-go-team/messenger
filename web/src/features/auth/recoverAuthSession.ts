import { refresh as refreshRequest, type AccessTokenResponse } from '@/api/auth'
import { notifyApiUnauthorized } from '@/api/unauthorized'
import { getSharedRefreshCoordinator } from '@/features/auth/refreshCoordinator'

export type RecoverAuthOptions = {
  /** Эпоха координатора из AuthContext вместе с токеном, получившим 401. */
  coordinatorEpoch: number
  rejectedAccessToken: string
  /** `markUnauthorizedRequest()` до отправки исходного запроса. */
  requestMark: number
}

function sharedCoordinator() {
  return getSharedRefreshCoordinator((signal) => refreshRequest({ signal }))
}

/**
 * Refresh через общий координатор.
 * Без options используется текущая эпоха (Later). С options действует эпоха исходного токена:
 * сначала общий с AuthProvider результат для этого 401 (идущий или уже завершённый),
 * и только если Auth его не восстанавливал — свой refresh, где кэш с отклонённым JWT пропускается.
 */
export async function recoverAuthSession(
  options?: RecoverAuthOptions,
): Promise<AccessTokenResponse> {
  if (!options) return sharedCoordinator().requestRefresh()
  const shared = await notifyApiUnauthorized(options.rejectedAccessToken, options.requestMark)
  if (shared) return shared
  return sharedCoordinator().requestRefreshForEpoch(options.coordinatorEpoch, {
    rejectedAccessToken: options.rejectedAccessToken,
  })
}

/** Эпоха из общего store: вход под другим аккаунтом в соседней вкладке виден сразу. */
export function isCoordinatorEpochCurrent(coordinatorEpoch: number): boolean {
  return sharedCoordinator().getSessionEpoch() === coordinatorEpoch
}
