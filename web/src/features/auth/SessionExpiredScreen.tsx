import { useEffect, useRef } from 'react'
import { CircleAlert, Plus, Search } from 'lucide-react'
import { Link } from 'react-router'
import { isAndroidTwa } from '@/android/twa'
import { AppNav } from '@/components/AppNav'
import { ListSkeleton } from '@/components/ListSkeleton'
import { ThreadPlaceholder } from '@/components/ScreenPlaceholders'
import { cn } from '@/lib/utils'

export function SessionExpiredScreen() {
  const compactWeb = !isAndroidTwa()
  const signInLink = useRef<HTMLAnchorElement>(null)
  useEffect(() => {
    signInLink.current?.focus()
  }, [])

  return (
    <div className="relative flex h-full min-h-0 flex-col overflow-hidden bg-background">
      <div inert aria-hidden className="flex min-h-0 flex-1 flex-col md:flex-row">
        <AppNav active="chats" className="order-last md:order-first" />
        <div className="flex min-w-0 flex-1 flex-col bg-card lg:max-w-[344px] lg:border-r lg:border-border">
          <div className="px-4 pt-5 pb-3">
            <div className="mb-3 flex items-center justify-between">
              <p className="text-xl font-semibold">Чаты</p>
              <Plus className="box-content size-4 rounded-full bg-primary p-2 text-white" />
            </div>
            <div className="flex h-10 items-center rounded-xl border border-border px-4">
              <Search aria-hidden className="size-4 shrink-0 text-muted-foreground" />
              {compactWeb ? (
                <span className="ml-2 hidden text-base text-muted-foreground max-md:inline">
                  найти
                </span>
              ) : null}
            </div>
          </div>
          <ListSkeleton desktopSecondRow />
        </div>
        <div className="hidden flex-1 flex-col bg-muted/50 lg:flex">
          <div className="h-16 border-b border-border bg-card" />
          <ThreadPlaceholder className="flex-1 px-6" />
          <div className="flex h-[72px] items-center gap-3 border-t border-border bg-card px-6">
            <span className="h-10 flex-1 rounded-lg bg-muted" />
            <span className="size-10 rounded-full bg-muted" />
          </div>
        </div>
      </div>

      <div className="absolute inset-0 z-20 grid place-items-center px-4">
        <section
          role="dialog"
          aria-modal="true"
          aria-labelledby="session-expired-title"
          className="flex flex-col items-start gap-3 rounded-lg border border-border bg-card p-5 shadow-md"
        >
          <h1 id="session-expired-title" className="flex items-center gap-2 text-sm font-semibold">
            <CircleAlert
              aria-hidden
              className={cn('size-4 shrink-0 text-destructive', compactWeb && 'max-md:size-5')}
            />
            Сессия истекла
          </h1>
          <Link
            ref={signInLink}
            to="/login"
            replace
            className={cn(
              'rounded-sm text-sm text-muted-foreground hover:underline focus-visible:outline-2 focus-visible:outline-ring',
              compactWeb && 'max-md:text-base',
            )}
          >
            Зайдите снова
          </Link>
        </section>
      </div>
    </div>
  )
}
