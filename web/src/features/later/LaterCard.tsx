import { useState } from 'react'
import { isAndroidTwa } from '@/android/twa'
import { useTwaBack } from '@/android/useTwaBack'
import { AlertDialog } from '@base-ui/react/alert-dialog'
import { Check, ClockPlus } from 'lucide-react'
import { Link } from 'react-router'
import type { LaterEntry } from '@/api/later'
import { Button, buttonVariants } from '@/components/ui/button'
import { messagePreview } from '@/features/attachments/messagePreview'
import {
  formatChatListTime,
  formatChatMessageTime,
  formatReminderDueLabel,
} from '@/features/chats/formatChatListTime'
import { cn } from '@/lib/utils'

const CARD_ACTION =
  'size-10 rounded-[8px] border-border p-0 text-muted-foreground hover:text-foreground lg:size-8'
const COMPLETE_DIALOG_ACTION = 'h-8 w-20 rounded-[8px] bg-clip-border px-2'
const AVATAR_COLORS = ['bg-[#aee6e8]', 'bg-[#c6eab7]', 'bg-[#eee9b5]']

function formatCompactDueLabel(iso: string, now = new Date()): string {
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return ''
  const day = date.toDateString() === now.toDateString() ? 'Сегодня' : formatChatListTime(iso, now)
  return `${day} в ${formatChatMessageTime(iso)}`
}

export function LaterCard({
  entry,
  authorName,
  rescheduling,
  rescheduleBusy,
  completing,
  onReschedule,
  onComplete,
  onOpenInline,
}: {
  entry: LaterEntry
  authorName: string | undefined
  rescheduling: boolean
  rescheduleBusy: boolean
  completing: boolean
  onReschedule: (triggerId: string) => void
  onComplete: () => void
  onOpenInline: () => boolean
}) {
  const [confirming, setConfirming] = useState(false)
  useTwaBack(confirming, 70, () => setConfirming(false))
  const { message, due_at: dueAt } = entry
  const compactWeb = !isAndroidTwa()
  const avatarColor =
    AVATAR_COLORS[message.sender_id.charCodeAt(message.sender_id.length - 1) % AVATAR_COLORS.length]
  return (
    <li
      className={cn(
        'grid grid-cols-[24px_minmax(0,1fr)] items-start gap-x-3 border-b border-border px-4 py-3',
        compactWeb && 'max-lg:grid-cols-[32px_minmax(0,1fr)]',
      )}
    >
      <span
        aria-hidden
        className={cn(
          'flex size-6 items-center justify-center rounded-full text-sm text-slate-900',
          avatarColor,
          compactWeb && 'max-lg:size-8',
        )}
      >
        {authorName ? authorName.charAt(0).toUpperCase() : '?'}
      </span>
      <div className="min-w-0">
        <div className="flex items-baseline justify-between gap-2">
          <p className="min-w-0 truncate text-lg/6 font-semibold">{authorName ?? 'Пользователь'}</p>
          {dueAt ? (
            <time
              className={cn(
                'shrink-0 text-sm lg:text-xs',
                entry.status === 'due' ? 'text-destructive' : 'text-sky-600',
              )}
              dateTime={dueAt}
            >
              {compactWeb ? (
                <>
                  <span className="lg:hidden">{formatCompactDueLabel(dueAt)}</span>
                  <span className="hidden lg:inline">{formatReminderDueLabel(dueAt)}</span>
                </>
              ) : (
                formatReminderDueLabel(dueAt)
              )}
            </time>
          ) : null}
        </div>
        <p className="mt-2 line-clamp-3 text-base/6 wrap-anywhere text-muted-foreground lg:mt-1">
          {messagePreview(message)}
        </p>
        <div
          className={cn(
            'mt-4 flex flex-wrap items-center justify-between gap-2 min-[350px]:pr-8 md:pr-0 lg:mt-3',
            compactWeb && 'max-lg:-ml-2',
          )}
        >
          <Link
            to={`/chats/${message.chat_id}`}
            state={{ focusMessageId: message.id }}
            onClick={(event) => {
              if (
                event.button === 0 &&
                !event.metaKey &&
                !event.ctrlKey &&
                !event.shiftKey &&
                !event.altKey &&
                onOpenInline()
              ) {
                event.preventDefault()
              }
            }}
            className={cn(
              buttonVariants({ variant: 'outline' }),
              'h-11 w-[92px] rounded-[8px] font-normal lg:h-8 lg:w-20',
            )}
          >
            Открыть
          </Link>
          <div className="flex shrink-0 gap-4 lg:gap-3">
            <Button
              type="button"
              variant="outline"
              size="icon"
              className={cn(
                CARD_ACTION,
                'aria-expanded:bg-card aria-expanded:text-muted-foreground',
                compactWeb &&
                  rescheduling &&
                  'max-lg:border-[#64748B] max-lg:bg-[#E2E8F0] max-lg:transition-none max-lg:aria-expanded:bg-[#E2E8F0] dark:max-lg:aria-expanded:bg-slate-700',
              )}
              id={`later-reschedule-${entry.id}`}
              aria-label="Перенести"
              aria-haspopup="dialog"
              aria-expanded={rescheduling}
              title="Перенести"
              disabled={rescheduleBusy}
              onClick={(event) => onReschedule(event.currentTarget.id)}
            >
              <ClockPlus aria-hidden className="size-6 lg:size-[18px]" />
            </Button>
            <AlertDialog.Root open={confirming} onOpenChange={setConfirming}>
              <AlertDialog.Trigger
                className={cn(buttonVariants({ variant: 'outline', size: 'icon' }), CARD_ACTION)}
                aria-label="Готово"
                title="Готово"
                disabled={completing}
              >
                <Check aria-hidden className="size-6 lg:size-[18px]" />
              </AlertDialog.Trigger>
              <AlertDialog.Portal>
                <AlertDialog.Backdrop className="fixed inset-0 z-50 bg-black/40" />
                <AlertDialog.Popup className="fixed top-1/2 left-1/2 z-50 w-[calc(100%-2rem)] max-w-sm -translate-x-1/2 -translate-y-1/2 rounded-xl border border-border bg-card p-5 shadow-lg outline-none">
                  <AlertDialog.Title className="text-lg font-semibold">
                    Убрать из раздела «Требует внимания»?
                  </AlertDialog.Title>
                  <AlertDialog.Description className="mt-2 text-sm text-muted-foreground">
                    Запись исчезнет из списка. Сообщение в чате останется.
                  </AlertDialog.Description>
                  <div className="mt-4 flex flex-wrap justify-end gap-2">
                    <AlertDialog.Close
                      className={cn(buttonVariants({ variant: 'outline' }), COMPLETE_DIALOG_ACTION)}
                    >
                      Отмена
                    </AlertDialog.Close>
                    <AlertDialog.Close
                      className={cn(buttonVariants(), COMPLETE_DIALOG_ACTION)}
                      onClick={onComplete}
                    >
                      Готово
                    </AlertDialog.Close>
                  </div>
                </AlertDialog.Popup>
              </AlertDialog.Portal>
            </AlertDialog.Root>
          </div>
        </div>
      </div>
    </li>
  )
}
