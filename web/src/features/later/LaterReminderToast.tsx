import { useMatch, useNavigate } from 'react-router'
import toastIcon from '@/assets/toast.svg'
import { Button } from '@/components/ui/button'
import { formatReminderDueLabel } from '@/features/chats/formatChatListTime'
import { useLaterReminders } from '@/features/later/useLaterReminders'
import { cn } from '@/lib/utils'
import { useAuth } from '@/features/auth/useAuth'
import { useLaterAuthorNames } from '@/features/later/useLaterAuthorNames'

/**
 * Toast напоминания Later (Figma desktop 426:22631 ≈ 328×212;
 * mobile 496:84911, tablet 537:110293).
 * Mobile (<580) — на всю ширину над нижним tab bar (60px или 94px + safe-area);
 * tablet+ (md:) — карточка справа внизу (навигация в rail).
 * «Позже» скрывает toast в этой сессии, «Открыть» переходит к сообщению в чате.
 */
export function LaterReminderToast() {
  const { activeReminder, dismissReminder } = useLaterReminders()
  const navigate = useNavigate()
  const laterPage = useMatch('/later')
  const { user, accessToken } = useAuth()
  const names = useLaterAuthorNames(activeReminder ? [activeReminder] : [], user?.id, accessToken)

  if (!activeReminder) return null

  const { message, due_at: dueAt, id } = activeReminder
  const dueLabel = dueAt ? formatReminderDueLabel(dueAt) : ''
  const author =
    message.sender_id === user?.id
      ? user?.username
      : names.get(message.chat_id)?.get(message.sender_id)

  function open() {
    dismissReminder(id)
    if (user) {
      navigate('/later', {
        state: { laterChat: { chatId: message.chat_id, messageId: message.id, ownerId: user.id } },
      })
    } else {
      navigate(`/chats/${message.chat_id}`, { state: { focusMessageId: message.id } })
    }
  }

  return (
    <div
      className={cn(
        'pointer-events-none fixed inset-x-0 z-50 p-3 md:inset-x-auto md:right-4 md:bottom-4 md:w-[328px] md:p-0',
        laterPage
          ? 'bottom-[calc(94px+env(safe-area-inset-bottom,0px))]'
          : 'bottom-[calc(60px+env(safe-area-inset-bottom,0px))]',
      )}
    >
      <section
        aria-label="Напоминание"
        aria-live="polite"
        className="pointer-events-auto rounded-xl border border-border bg-card p-4 text-card-foreground shadow-lg"
      >
        <div className="flex items-center gap-2">
          <img
            src={toastIcon}
            alt=""
            width={20}
            height={20}
            className="size-5 shrink-0"
            aria-hidden
          />
          <h2 className="min-w-0 flex-1 text-sm leading-5 font-semibold">Напоминание</h2>
          {dueLabel ? (
            <time
              className="shrink-0 text-xs leading-4 text-muted-foreground"
              dateTime={dueAt ?? undefined}
            >
              {dueLabel}
            </time>
          ) : null}
        </div>
        {author ? <p className="mt-3 truncate text-sm font-medium">{author}</p> : null}
        <p
          className={cn(
            'line-clamp-3 text-sm leading-5 break-words text-muted-foreground',
            author ? 'mt-1' : 'mt-3',
          )}
        >
          {message.body}
        </p>
        <div className="mt-4 flex justify-end gap-2">
          <Button type="button" variant="outline" onClick={() => dismissReminder(id)}>
            Позже
          </Button>
          <Button type="button" onClick={open}>
            Открыть
          </Button>
        </div>
      </section>
    </div>
  )
}
