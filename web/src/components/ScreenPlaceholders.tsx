import { cn } from '@/lib/utils'

export function WorkspacePlaceholder() {
  return (
    <div aria-hidden className="flex w-full max-w-48 animate-pulse flex-col gap-3 px-4">
      <span className="h-3 w-3/5 rounded-full bg-muted" />
      <span className="h-3 w-full rounded-full bg-muted" />
    </div>
  )
}

const placeholderSides = ['start', 'end', 'start'] as const

export function ThreadPlaceholder({
  className,
  decorative = false,
}: {
  className?: string
  decorative?: boolean
}) {
  return (
    <div
      role={decorative ? undefined : 'status'}
      aria-label={decorative ? undefined : 'Загрузка сообщений'}
      aria-hidden={decorative || undefined}
      className={cn('flex animate-pulse flex-col gap-4 py-2', className)}
    >
      <span aria-hidden className="h-6 w-[72px] self-center rounded-full bg-muted" />
      {placeholderSides.map((side, index) => (
        <div
          key={index}
          aria-hidden
          className={cn(
            'flex w-2/3 max-w-[248px] flex-col gap-2',
            side === 'end' && 'items-end self-end',
          )}
        >
          <span className="h-10 w-full rounded-2xl bg-muted" />
          <span className="h-10 w-5/6 rounded-2xl bg-muted" />
        </div>
      ))}
    </div>
  )
}
