import { AlertDialog } from '@base-ui/react/alert-dialog'
import { useRef } from 'react'
import { Link } from 'react-router'
import { AppNav } from '@/components/AppNav'
import { buttonVariants } from '@/components/ui/button'
import { useAuth } from '@/features/auth/useAuth'
import { cn } from '@/lib/utils'

const profileAction = 'h-11 w-[145px] lg:h-8 lg:w-[130px]'
const dialogAction = 'h-11 px-4 lg:h-8 lg:px-3'
const exitStyle =
  'border-destructive bg-destructive text-white hover:bg-destructive hover:text-white hover:brightness-95 aria-expanded:bg-destructive aria-expanded:text-white dark:hover:bg-destructive'

/** Профиль текущего пользователя (Figma 20:107). */
export function ProfilePage() {
  const { user, logout } = useAuth()
  const actionsRef = useRef<HTMLDivElement>(null)
  const letter = user?.username.trim().charAt(0).toUpperCase() || '?'

  return (
    <div className="flex h-full min-h-0 flex-col overflow-hidden bg-background text-foreground md:flex-row">
      <AppNav active="profile" className="order-last md:order-first" />

      <main className="min-h-0 min-w-0 flex-1 overflow-y-auto overscroll-y-contain bg-card lg:grid lg:grid-cols-[344px_minmax(0,1fr)]">
        <header className="lg:border-r lg:border-border">
          <h1 className="flex h-16 items-start border-b border-border px-4 pt-5 text-xl/7 font-semibold tracking-tight md:h-[132px] md:items-center md:px-6 md:pt-6 lg:h-[108px] lg:items-start lg:justify-start lg:px-4 lg:pt-[17px] lg:font-auth lg:text-lg/6 lg:tracking-normal">
            Профиль
          </h1>
        </header>

        <div className="flex flex-col items-center px-5 pt-10 pb-8 lg:bg-background lg:py-6">
          <div className="flex w-full max-w-[344px] flex-col items-center text-center lg:my-auto lg:rounded-lg lg:bg-card lg:p-10">
            <span
              aria-hidden
              className="inline-flex size-14 items-center justify-center rounded-full bg-[#aee6e8] text-2xl font-semibold text-slate-900"
            >
              {letter}
            </span>
            <p className="mt-4 max-w-full text-lg/6 font-semibold wrap-anywhere">
              {user?.username ?? '—'}
            </p>
            {user?.created_at ? (
              <p className="mt-1 text-sm/5 text-muted-foreground">
                с {new Date(user.created_at).toLocaleDateString('ru-RU')}
              </p>
            ) : null}

            <div ref={actionsRef} className="relative mt-6 flex flex-col items-center gap-4">
              <Link
                to="/change-password"
                className={cn(buttonVariants({ variant: 'outline' }), profileAction, 'font-normal')}
              >
                Сменить пароль
              </Link>
              <AlertDialog.Root>
                <AlertDialog.Trigger
                  className={cn(buttonVariants({ variant: 'ghost' }), profileAction, exitStyle)}
                >
                  Выйти
                </AlertDialog.Trigger>
                <AlertDialog.Portal container={actionsRef} className="absolute inset-0">
                  <AlertDialog.Backdrop className="fixed inset-0 z-[60]" />
                  <AlertDialog.Popup className="absolute -top-5 left-1/2 z-[61] w-[min(calc(100vw-2.5rem),338px)] -translate-x-1/2 rounded-[8px] border border-border bg-card p-[23px] text-left shadow-md outline-none lg:w-[364px]">
                    <AlertDialog.Title className="text-lg/6 font-semibold">
                      Выйти из аккаунта
                    </AlertDialog.Title>
                    <AlertDialog.Description className="mt-2 text-sm/5 text-muted-foreground">
                      Сессия на этом устройстве будет завершена.
                    </AlertDialog.Description>
                    <div className="mt-4 flex flex-wrap justify-end gap-5 lg:gap-2">
                      <AlertDialog.Close
                        className={cn(
                          buttonVariants({ variant: 'outline' }),
                          dialogAction,
                          'border-border text-foreground hover:text-foreground',
                        )}
                      >
                        Отмена
                      </AlertDialog.Close>
                      <AlertDialog.Close
                        className={cn(
                          buttonVariants({ variant: 'ghost' }),
                          dialogAction,
                          exitStyle,
                        )}
                        onClick={() => {
                          void logout()
                        }}
                      >
                        Выйти
                      </AlertDialog.Close>
                    </div>
                  </AlertDialog.Popup>
                </AlertDialog.Portal>
              </AlertDialog.Root>
            </div>
          </div>
        </div>
      </main>
    </div>
  )
}
