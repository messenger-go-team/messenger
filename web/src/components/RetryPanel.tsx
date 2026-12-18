import { CircleAlert } from 'lucide-react'
import { isAndroidTwa } from '@/android/twa'
import { LOAD_NETWORK_ERROR } from '@/features/ui/loadErrorMessage'
import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'

interface RetryPanelProps {
  message: string
  onRetry: () => void
  retryLabel?: string
  className?: string
  overlay?: boolean
  panelClassName?: string
  /** Compact web layouts with the Figma retry action. Auth and Android are unchanged. */
  compactStyle?: boolean
  /** The compact full Chats-list error uses the mock's connection hint for generic failures. */
  compactConnectionHint?: boolean
}

/** Полноэкранная / панельная ошибка с кнопкой «Повторить» (#47). */
export function RetryPanel({
  message,
  onRetry,
  retryLabel = 'Повторить',
  className,
  overlay = false,
  panelClassName,
  compactStyle = overlay,
  compactConnectionHint = false,
}: RetryPanelProps) {
  const compactWeb = compactStyle && !isAndroidTwa()
  const compactRetry =
    compactWeb &&
    'max-lg:h-11 max-lg:w-[116px] max-lg:border-transparent max-lg:bg-transparent max-lg:bg-gradient-to-b max-lg:from-[var(--brand-button-from)] max-lg:to-[var(--brand-button-to)] max-lg:text-primary-foreground'
  const copy =
    compactWeb && (compactConnectionHint || message === LOAD_NETWORK_ERROR) ? (
      <>
        <span className="lg:hidden">Проверьте соединение и попробуйте снова</span>
        <span className="max-lg:hidden">{message}</span>
      </>
    ) : (
      message
    )
  if (overlay) {
    return (
      <div
        className={cn(
          'pointer-events-none absolute inset-0 z-20 grid place-items-center px-4',
          className,
        )}
      >
        <div
          role="alert"
          className={cn(
            'pointer-events-auto flex w-full max-w-[344px] flex-col items-start gap-3 rounded-lg border border-border bg-card p-5 shadow-md',
            panelClassName,
          )}
        >
          <p className="flex items-center gap-2 text-sm font-semibold">
            <CircleAlert aria-hidden className="size-4 shrink-0 text-destructive" />
            Не удалось загрузить
          </p>
          <p className="text-sm text-muted-foreground">{copy}</p>
          <Button
            type="button"
            size="sm"
            className={cn(
              'bg-[#58dadd] bg-none text-slate-950 hover:bg-[#58dadd]/90',
              compactRetry,
            )}
            onClick={onRetry}
          >
            {retryLabel}
          </Button>
        </div>
      </div>
    )
  }

  return (
    <div
      className={cn('flex flex-col items-center gap-3 px-4 py-10 text-center', className)}
      role="alert"
    >
      <p className="text-sm text-destructive">{copy}</p>
      <Button
        type="button"
        variant="outline"
        className={compactRetry || undefined}
        onClick={onRetry}
      >
        {retryLabel}
      </Button>
    </div>
  )
}
