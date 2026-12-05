import { CircleAlert } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'

interface RetryPanelProps {
  message: string
  onRetry: () => void
  retryLabel?: string
  className?: string
  overlay?: boolean
}

/** Полноэкранная / панельная ошибка с кнопкой «Повторить» (#47). */
export function RetryPanel({
  message,
  onRetry,
  retryLabel = 'Повторить',
  className,
  overlay = false,
}: RetryPanelProps) {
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
          className="pointer-events-auto flex w-full max-w-[344px] flex-col items-start gap-3 rounded-lg border border-border bg-card p-5 shadow-md"
        >
          <p className="flex items-center gap-2 text-sm font-semibold">
            <CircleAlert aria-hidden className="size-4 shrink-0 text-destructive" />
            Не удалось загрузить
          </p>
          <p className="text-sm text-muted-foreground">{message}</p>
          <Button
            type="button"
            size="sm"
            className="bg-[#58dadd] bg-none text-slate-950 hover:bg-[#58dadd]/90"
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
      <p className="text-sm text-destructive">{message}</p>
      <Button type="button" variant="outline" onClick={onRetry}>
        {retryLabel}
      </Button>
    </div>
  )
}
