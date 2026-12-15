import { useEffect } from 'react'
import { useLocation, useNavigate, type NavigateFunction } from 'react-router'
import { useAuth } from '@/features/auth/useAuth'

const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i

export function openNotification(
  hash: string,
  owner: string,
  navigate: NavigateFunction,
  replace: boolean,
) {
  const parts = hash.split('/')
  const [prefix, type, userId, chatId, messageId] = parts
  if (
    parts.length !== 5 ||
    prefix !== '#notification' ||
    userId !== owner ||
    ![userId, chatId, messageId].every((value) => uuid.test(value))
  )
    return false
  if (type === 'message') {
    void navigate('/chats/' + chatId, { replace })
  } else if (type === 'later') {
    void navigate('/later', {
      replace,
      state: { laterChat: { chatId, messageId, ownerId: owner } },
    })
  } else return false
  return true
}

export function usePushNavigation() {
  const { user, isReady, sessionLoadError } = useAuth()
  const { hash } = useLocation()
  const navigate = useNavigate()
  const owner = user?.id
  useEffect(() => {
    if (!isReady || sessionLoadError) return
    if (hash.startsWith('#notification/')) {
      if (!owner || !openNotification(hash, owner, navigate, true))
        void navigate(owner ? '/' : '/login', { replace: true })
      return
    }
    const sw = navigator.serviceWorker
    if (!owner || !sw) return
    const recipient = owner
    function open(event: MessageEvent) {
      if (!event.source || event.source !== sw.controller) return
      const { data } = event
      if (
        data?.type !== 'tiding:open-notification' ||
        typeof data.hash !== 'string' ||
        typeof data.expiresAt !== 'number' ||
        !Number.isFinite(data.expiresAt) ||
        data.expiresAt <= Date.now() ||
        !event.ports[0]
      )
        return
      const reply = event.ports[0]
      if (openNotification(data.hash, recipient, navigate, false))
        reply.postMessage('tiding:notification-opened')
      reply.close()
    }
    sw.addEventListener('message', open)
    return () => sw.removeEventListener('message', open)
  }, [hash, owner, isReady, sessionLoadError, navigate])
}
