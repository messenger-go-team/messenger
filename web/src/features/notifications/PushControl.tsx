import { useEffect, useState } from 'react'
import type { PushConfig } from '@/api/push'
import { useAuth } from '@/features/auth/useAuth'
import { disablePush, enablePush, pushStatus, supportsPush } from './push'

type Status = { config: PushConfig | null; active: boolean; manager: PushManager | null }
export function PushControl() {
  const { user, coordinatorEpoch, accessToken } = useAuth()
  const [state, setState] = useState<Status | null>(null)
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
      void pushStatus(session, token, request.signal)
        .catch(() => ({ config: null, active: false, manager: null }))
        .then((result) => {
          window.clearTimeout(timeout)
          if (pending === request) setState(result)
        })
    }
    check()
    window.addEventListener('focus', check)
    // Profile can open before the offline worker is activated on first install.
    navigator.serviceWorker.addEventListener('controllerchange', check)
    return () => {
      pending?.abort()
      pending = undefined
      window.removeEventListener('focus', check)
      navigator.serviceWorker.removeEventListener('controllerchange', check)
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
    } catch {
      setError('Не удалось изменить настройку. Проверьте соединение и повторите.')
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
          disabled={busy || (!active && (denied || !state?.config?.enabled || !state.manager))}
          onChange={() => void change()}
        />
      </label>
      <p role="status" className="text-xs leading-4 text-muted-foreground">
        {error ||
          (denied
            ? 'Уведомления запрещены в настройках браузера.'
            : !state
              ? 'Проверяем доступность…'
              : !state.config || !state.manager
                ? 'Не удалось проверить push. Откройте настройки ещё раз.'
                : !state.config.enabled
                  ? 'Сервер пока не поддерживает push.'
                  : 'Звук фоновых уведомлений задаёт система.')}
      </p>
    </>
  )
}
