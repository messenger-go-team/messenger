import { useEffect, useState } from 'react'
import type { LaterEntry } from '@/api/later'
import { useWs } from '@/features/ws/useWs'

/** Later отдаёт sender_id, имя берём из участников исходного чата. */
export function useLaterAuthorNames(
  entries: LaterEntry[],
  ownerId: string | undefined,
  accessToken: string | null,
) {
  const { chatList } = useWs()
  const [names, setNames] = useState(new Map<string, Map<string, string>>())
  const foreignChatIds = [
    ...new Set(
      entries
        .filter(({ message }) => message.sender_id !== ownerId)
        .map(({ message }) => message.chat_id),
    ),
  ]
    .sort()
    .join(',')

  useEffect(() => {
    if (!accessToken || !foreignChatIds) return
    let current = true
    void chatList.load(accessToken).then(
      ({ chats }) => {
        if (!current) return
        setNames(
          new Map(
            chats.map(({ id, members }) => [
              id,
              new Map(members.map(({ id: memberId, username }) => [memberId, username])),
            ]),
          ),
        )
      },
      () => undefined,
    )
    return () => {
      current = false
    }
  }, [accessToken, chatList, foreignChatIds])

  return names
}
