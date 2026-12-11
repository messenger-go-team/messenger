import { useEffect, useState } from 'react'
import { connectionStatusLabel } from '@/features/chats/connectionStatus'
import { useWs } from '@/features/ws/useWs'
import type { TransportState } from '@/ws'

function readOnline(): boolean {
  return typeof navigator === 'undefined' ? true : navigator.onLine
}

/** Баннер только при реальном сбое, не на штатном connecting/idle. */
function disruptionLabel(transport: TransportState, online: boolean): string | null {
  if (!online) return 'Нет соединения. Проверьте сеть.'
  if (
    transport === 'reconnecting' ||
    transport === 'disconnected' ||
    transport === 'auth_failed' ||
    transport === 'stopped'
  ) {
    return connectionStatusLabel(transport)
  }
  return null
}

/**
 * Глобальный баннер сети / WS (#47, Figma no connection; #152 offline shell).
 * Монтируется в App над маршрутами (login и защищённые экраны).
 */
export function NetworkStatusBanner() {
  const { snapshot } = useWs()
  const [online, setOnline] = useState(readOnline)

  useEffect(() => {
    const onOnline = () => setOnline(true)
    const onOffline = () => setOnline(false)
    window.addEventListener('online', onOnline)
    window.addEventListener('offline', onOffline)
    return () => {
      window.removeEventListener('online', onOnline)
      window.removeEventListener('offline', onOffline)
    }
  }, [])

  const label = disruptionLabel(snapshot.transport, online)
  if (!label) return null

  return (
    <div
      className="shrink-0 border-b border-amber-200 bg-amber-50 px-4 py-2 text-center text-sm text-amber-900 dark:border-amber-900/50 dark:bg-amber-950/40 dark:text-amber-100"
      role="status"
      data-testid="network-status-banner"
    >
      {label}
    </div>
  )
}
