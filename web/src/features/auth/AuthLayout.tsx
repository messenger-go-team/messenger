import { isAndroidTwa } from '@/android/twa'
import type { ReactNode } from 'react'
import androidWordmark from '@/assets/android-tiding-wordmark.png'
import tidingWordmark from '@/assets/tiding-wordmark.svg'
import { cn } from '@/lib/utils'
import './auth-layout.css'

interface AuthLayoutProps {
  title: string
  footer?: ReactNode
  compactPhoneLogin?: boolean
  children: ReactNode
}

/** Общая оболочка экранов входа, регистрации и управления паролем. */
export function AuthLayout({ title, footer, compactPhoneLogin, children }: AuthLayoutProps) {
  const androidTwa = isAndroidTwa()

  return (
    <main
      data-slot="auth-screen"
      data-compact-phone-login={compactPhoneLogin && !androidTwa ? '' : undefined}
      className="flex h-full min-h-0 justify-center overflow-y-auto overscroll-y-contain bg-[var(--auth-surface)] px-4 py-8 font-auth md:py-12 lg:py-16"
    >
      <div
        data-slot="auth-column"
        className="flex w-full max-w-[448px] flex-col items-center gap-10"
      >
        <header
          data-slot="auth-brand"
          className={cn(
            'flex w-full max-w-[272px] flex-col items-center gap-2 text-center',
            // Keep the #408 brand anchor outside short phone sign-in.
            !androidTwa && 'min-h-[194px] shrink-0 gap-3 pt-[26px] md:pt-[59px] lg:pt-[6px]',
          )}
        >
          {androidTwa ? (
            <img src={androidWordmark} alt="Tiding" width={160} height={64} className="shrink-0" />
          ) : (
            <img
              src={tidingWordmark}
              alt="Tiding"
              width={360}
              height={144}
              className="h-auto w-40 shrink-0 md:w-[196px] lg:w-[222px]"
            />
          )}
          <div className="flex w-full flex-col items-center gap-2">
            <p className="text-lg leading-6 font-semibold text-muted-foreground">
              Важные вести не теряются
            </p>
          </div>
        </header>

        <div data-slot="auth-title" className="flex w-full flex-col items-center gap-10">
          <h1 className="w-full text-center text-2xl leading-8 font-semibold tracking-[-0.24px] text-foreground">
            {title}
          </h1>

          <div data-slot="auth-content" className="flex w-full flex-col gap-8">
            <section
              data-slot="auth-card"
              className={cn(
                // Card: padding 40, content 368 на десктопе.
                'w-full rounded-2xl bg-card p-10 text-card-foreground shadow-[0px_2px_4px_rgba(0,0,0,0.03)]',
                // Inputs: radius 12px; focus — border #94A3B8, без ring/glow
                '[&_[data-slot=input]]:rounded-[12px]',
                '[&_[data-slot=input]:focus]:border-[#94A3B8] [&_[data-slot=input]:focus]:ring-0',
                '[&_[data-slot=input]:focus-visible]:border-[#94A3B8] [&_[data-slot=input]:focus-visible]:ring-0 [&_[data-slot=input]:focus-visible]:ring-offset-0',
                // Кнопки: 14px Medium как в макете (не text-base от size=lg)
                '[&_[data-slot=button]]:text-sm [&_a.inline-flex]:text-sm',
              )}
            >
              {children}
            </section>
            {footer ? (
              <p
                data-slot="auth-footer"
                className="px-1 text-center text-xs leading-4 tracking-[0.024px] text-[color:var(--auth-muted)]"
              >
                {footer}
              </p>
            ) : null}
          </div>
        </div>
      </div>
    </main>
  )
}
