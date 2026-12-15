import { useEffect, useState } from 'react'
import { useAuth } from '@/features/auth/useAuth'
import {
  disablePush,
  enablePush,
  pushStatus,
  retryPushCleanup,
  supportsPush,
  PushCleanupPendingError,
  type PushStatus,
} from './push'

export function PushControl() {
  const { user, coordinatorEpoch, accessToken } = useAuth()
  const [state, setState] = useState<PushStatus | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const owner = user?.id
  const supported = supportsPush()
  useEffect(() => {
    if (!owner || coordinatorEpoch === null || !accessToken || !supported || busy) return
    const session = { owner, epoch: coordinatorEpoch }
    const token = accessToken
    let pending: AbortController | undefined
    function check() {
      pending?.abort()
      const request = new AbortController()
      pending = request
      // Do not block a logout or another tab behind a hung configuration request.
      const timeout = window.setTimeout(() => request.abort(), 10000)
      const show = (result: PushStatus) => {
        if (pending === request) setState(result)
      }
      void pushStatus(session, token, request.signal, show)
        .then(show)
        .catch(() => show({ config: null, active: false, manager: null }))
        .finally(() => window.clearTimeout(timeout))
    }
    let disposed = false
    function retry(event?: Event) {
      void retryPushCleanup(session, token, !!event)
        .catch(() => undefined)
        .finally(() => {
          if (!disposed) check()
        })
    }
    check()
    retry()
    window.addEventListener('focus', retry)
    window.addEventListener('online', retry)
    // Profile can open before the offline worker is activated on first install.
    navigator.serviceWorker.addEventListener('controllerchange', retry)
    return () => {
      disposed = true
      pending?.abort()
      pending = undefined
      window.removeEventListener('focus', retry)
      window.removeEventListener('online', retry)
      navigator.serviceWorker.removeEventListener('controllerchange', retry)
    }
  }, [owner, coordinatorEpoch, accessToken, supported, busy])

  if (!supported)
    return (
      <p className="text-xs leading-4 text-muted-foreground">
        Push недоступен. На iPhone и iPad добавьте Tiding на экран «Домой» и откройте с иконки.
      </p>
    )

  const active = state?.active === true
  const denied = Notification.permission === 'denied'
  const cleanupPending = !active && (state?.cleanupPending || state?.cleanupBlocksEnable)
  async function retry() {
    if (!owner || !accessToken || coordinatorEpoch === null || busy) return
    setBusy(true)
    setError('')
    try {
      await retryPushCleanup({ owner, epoch: coordinatorEpoch }, accessToken)
    } catch {
      setError('Не удалось проверить удаление. Повторите попытку.')
    } finally {
      setBusy(false)
    }
  }
  async function change() {
    if (!owner || !accessToken || coordinatorEpoch === null || !state || busy) return
    const session = { owner, epoch: coordinatorEpoch }
    setError('')
    setBusy(true)
    try {
      if (active) await disablePush(session, accessToken)
      else if (state.config?.enabled && state.manager) {
        const granted = await enablePush(
          session,
          accessToken,
          state.config.public_key,
          state.manager,
        )
        if (!granted) {
          setError('Разрешение не получено. Проверьте настройки браузера.')
          return
        }
      } else return
      setState({ ...state, active: !active })
    } catch (error) {
      if (error instanceof PushCleanupPendingError) {
        setState({ ...state, active: false, cleanupPending: true, cleanupBlocksEnable: true })
      } else {
        setError('Не удалось изменить настройку. Проверьте соединение и повторите.')
      }
    } finally {
      setBusy(false)
    }
  }
  return (
    <>
      <label className="flex min-h-11 items-center justify-between gap-3 text-sm">
        Push на этом устройстве
        <input
          type="checkbox"
          className="size-5 shrink-0 accent-teal-600"
          checked={active}
          disabled={
            busy ||
            (!active &&
              (state?.cleanupBlocksEnable || denied || !state?.config?.enabled || !state.manager))
          }
          onChange={() => void change()}
        />
      </label>
      <p role="status" className="text-xs leading-4 text-muted-foreground">
        {error ||
          (cleanupPending
            ? 'Push выключены. Удаление старой подписки ещё не завершено.'
            : denied
              ? 'Уведомления запрещены в настройках браузера.'
              : !state
                ? 'Проверяем доступность…'
                : !state.manager
                  ? 'Не удалось проверить подписку браузера.'
                  : !state.config
                    ? active
                      ? 'Серверный статус неизвестен. Push можно отключить на этом устройстве.'
                      : 'Серверный статус неизвестен. Попробуйте позже.'
                    : !state.config.enabled
                      ? 'Сервер пока не поддерживает push.'
                      : 'Звук фоновых уведомлений задаёт система.')}
      </p>
      {cleanupPending && (
        <button
          type="button"
          className="text-sm underline"
          disabled={busy}
          onClick={() => void retry()}
        >
          Повторить удаление
        </button>
      )}
    </>
  )
}
