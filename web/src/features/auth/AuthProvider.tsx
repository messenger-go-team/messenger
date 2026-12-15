import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import {
  getMe,
  login as loginRequest,
  logout as logoutRequest,
  refresh as refreshRequest,
  register as registerRequest,
  type AccessTokenResponse,
  type LoginRequest,
  type RegisterRequest,
  type User,
} from '@/api/auth'
import { ApiError, isNetworkError } from '@/api/client'
import { setApiUnauthorizedHandler } from '@/api/unauthorized'
import {
  AuthFlowCancelledError,
  isLogoutSettled,
  LOGOUT_FAILED_MESSAGE,
} from '@/features/auth/authErrors'
import { AuthContext, type AuthContextValue } from '@/features/auth/auth-context'
import { readLogoutPending, writeLogoutPending } from '@/features/auth/logoutPending'
import {
  getSharedRefreshCoordinator,
  isFinalRefreshFailure,
  refreshBackoffMs,
  RefreshCancelledError,
  RefreshTimeoutError,
} from '@/features/auth/refreshCoordinator'
import { markSessionExpired } from '@/features/auth/sessionEnded'
import { releasePushSession } from '@/features/notifications/push'
import { clearAvatarCache } from '@/features/avatar/avatarCache'
import { bumpAvatarSessionEpoch } from '@/features/auth/avatarSessionEpoch'
import { loadErrorMessage } from '@/features/ui/loadErrorMessage'

/** Обновляем access-токен за минуту до истечения `expires_in`. */
const REFRESH_SKEW_MS = 60_000
/** Автоповторы bootstrap refresh/`/me` до ручного «Повторить». */
const MAX_BOOTSTRAP_TEMPORARY_ATTEMPTS = 3
const SESSION_LOAD_ERROR_FALLBACK = 'Не удалось загрузить сессию. Повторите попытку.'

interface AuthProviderProps {
  children: ReactNode
}

function isTemporaryRefreshFailure(error: unknown): boolean {
  if (error instanceof RefreshTimeoutError) return true
  if (isNetworkError(error)) return true
  if (error instanceof ApiError && error.status >= 500) return true
  if (error instanceof TypeError) return true
  return false
}

export function AuthProvider({ children }: AuthProviderProps) {
  const [accessToken, setAccessToken] = useState<string | null>(null)
  const [coordinatorEpoch, setCoordinatorEpoch] = useState<number | null>(null)
  const [user, setUser] = useState<User | null>(null)
  /** Локальное изменение фото, которое поздний /me не должен перезаписать. */
  const avatarVersionUpdateGenerationRef = useRef(0)
  const [isReady, setIsReady] = useState(false)
  const [logoutError, setLogoutError] = useState<string | null>(null)
  const [sessionLoadError, setSessionLoadError] = useState<string | null>(null)
  const refreshTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const epochRef = useRef(0)
  const queueTailRef = useRef(Promise.resolve())
  /** Локальный вход и общая эпоха принадлежащей ему refresh-cookie. */
  const cookieOwnerRef = useRef<{ epoch: number; coordinatorEpoch: number } | null>(null)
  const loginCoordinatorEpochRef = useRef<number | null>(null)
  /** Эпоха, чей профиль уже показан. Повторный /me этой эпохи cookie не отзывает. */
  const publishedEpochRef = useRef<number | null>(null)
  /** Актуальный access для сверки запоздалых 401 (без ожидания React state). */
  const accessTokenRef = useRef<string | null>(null)
  /** Пользователь, для которого ещё действительны in-flight PUT/DELETE аватара. */
  const avatarSessionUserIdRef = useRef<string | null>(null)
  /** Эпоха refresh-координатора на момент публикации сессии — для stale 401 между вкладками. */
  const publishedCoordinatorEpochRef = useRef<number | null>(null)
  /**
   * Поколение применения refresh→/me: новое поколение отменяет поздние 200/401 предыдущего токена.
   * Одно поколение разделяют параллельные пути subscribeSuccess и unauthorized-handler.
   */
  const sessionApplyGenerationRef = useRef(0)
  const inflightSessionApplyRef = useRef<{
    token: string
    generation: number
    promise: Promise<void>
  } | null>(null)
  const pendingLogoutRef = useRef(readLogoutPending())
  const bootstrapRetryRef = useRef<{ epoch: number; coordinatorEpoch: number } | null>(null)
  const acceptSessionRef = useRef<
    (
      token: string,
      expiresInSeconds: number,
      epoch: number,
      generation: number | undefined,
      expectedCoordinatorEpoch: number,
    ) => Promise<void>
  >(async () => undefined)
  const rotateSessionRef = useRef<(epoch: number) => Promise<void>>(async () => undefined)
  const coordinatorRef = useRef(getSharedRefreshCoordinator((signal) => refreshRequest({ signal })))

  const enqueue = useCallback(<T,>(task: () => Promise<T>): Promise<T> => {
    const run = queueTailRef.current.then(task, task)
    queueTailRef.current = run.then(
      () => undefined,
      () => undefined,
    )
    return run
  }, [])

  const clearRefreshTimer = useCallback(() => {
    if (refreshTimerRef.current !== null) {
      clearTimeout(refreshTimerRef.current)
      refreshTimerRef.current = null
    }
  }, [])

  const clearSession = useCallback(() => {
    clearRefreshTimer()
    releasePushSession(
      avatarSessionUserIdRef.current,
      publishedCoordinatorEpochRef.current,
      accessTokenRef.current,
    )
    accessTokenRef.current = null
    publishedCoordinatorEpochRef.current = null
    bootstrapRetryRef.current = null
    setSessionLoadError(null)
    setCoordinatorEpoch(null)
    if (avatarSessionUserIdRef.current !== null) {
      avatarSessionUserIdRef.current = null
      bumpAvatarSessionEpoch()
    }
    setAccessToken(null)
    setUser(null)
    clearAvatarCache()
  }, [clearRefreshTimer])

  const updateUser = useCallback((partial: Partial<User>, options?: { expectUserId?: string }) => {
    if (
      Object.prototype.hasOwnProperty.call(partial, 'avatar_version') &&
      (!options?.expectUserId || avatarSessionUserIdRef.current === options.expectUserId)
    ) {
      avatarVersionUpdateGenerationRef.current += 1
    }
    setUser((current) => {
      if (!current) return current
      if (options?.expectUserId && current.id !== options.expectUserId) return current
      return { ...current, ...partial }
    })
  }, [])

  /** Инвалидация с другой вкладки / final failure: гасим bootstrap и in-flight acceptSession. */
  const invalidateLocalAuth = useCallback(
    (nextEpochHint?: number) => {
      if (typeof nextEpochHint === 'number' && nextEpochHint > epochRef.current) {
        epochRef.current = nextEpochHint
      } else {
        epochRef.current += 1
      }
      cookieOwnerRef.current = null
      publishedEpochRef.current = null
      sessionApplyGenerationRef.current += 1
      inflightSessionApplyRef.current = null
      clearSession()
      // Bootstrap мог зависнуть на «Повторить» (isReady=false) — завершаем без сессии.
      setIsReady(true)
    },
    [clearSession],
  )

  const updateLogoutPending = useCallback((coordinatorEpoch: number | null) => {
    pendingLogoutRef.current = coordinatorEpoch
    writeLogoutPending(coordinatorEpoch)
  }, [])

  const clearOwnedLogoutPending = useCallback((coordinatorEpoch: number) => {
    if (pendingLogoutRef.current !== coordinatorEpoch) return
    pendingLogoutRef.current = null
    if (readLogoutPending() === coordinatorEpoch) writeLogoutPending(null)
  }, [])

  /** Вызывается под общим auth lock. */
  const settleLogout = useCallback(
    async (coordinatorEpoch: number): Promise<void> => {
      updateLogoutPending(coordinatorEpoch)

      let cleared = true
      try {
        await logoutRequest()
      } catch (error) {
        cleared = isLogoutSettled(error)
      }

      if (cleared) clearOwnedLogoutPending(coordinatorEpoch)
      setLogoutError(cleared ? null : LOGOUT_FAILED_MESSAGE)
    },
    [clearOwnedLogoutPending, updateLogoutPending],
  )

  const clearObsoleteLogout = useCallback(
    (coordinatorEpoch: number) => {
      clearOwnedLogoutPending(coordinatorEpoch)
      setLogoutError(null)
    },
    [clearOwnedLogoutPending],
  )

  const settlePendingLogout = useCallback(
    async (coordinatorEpoch: number) => {
      const coordinator = coordinatorRef.current
      await coordinator.withCurrentSession(coordinatorEpoch, async () => {
        if (pendingLogoutRef.current === coordinatorEpoch) await settleLogout(coordinatorEpoch)
      })
      if (coordinator.getSessionEpoch() !== coordinatorEpoch) clearObsoleteLogout(coordinatorEpoch)
    },
    [clearObsoleteLogout, settleLogout],
  )

  const abandonOwnedCookie = useCallback(
    (epoch: number): Promise<void> => {
      const owner = cookieOwnerRef.current
      if (owner?.epoch !== epoch || publishedEpochRef.current === epoch) return Promise.resolve()
      cookieOwnerRef.current = null
      clearSession()
      if (coordinatorRef.current.getSessionEpoch() !== owner.coordinatorEpoch) {
        clearObsoleteLogout(owner.coordinatorEpoch)
        return Promise.resolve()
      }
      updateLogoutPending(owner.coordinatorEpoch)
      return enqueue(() => settlePendingLogout(owner.coordinatorEpoch))
    },
    [clearObsoleteLogout, clearSession, enqueue, settlePendingLogout, updateLogoutPending],
  )

  const acceptSession = useCallback(
    async (
      token: string,
      expiresInSeconds: number,
      epoch: number,
      generation: number | undefined,
      expectedCoordinatorEpoch: number,
    ) => {
      const isCurrentApply = () =>
        epochRef.current === epoch &&
        (generation === undefined || sessionApplyGenerationRef.current === generation)

      if (!isCurrentApply()) return
      if (coordinatorRef.current.getSessionEpoch() !== expectedCoordinatorEpoch) {
        await abandonOwnedCookie(epoch)
        throw new RefreshCancelledError('stale_session_epoch')
      }

      const avatarVersionUpdateGeneration = avatarVersionUpdateGenerationRef.current
      let profile: User
      try {
        profile = await getMe(token)
      } catch (error) {
        await abandonOwnedCookie(epoch)
        // Поздний отказ устаревшего токена не должен ронять уже восстановленную сессию.
        if (!isCurrentApply()) return
        throw error
      }
      if (!isCurrentApply()) {
        await abandonOwnedCookie(epoch)
        return
      }

      // После /me: sync+сверка общей эпохи (иначе профиль A сохранится с эпохой B).
      const coordinatorEpoch = coordinatorRef.current.getSessionEpoch()
      if (coordinatorEpoch !== expectedCoordinatorEpoch) {
        await abandonOwnedCookie(epoch)
        if (!isCurrentApply()) return
        throw new RefreshCancelledError('stale_session_epoch')
      }

      publishedEpochRef.current = epoch
      publishedCoordinatorEpochRef.current = expectedCoordinatorEpoch
      setCoordinatorEpoch(expectedCoordinatorEpoch)
      updateLogoutPending(null)
      setLogoutError(null)
      accessTokenRef.current = token
      // Ротация токена того же пользователя не сбрасывает удачную загрузку фото.
      if (avatarSessionUserIdRef.current !== profile.id) {
        avatarSessionUserIdRef.current = profile.id
        bumpAvatarSessionEpoch()
      }
      setAccessToken(token)
      setUser((current) => {
        if (
          current?.id !== profile.id ||
          avatarVersionUpdateGenerationRef.current === avatarVersionUpdateGeneration
        ) {
          return profile
        }
        return { ...profile, avatar_version: current.avatar_version }
      })
      clearRefreshTimer()
      const delayMs = Math.max(expiresInSeconds * 1000 - REFRESH_SKEW_MS, 5_000)
      refreshTimerRef.current = setTimeout(() => {
        void rotateSessionRef.current(epoch)
      }, delayMs)
    },
    [abandonOwnedCookie, clearRefreshTimer, updateLogoutPending],
  )

  const rotateSession = useCallback(
    async (epoch: number, attempt = 0) => {
      try {
        await enqueue(async () => {
          if (epochRef.current !== epoch) return
          const expectedCoordinatorEpoch = publishedCoordinatorEpochRef.current
          if (expectedCoordinatorEpoch === null) return
          const coordinator = coordinatorRef.current
          if (coordinator.getSessionEpoch() !== expectedCoordinatorEpoch) {
            invalidateLocalAuth(coordinator.getSessionEpoch())
            return
          }
          // Как 401: не sync на эпоху B из store — иначе плановый refresh ротирует cookie B.
          await coordinator.requestRefreshForEpoch(expectedCoordinatorEpoch)
        })
      } catch (error) {
        if (error instanceof RefreshCancelledError) {
          if (epochRef.current === epoch) {
            invalidateLocalAuth(coordinatorRef.current.getSessionEpoch())
          }
          return
        }
        if (isFinalRefreshFailure(error)) {
          if (epochRef.current === epoch) clearSession()
          return
        }
        if (epochRef.current !== epoch) return
        clearRefreshTimer()
        refreshTimerRef.current = setTimeout(() => {
          void rotateSession(epoch, attempt + 1)
        }, refreshBackoffMs(attempt))
      }
    },
    [clearRefreshTimer, clearSession, enqueue, invalidateLocalAuth],
  )

  useEffect(() => {
    acceptSessionRef.current = acceptSession
    rotateSessionRef.current = async (epoch: number) => {
      await rotateSession(epoch, 0)
    }
  }, [acceptSession, rotateSession])

  useEffect(() => {
    const coordinator = coordinatorRef.current

    /**
     * Один refresh → одно поколение /me (subscribeSuccess и 401-handler дедупятся по token).
     * Поздние ответы предыдущего поколения игнорируются.
     */
    const startPublishedSessionApply = (
      session: AccessTokenResponse,
      epoch: number,
      expectedCoordinatorEpoch: number,
    ): Promise<void> => {
      const token = session.access_token
      const inflight = inflightSessionApplyRef.current
      if (inflight?.token === token) return inflight.promise

      const generation = ++sessionApplyGenerationRef.current
      const promise = (async () => {
        let attempt = 0
        for (;;) {
          if (epochRef.current !== epoch || sessionApplyGenerationRef.current !== generation) {
            return
          }
          try {
            await acceptSessionRef.current(
              token,
              session.expires_in,
              epoch,
              generation,
              expectedCoordinatorEpoch,
            )
            return
          } catch (error) {
            if (epochRef.current !== epoch || sessionApplyGenerationRef.current !== generation) {
              return
            }
            if (error instanceof RefreshCancelledError) {
              invalidateLocalAuth(coordinator.getSessionEpoch())
              return
            }
            if (isTemporaryRefreshFailure(error)) {
              await new Promise<void>((resolve) => {
                window.setTimeout(resolve, refreshBackoffMs(attempt))
              })
              attempt += 1
              continue
            }
            if (publishedEpochRef.current !== null) markSessionExpired()
            invalidateLocalAuth()
            return
          }
        }
      })()

      inflightSessionApplyRef.current = { token, generation, promise }
      void promise.finally(() => {
        if (inflightSessionApplyRef.current?.promise === promise) {
          inflightSessionApplyRef.current = null
        }
      })
      return promise
    }

    const unsubscribeSuccess = coordinator.subscribeSuccess((session) => {
      if (publishedEpochRef.current === null) return
      const expectedCoordinatorEpoch = publishedCoordinatorEpochRef.current
      if (
        expectedCoordinatorEpoch === null ||
        coordinator.getSessionEpoch() !== expectedCoordinatorEpoch
      ) {
        invalidateLocalAuth(coordinator.getSessionEpoch())
        return
      }
      void startPublishedSessionApply(session, epochRef.current, expectedCoordinatorEpoch).catch(
        () => undefined,
      )
    })
    const unsubscribeInvalidated = coordinator.subscribeInvalidated((sessionEpoch) => {
      // logout / account_switch соседней вкладки — не «сессия истекла».
      invalidateLocalAuth(sessionEpoch)
    })
    const unsubscribeFinal = coordinator.subscribeFinalFailure((_status, sessionEpoch) => {
      if (publishedEpochRef.current !== null) markSessionExpired()
      invalidateLocalAuth(sessionEpoch)
    })

    // 401: Bearer + эпоху координатора исходной сессии (иначе ротация cookie B во вкладке A).
    // Результат делят все, кто получил 401 с этим Bearer (bridge дедуплицирует по токену).
    setApiUnauthorizedHandler(async (requestToken) => {
      if (accessTokenRef.current !== requestToken) return null
      const expectedCoordinatorEpoch = publishedCoordinatorEpochRef.current
      if (expectedCoordinatorEpoch === null) return null
      const requestEpoch = epochRef.current
      if (coordinator.getSessionEpoch() !== expectedCoordinatorEpoch) {
        invalidateLocalAuth(coordinator.getSessionEpoch())
        return null
      }
      let session: AccessTokenResponse
      try {
        session = await coordinator.requestRefreshForEpoch(expectedCoordinatorEpoch, {
          rejectedAccessToken: requestToken,
        })
      } catch (error) {
        if (error instanceof RefreshCancelledError && epochRef.current === requestEpoch) {
          invalidateLocalAuth(coordinator.getSessionEpoch())
        }
        // finalFailure уже чистит сессию через подписки
        throw error
      }
      if (
        publishedEpochRef.current !== null &&
        accessTokenRef.current === requestToken &&
        publishedCoordinatorEpochRef.current === expectedCoordinatorEpoch
      ) {
        void startPublishedSessionApply(session, epochRef.current, expectedCoordinatorEpoch).catch(
          () => undefined,
        )
      }
      return session
    })

    return () => {
      unsubscribeSuccess()
      unsubscribeInvalidated()
      unsubscribeFinal()
      setApiUnauthorizedHandler(null)
    }
  }, [invalidateLocalAuth])

  const deferBootstrapRetry = useCallback(
    (error: unknown, epoch: number, coordinatorEpoch: number) => {
      bootstrapRetryRef.current = { epoch, coordinatorEpoch }
      setSessionLoadError(loadErrorMessage(error, SESSION_LOAD_ERROR_FALLBACK))
    },
    [],
  )

  const applyBootstrapSession = useCallback(
    async (session: AccessTokenResponse, epoch: number, coordinatorEpoch: number) => {
      for (let attempt = 0; epochRef.current === epoch; attempt += 1) {
        try {
          await acceptSessionRef.current(
            session.access_token,
            session.expires_in,
            epoch,
            undefined,
            coordinatorEpoch,
          )
          return
        } catch (error) {
          if (epochRef.current !== epoch) return
          if (
            coordinatorRef.current.getSessionEpoch() !== coordinatorEpoch ||
            !isTemporaryRefreshFailure(error)
          ) {
            clearSession()
            return
          }
          if (attempt + 1 >= MAX_BOOTSTRAP_TEMPORARY_ATTEMPTS) {
            deferBootstrapRetry(error, epoch, coordinatorEpoch)
            return
          }
          await new Promise<void>((resolve) => {
            window.setTimeout(resolve, refreshBackoffMs(attempt))
          })
        }
      }
    },
    [clearSession, deferBootstrapRetry],
  )

  const retrySessionLoad = useCallback(async () => {
    const retry = bootstrapRetryRef.current
    if (!retry) return
    bootstrapRetryRef.current = null
    setSessionLoadError(null)
    const { epoch, coordinatorEpoch } = retry
    if (epochRef.current !== epoch) return

    const coordinator = coordinatorRef.current
    try {
      // Даже после ошибки /me старый access мог истечь.
      const session = await coordinator.requestRefreshForEpoch(coordinatorEpoch, { force: true })
      await applyBootstrapSession(session, epoch, coordinatorEpoch)
    } catch (error) {
      if (epochRef.current !== epoch) return
      if (coordinator.getSessionEpoch() === coordinatorEpoch && isTemporaryRefreshFailure(error)) {
        deferBootstrapRetry(error, epoch, coordinatorEpoch)
      } else {
        clearSession()
      }
    } finally {
      if (epochRef.current === epoch && !bootstrapRetryRef.current) setIsReady(true)
    }
  }, [applyBootstrapSession, clearSession, deferBootstrapRetry])

  useEffect(() => {
    let cancelled = false
    const epoch = epochRef.current
    const coordinator = coordinatorRef.current
    const coordinatorEpoch = coordinator.getSessionEpoch()
    const pendingLogoutAtMount = pendingLogoutRef.current
    // StrictMode делит начальный refresh между эффектами. Эпоха фиксируется до запроса.
    const initialRefresh =
      pendingLogoutAtMount === null ? coordinator.requestRefreshForEpoch(coordinatorEpoch) : null
    void initialRefresh?.catch(() => undefined)

    const boot = enqueue(async () => {
      if (!initialRefresh) {
        if (typeof pendingLogoutAtMount === 'number') {
          await settlePendingLogout(pendingLogoutAtMount)
        }
        // У старой отметки '1' нет эпохи. Оставляем вкладку без авторизации.
        return null
      }

      let pending: Promise<AccessTokenResponse> | null = initialRefresh
      for (let attempt = 0; !cancelled && epochRef.current === epoch; attempt += 1) {
        try {
          return await (pending ?? coordinator.requestRefreshForEpoch(coordinatorEpoch))
        } catch (error) {
          pending = null
          if (cancelled || epochRef.current !== epoch) return null
          if (
            coordinator.getSessionEpoch() !== coordinatorEpoch ||
            !isTemporaryRefreshFailure(error)
          ) {
            return null
          }
          if (attempt + 1 >= MAX_BOOTSTRAP_TEMPORARY_ATTEMPTS) {
            deferBootstrapRetry(error, epoch, coordinatorEpoch)
            return null
          }
          await new Promise<void>((resolve) => {
            window.setTimeout(resolve, refreshBackoffMs(attempt))
          })
        }
      }
      return null
    })

    void boot
      .then(async (session) => {
        if (session && !cancelled && epochRef.current === epoch) {
          await applyBootstrapSession(session, epoch, coordinatorEpoch)
        }
      })
      .finally(() => {
        if (!cancelled && !bootstrapRetryRef.current) setIsReady(true)
      })

    return () => {
      cancelled = true
      clearRefreshTimer()
    }
  }, [applyBootstrapSession, clearRefreshTimer, deferBootstrapRetry, enqueue, settlePendingLogout])

  const authenticate = useCallback(
    async (credentials: LoginRequest, registerAccount: boolean) => {
      const previousOwner = cookieOwnerRef.current
      const epoch = ++epochRef.current
      sessionApplyGenerationRef.current += 1
      inflightSessionApplyRef.current = null
      bootstrapRetryRef.current = null
      setSessionLoadError(null)
      clearRefreshTimer()
      const coordinator = coordinatorRef.current
      const shouldAbandon =
        previousOwner !== null && publishedEpochRef.current !== previousOwner.epoch
      if (shouldAbandon) {
        // Отметка нужна до await, чтобы reload не восстановил отменённый вход.
        if (coordinator.getSessionEpoch() === previousOwner.coordinatorEpoch) {
          updateLogoutPending(previousOwner.coordinatorEpoch)
        }
        clearSession()
      }

      const { session, coordinatorEpoch } = await enqueue(async () => {
        if (epochRef.current !== epoch) throw new AuthFlowCancelledError()
        return coordinator.withSessionChange('account_switch', async (lockEpoch, previousEpoch) => {
          loginCoordinatorEpochRef.current = lockEpoch
          try {
            const pending = pendingLogoutRef.current
            if (pending === previousEpoch) updateLogoutPending(lockEpoch)
            if (shouldAbandon) {
              if (cookieOwnerRef.current === previousOwner) cookieOwnerRef.current = null
              if (previousOwner.coordinatorEpoch === previousEpoch) await settleLogout(lockEpoch)
            }
            if (epochRef.current !== epoch) throw new AuthFlowCancelledError()
            if (registerAccount) {
              await registerRequest(credentials)
              if (epochRef.current !== epoch) throw new AuthFlowCancelledError()
            }
            const next = await loginRequest(credentials)
            if (epochRef.current !== epoch) {
              // Если пользователь уже начал logout, запрос отправит очередь в этой же эпохе.
              if (pendingLogoutRef.current !== lockEpoch) await settleLogout(lockEpoch)
              throw new AuthFlowCancelledError()
            }
            cookieOwnerRef.current = { epoch, coordinatorEpoch: lockEpoch }
            updateLogoutPending(null)
            return { session: next, coordinatorEpoch: lockEpoch }
          } finally {
            loginCoordinatorEpochRef.current = null
          }
        })
      })
      await acceptSession(
        session.access_token,
        session.expires_in,
        epoch,
        undefined,
        coordinatorEpoch,
      )
      if (epochRef.current !== epoch) throw new AuthFlowCancelledError()
    },
    [acceptSession, clearRefreshTimer, clearSession, enqueue, settleLogout, updateLogoutPending],
  )

  const login = useCallback(
    (credentials: LoginRequest) => authenticate(credentials, false),
    [authenticate],
  )
  const register = useCallback((data: RegisterRequest) => authenticate(data, true), [authenticate])

  const logout = useCallback(async () => {
    const coordinator = coordinatorRef.current
    const pending = pendingLogoutRef.current
    // Два клика старой кнопки могут прийти до обновления её состояния.
    if (logoutError !== null && pending === null) return
    const coordinatorEpoch =
      typeof pending === 'number'
        ? pending
        : (loginCoordinatorEpochRef.current ??
          cookieOwnerRef.current?.coordinatorEpoch ??
          publishedCoordinatorEpochRef.current ??
          coordinator.getSessionEpoch())
    invalidateLocalAuth()
    if (pending === 'legacy' || coordinator.getSessionEpoch() !== coordinatorEpoch) {
      clearObsoleteLogout(coordinatorEpoch)
      return
    }
    updateLogoutPending(coordinatorEpoch)
    await enqueue(async () => {
      try {
        await coordinator.withSessionChange('logout', settleLogout, coordinatorEpoch)
      } catch (error) {
        if (!(error instanceof RefreshCancelledError)) throw error
        clearObsoleteLogout(coordinatorEpoch)
      }
    })
  }, [
    clearObsoleteLogout,
    enqueue,
    invalidateLocalAuth,
    logoutError,
    settleLogout,
    updateLogoutPending,
  ])

  const value = useMemo<AuthContextValue>(
    () => ({
      user,
      accessToken,
      isReady,
      isAuthenticated: Boolean(accessToken && user),
      logoutError,
      sessionLoadError,
      coordinatorEpoch,
      retrySessionLoad,
      login,
      register,
      logout,
      updateUser,
    }),
    [
      user,
      accessToken,
      isReady,
      logoutError,
      sessionLoadError,
      coordinatorEpoch,
      retrySessionLoad,
      login,
      register,
      logout,
      updateUser,
    ],
  )

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>
}
