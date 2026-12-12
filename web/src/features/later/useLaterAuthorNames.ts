import { useContext, useEffect, useState } from 'react'
import type { LaterEntry } from '@/api/later'
import { WsContext } from '@/features/ws/ws-context'

export type LaterMemberInfo = {
  username: string
  avatar_version?: string | null
}

const emptyNames = new Map<string, Map<string, LaterMemberInfo>>()

/** Later отдаёт sender_id, имя и avatar_version берём из участников исходного чата. */
export function useLaterAuthorNames(
  entries: LaterEntry[],
  ownerId: string | undefined,
  accessToken: string | null,
  selectedChatId?: string,
) {
  const chatList = useContext(WsContext)?.chatList
  const [result, setResult] = useState<{
    chatList: typeof chatList
    names: typeof emptyNames
  }>()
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
    if (!chatList || !accessToken || (!foreignChatIds && !selectedChatId)) return
    let current = true
    void chatList.load(accessToken).then(
      ({ chats }) => {
        if (!current) return
        setResult({
          chatList,
          names: new Map(
            chats.map(({ id, members }) => [
              id,
              new Map(
                members.map((member) => [
                  member.id,
                  {
                    username: member.username,
                    avatar_version: member.avatar_version,
                  },
                ]),
              ),
            ]),
          ),
        })
      },
      () => undefined,
    )
    return () => {
      current = false
    }
  }, [accessToken, chatList, foreignChatIds, selectedChatId])

  return accessToken && result?.chatList === chatList ? (result?.names ?? emptyNames) : emptyNames
}
