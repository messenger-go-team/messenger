import type { MessageAttachment } from './attachments'
import type { UserSummary } from './auth'
import { apiRequest, type UnauthorizedHandling } from './client'

/** Сообщение History API; `seq` задаёт порядок независимо от времени клиента. */
export interface Message {
  id: string
  chat_id: string
  seq: number
  sender_id: string
  body: string
  /** Порядок вложений совпадает с порядком attachment_ids; у текста поле отсутствует. */
  attachments?: MessageAttachment[]
  created_at: string
}

/** Personal chat с участниками и последним выделенным sequence number. */
export interface Chat {
  id: string
  type: 'personal'
  created_at: string
  members: UserSummary[]
  last_seq: number
}

/** Элемент списка чатов с последним сообщением и пользовательским unread counter. */
export interface ChatListItem {
  id: string
  type: 'personal'
  created_at: string
  members: UserSummary[]
  last_message: Message | null
  unread_count: number
}

/** Контейнер списка чатов текущего пользователя. */
export interface ChatsResponse {
  chats: ChatListItem[]
}

/** Cursor-страница истории; сообщения всегда ожидаются в порядке `seq ASC`. */
export interface MessagePage {
  messages: Message[]
  next_before_seq: number | null
  next_after_seq: number | null
  has_more_before: boolean
  has_more_after: boolean
}

/**
 * Окно истории вокруг целевого сообщения (GET /chats/{chat_id}/messages/{message_id}/context).
 * Курсоры равны seq первого и последнего сообщения окна для обычного `getMessageHistory`.
 */
export interface MessageContext extends MessagePage {
  target_message_id: string
}

/** Публичные курсоры участника личного чата (не приватный REST read MVP). */
export interface MemberReceipts {
  user_id: string
  last_delivered_seq: number
  last_read_seq: number
}

export interface ChatReceipts {
  chat_id: string
  members: MemberReceipts[]
}

/**
 * Допустимые варианты cursor pagination.
 * Union запрещает одновременную передачу `beforeSeq` и `afterSeq` на уровне TypeScript.
 */
export type MessageHistoryOptions =
  | { beforeSeq: number; afterSeq?: never; limit?: number }
  | { afterSeq: number; beforeSeq?: never; limit?: number }
  | { beforeSeq?: never; afterSeq?: never; limit?: number }

/** Создаёт personal chat или возвращает уже существующий чат этой пары пользователей. */
export function createPersonalChat(
  userId: string,
  accessToken: string,
  unauthorizedHandling?: UnauthorizedHandling,
): Promise<Chat> {
  return apiRequest<Chat>('/chats/personal', {
    unauthorizedHandling,
    method: 'POST',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ user_id: userId }),
  })
}

/** Загружает чаты текущего пользователя вместе с последним сообщением и unread counter. */
export function listChats(accessToken: string): Promise<ChatsResponse> {
  return apiRequest<ChatsResponse>('/chats', {
    method: 'GET',
    headers: {
      Authorization: `Bearer ${accessToken}`,
    },
  })
}

/**
 * Загружает страницу истории в выбранном cursor-направлении.
 * GET не изменяет read cursor; это выполняется отдельным `markChatRead`.
 */
export function getMessageHistory(
  chatId: string,
  accessToken: string,
  options: MessageHistoryOptions = {},
): Promise<MessagePage> {
  const params = new URLSearchParams()

  if (options.beforeSeq !== undefined) {
    params.set('before_seq', String(options.beforeSeq))
  }

  if (options.afterSeq !== undefined) {
    params.set('after_seq', String(options.afterSeq))
  }

  if (options.limit !== undefined) {
    params.set('limit', String(options.limit))
  }

  const query = params.size > 0 ? `?${params.toString()}` : ''

  return apiRequest<MessagePage>(`/chats/${encodeURIComponent(chatId)}/messages${query}`, {
    method: 'GET',
    headers: {
      Authorization: `Bearer ${accessToken}`,
    },
  })
}

/**
 * Загружает окно вокруг сообщения по стабильному `messageId`.
 * 404 одинаков для отсутствующего чата/сообщения и потери доступа; read cursor не меняется.
 */
export function getMessageContext(
  chatId: string,
  messageId: string,
  accessToken: string,
  options: { limit?: number } = {},
): Promise<MessageContext> {
  const query = options.limit !== undefined ? `?limit=${options.limit}` : ''

  return apiRequest<MessageContext>(
    `/chats/${encodeURIComponent(chatId)}/messages/${encodeURIComponent(messageId)}/context${query}`,
    {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${accessToken}`,
      },
    },
  )
}

/** Страница совпадений поиска (GET /chats/{chat_id}/messages/search); `next_after_seq` - курсор следующей страницы. */
export interface SearchPage {
  messages: Message[]
  next_after_seq: number | null
  has_more: boolean
}

/**
 * Ищет подстроку без учёта регистра по сохранённой истории личного чата.
 * `afterSeq` - exclusive курсор: без него поиск начинается с самого раннего совпадения.
 * Пустой запрос на клиенте не отправляем: сервер вернул бы 422.
 */
export function searchChatMessages(
  chatId: string,
  text: string,
  accessToken: string,
  options: { afterSeq?: number; limit?: number; signal?: AbortSignal } = {},
): Promise<SearchPage> {
  const params = new URLSearchParams({ q: text })

  if (options.afterSeq !== undefined) {
    params.set('after_seq', String(options.afterSeq))
  }

  if (options.limit !== undefined) {
    params.set('limit', String(options.limit))
  }

  const query = `?${params.toString()}`

  return apiRequest<SearchPage>(`/chats/${encodeURIComponent(chatId)}/messages/search${query}`, {
    method: 'GET',
    signal: options.signal,
    headers: {
      Authorization: `Bearer ${accessToken}`,
    },
  })
}

/** Монотонно отмечает сообщения до `seq` прочитанными; успешный ответ не содержит body. */
export function markChatRead(chatId: string, seq: number, accessToken: string): Promise<void> {
  return apiRequest<void>(`/chats/${encodeURIComponent(chatId)}/read`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ seq }),
  })
}

const receiptRequests = new Map<string, { token: string; promise: Promise<ChatReceipts> }>()

/** Один незавершённый запрос на чат, включая смену токена и переподключение. */
export async function getChatReceipts(
  chatId: string,
  accessToken: string,
  signal?: AbortSignal,
): Promise<ChatReceipts> {
  const key = chatId.toLowerCase()
  while (receiptRequests.has(key)) {
    signal?.throwIfAborted()
    const active = receiptRequests.get(key)!
    await active.promise.catch(() => undefined)
  }
  signal?.throwIfAborted()
  const promise = apiRequest<ChatReceipts>(`/chats/${encodeURIComponent(chatId)}/receipts`, {
    method: 'GET',
    signal,
    headers: {
      Authorization: `Bearer ${accessToken}`,
    },
  })
  receiptRequests.set(key, { token: accessToken, promise })
  try {
    return await promise
  } finally {
    if (receiptRequests.get(key)?.promise === promise) receiptRequests.delete(key)
  }
}
