import { isAndroidTwa } from '@/android/twa'
import { cn } from '@/lib/utils'

interface ListSkeletonProps {
  /** Число строк-заглушек (Figma chat/contact rows ≈ 76px). */
  rows?: number
  className?: string
  label?: string
  desktopSecondRow?: boolean
  decorative?: boolean
  /** Opt in only for the compact web chat, contacts and Later lists. */
  compactLayout?: 'section' | 'later'
}

/** Индикатор загрузки списка: пульсирующие строки под Chat Item / Contact. */
export function ListSkeleton({
  rows = 1,
  className,
  label = 'Загрузка',
  desktopSecondRow = false,
  decorative = false,
  compactLayout,
}: ListSkeletonProps) {
  const compactWeb = Boolean(compactLayout) && !isAndroidTwa()
  return (
    <ul
      role={decorative ? undefined : 'status'}
      aria-label={decorative ? undefined : label}
      aria-hidden={decorative || undefined}
      className={cn('flex flex-col', className)}
      data-testid="list-skeleton"
    >
      {Array.from({ length: desktopSecondRow ? 2 : rows }, (_, index) => (
        <li
          key={index}
          className={cn(
            'flex h-[76px] items-center gap-3 border-b border-border px-4 py-3 last:border-b-0',
            desktopSecondRow && index === 1 && 'max-lg:hidden',
            compactWeb &&
              compactLayout === 'section' &&
              'max-md:px-[max(1rem,calc((100%-315px)/2))] md:max-lg:px-6',
          )}
          aria-hidden
        >
          <span
            className={cn(
              'size-10 shrink-0 animate-pulse rounded-full bg-muted',
              compactWeb && 'max-lg:size-12',
            )}
          />
          <div
            className={cn(
              'flex min-w-0 flex-1 flex-col gap-2',
              compactWeb && 'max-lg:max-w-[250px]',
            )}
          >
            <span
              className={cn(
                'h-3.5 w-full max-w-[264px] animate-pulse rounded-full bg-muted',
                compactWeb && 'max-lg:h-4 max-lg:max-w-[250px]',
              )}
            />
            <span
              className={cn(
                'h-3.5 w-4/5 max-w-[212px] animate-pulse rounded-full bg-muted',
                compactWeb && 'max-lg:h-4 max-lg:max-w-[200px]',
              )}
            />
          </div>
        </li>
      ))}
    </ul>
  )
}
