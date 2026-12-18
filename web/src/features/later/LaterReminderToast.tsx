import { createPortal } from 'react-dom'
import { useNavigate } from 'react-router'
import { isAndroidTwa } from '@/android/twa'
import toastIcon from '@/assets/toast.svg'
import { Button } from '@/components/ui/button'
import { messagePreview } from '@/features/attachments/messagePreview'
import { formatReminderDueLabel } from '@/features/chats/formatChatListTime'
import { useLaterReminders } from '@/features/later/useLaterReminders'
import { cn } from '@/lib/utils'
import { useAuth } from '@/features/auth/useAuth'
import { useLaterAuthorNames } from '@/features/later/useLaterAuthorNames'

/** Напоминание остаётся над формой отправки, пока открыт чат. */
export function LaterReminderToast({ chatAnchor }: { chatAnchor: HTMLDivElement | null }) {
  const { activeReminder, dismissReminder } = useLaterReminders()
  const navigate = useNavigate()
  const { user, accessToken } = useAuth()
  const names = useLaterAuthorNames(activeReminder ? [activeReminder] : [], user?.id, accessToken)

  if (!activeReminder) return null

  const { message, due_at: dueAt, id } = activeReminder
  const dueLabel = dueAt ? formatReminderDueLabel(dueAt) : ''
  const compactChatToast = Boolean(chatAnchor) && !isAndroidTwa()
  const author =
    message.sender_id === user?.id
      ? user?.username
      : names.get(message.chat_id)?.get(message.sender_id)?.username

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

  const toast = (
    <div
      className={cn(
        'pointer-events-none inset-x-4 z-30 md:left-auto md:right-6 md:w-[344px] lg:w-[328px]',
        chatAnchor
          ? 'absolute bottom-3'
          : 'fixed bottom-[calc(72px+env(safe-area-inset-bottom,0px))] md:bottom-6 lg:bottom-12',
      )}
    >
      <section
        aria-label="Напоминание"
        aria-live="polite"
        className={cn(
          'pointer-events-auto max-h-[max(96px,calc(var(--app-height,100dvh)-10rem))] overflow-auto rounded-lg border border-border bg-card p-5 text-card-foreground shadow-lg lg:p-6',
          compactChatToast && 'max-md:px-[calc(1.5rem-1px)]',
        )}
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
            'line-clamp-4 text-sm leading-5 wrap-anywhere text-muted-foreground lg:line-clamp-3',
            author ? 'mt-1' : 'mt-3',
            compactChatToast && 'max-md:leading-6',
          )}
        >
          {messagePreview(message)}
        </p>
        <div
          className={cn(
            'mt-4 flex flex-wrap justify-end gap-2 lg:gap-3',
            compactChatToast && 'max-md:gap-5',
          )}
        >
          <Button
            type="button"
            variant="outline"
            className="h-11 w-[100px] lg:h-8 lg:w-20"
            onClick={() => dismissReminder(id)}
          >
            Позже
          </Button>
          {/* Paint the fill to the outer edge, as the outlined action does with its border. */}
          <Button
            type="button"
            className="h-11 w-[100px] bg-clip-border bg-origin-border lg:h-8 lg:w-20"
            onClick={open}
          >
            Открыть
          </Button>
        </div>
      </section>
    </div>
  )
  return chatAnchor ? createPortal(toast, chatAnchor) : toast
}
