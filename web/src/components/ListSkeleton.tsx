import { cn } from '@/lib/utils'

interface ListSkeletonProps {
  /** Число строк-заглушек (Figma chat/contact rows ≈ 76px). */
  rows?: number
  className?: string
  label?: string
}

/** Индикатор загрузки списка: пульсирующие строки под Chat Item / Contact. */
export function ListSkeleton({ rows = 6, className, label = 'Загрузка' }: ListSkeletonProps) {
  return (
    <ul
      role="status"
      aria-label={label}
      className={cn('flex flex-col', className)}
      data-testid="list-skeleton"
    >
      {Array.from({ length: rows }, (_, index) => (
        <li
          key={index}
          className="flex h-[76px] items-center gap-3 border-b border-border px-4 py-3 last:border-b-0"
          aria-hidden
        >
          <span className="size-10 shrink-0 animate-pulse rounded-full bg-muted" />
          <div className="flex min-w-0 flex-1 flex-col gap-2">
            <span className="h-3 w-1/3 max-w-28 animate-pulse rounded bg-muted" />
            <span className="h-3 w-2/3 max-w-48 animate-pulse rounded bg-muted" />
          </div>
        </li>
      ))}
    </ul>
  )
}
