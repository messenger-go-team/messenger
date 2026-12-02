import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'

interface RetryPanelProps {
  message: string
  onRetry: () => void
  retryLabel?: string
  className?: string
}

/** Полноэкранная / панельная ошибка с кнопкой «Повторить» (#47). */
export function RetryPanel({
  message,
  onRetry,
  retryLabel = 'Повторить',
  className,
}: RetryPanelProps) {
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
