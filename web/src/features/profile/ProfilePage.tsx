import { AlertDialog } from '@base-ui/react/alert-dialog'
import { Camera } from 'lucide-react'
import { useId, useRef, useState } from 'react'
import { Link } from 'react-router'
import { putMyAvatar, validateAvatarFile } from '@/api/auth'
import { AppNav } from '@/components/AppNav'
import { buttonVariants } from '@/components/ui/button'
import { useAuth } from '@/features/auth/useAuth'
import { UserAvatar } from '@/features/avatar/UserAvatar'
import { invalidateAvatarCache } from '@/features/avatar/avatarCache'
import { messageFromAvatarError } from '@/features/avatar/avatarErrors'
import { cn } from '@/lib/utils'

const profileAction = 'h-11 w-[145px] lg:h-8 lg:w-[130px]'
const dialogAction = 'h-11 px-4 lg:h-8 lg:px-3'
const exitStyle =
  'border-destructive bg-destructive text-white hover:bg-destructive hover:text-white hover:brightness-95 aria-expanded:bg-destructive aria-expanded:text-white dark:hover:bg-destructive'

/** Профиль текущего пользователя (Figma 20:107 + avatar frames). */
export function ProfilePage() {
  const { user, accessToken, logout, updateUser } = useAuth()
  const actionsRef = useRef<HTMLDivElement>(null)
  const fileInputRef = useRef<HTMLInputElement>(null)
  const fileInputId = useId()
  const [uploading, setUploading] = useState(false)
  const [uploadError, setUploadError] = useState<string | null>(null)

  const openPicker = () => {
    setUploadError(null)
    fileInputRef.current?.click()
  }

  const onFileChange = async (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0]
    event.target.value = ''
    if (!file || !user || !accessToken) return

    const validation = validateAvatarFile(file)
    if (!validation.ok) {
      setUploadError(validation.message)
      return
    }

    setUploading(true)
    setUploadError(null)
    try {
      const { avatar_version } = await putMyAvatar(file, accessToken)
      invalidateAvatarCache(user.id)
      updateUser({ avatar_version })
    } catch (error) {
      setUploadError(messageFromAvatarError(error))
    } finally {
      setUploading(false)
    }
  }

  return (
    <div className="flex h-full min-h-0 flex-col overflow-hidden bg-background text-foreground md:flex-row">
      <AppNav active="profile" className="order-last md:order-first" />

      <main className="min-h-0 min-w-0 flex-1 overflow-y-auto overscroll-y-contain bg-card lg:grid lg:grid-cols-[344px_minmax(0,1fr)]">
        <header className="lg:border-r lg:border-border">
          <h1 className="flex h-[152px] items-center border-b border-border px-4 pt-12 text-lg/6 font-semibold md:h-[132px] md:px-6 md:pt-6 lg:h-[108px] lg:justify-center lg:p-0">
            Профиль
          </h1>
        </header>

        <div className="flex flex-col items-center px-5 pt-10 pb-8 lg:bg-background lg:py-6">
          <div className="flex w-full max-w-[344px] flex-col items-center text-center lg:my-auto lg:rounded-lg lg:bg-card lg:p-10">
            <div className="group relative">
              <UserAvatar
                userId={user?.id}
                username={user?.username ?? ''}
                avatarVersion={user?.avatar_version}
                size="lg"
                uploading={uploading}
              />
              <input
                ref={fileInputRef}
                id={fileInputId}
                type="file"
                accept="image/jpeg,image/png"
                className="sr-only"
                disabled={uploading || !accessToken}
                onChange={(event) => {
                  void onFileChange(event)
                }}
              />
              <button
                type="button"
                disabled={uploading || !accessToken}
                onClick={openPicker}
                aria-label="Загрузить фото профиля"
                className={cn(
                  'absolute right-0 bottom-0 inline-flex size-5 items-center justify-center rounded-full bg-sky-400 text-white shadow-sm',
                  'opacity-100 focus-visible:opacity-100',
                  '[@media(hover:hover)_and_(pointer:fine)]:opacity-0',
                  '[@media(hover:hover)_and_(pointer:fine)]:group-hover:opacity-100',
                  '[@media(hover:hover)_and_(pointer:fine)]:group-focus-within:opacity-100',
                  'disabled:pointer-events-none disabled:opacity-40',
                )}
              >
                <Camera className="size-3" aria-hidden />
              </button>
            </div>
            {uploadError ? (
              <p className="mt-3 max-w-full text-sm text-destructive" role="alert">
                {uploadError}
              </p>
            ) : null}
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
