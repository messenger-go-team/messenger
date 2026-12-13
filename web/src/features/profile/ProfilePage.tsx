import { AlertDialog } from '@base-ui/react/alert-dialog'
import { Dialog } from '@base-ui/react/dialog'
import { Menu } from '@base-ui/react/menu'
import { Camera } from 'lucide-react'
import { useEffect, useId, useRef, useState, useSyncExternalStore } from 'react'
import { Link } from 'react-router'
import { deleteMyAvatar, putMyAvatar, validateAvatarFile } from '@/api/auth'
import { AppNav } from '@/components/AppNav'
import { buttonVariants } from '@/components/ui/button'
import type { User } from '@/api/auth'
import type { AuthContextValue } from '@/features/auth/auth-context'
import { useAuth } from '@/features/auth/useAuth'
import { UserAvatar } from '@/features/avatar/UserAvatar'
import { invalidateAvatarCache } from '@/features/avatar/avatarCache'
import { messageFromAvatarError } from '@/features/avatar/avatarErrors'
import { BREAKPOINTS } from '@/lib/breakpoints'
import { cn } from '@/lib/utils'

const profileAction = 'h-11 w-[145px] lg:h-8 lg:w-[130px]'
const dialogAction = 'h-11 px-4 lg:h-8 lg:px-3'
const exitStyle =
  'border-destructive bg-destructive text-white hover:bg-destructive hover:text-white hover:brightness-95 aria-expanded:bg-destructive aria-expanded:text-white dark:hover:bg-destructive'
const menuItemClass =
  'flex w-full cursor-default items-center rounded-sm px-2 py-1 text-sm outline-none select-none data-highlighted:bg-muted'
const cameraBadgeClass =
  'absolute right-0 bottom-0 inline-flex size-5 items-center justify-center rounded-full bg-sky-400 text-white shadow-sm'
/** Figma mobile/tablet sheet: полная ширина кнопок h=44, как «Сменить пароль» на compact. */
const sheetActionClass = 'h-11 w-full max-w-[312px] rounded-[8px] text-sm font-normal'

const DESKTOP_QUERY = `(min-width: ${BREAKPOINTS.desktop}px)`

function subscribeDesktop(onChange: () => void) {
  const media = window.matchMedia?.(DESKTOP_QUERY)
  if (!media) return () => undefined
  media.addEventListener('change', onChange)
  return () => media.removeEventListener('change', onChange)
}

function getDesktopSnapshot() {
  return window.matchMedia?.(DESKTOP_QUERY).matches ?? true
}

function getDesktopServerSnapshot() {
  return true
}

/** Профиль текущего пользователя (Figma 20:107 + avatar frames mobile/tablet/desktop). */
export function ProfilePage() {
  const { user, accessToken, logout, updateUser } = useAuth()
  // Remount на смене сессии сбрасывает dialog/uploading/deleting без setState-in-effect.
  return (
    <ProfilePageContent
      key={`${user?.id ?? ''}:${accessToken ?? ''}`}
      user={user}
      accessToken={accessToken}
      logout={logout}
      updateUser={updateUser}
    />
  )
}

function ProfilePageContent({
  user,
  accessToken,
  logout,
  updateUser,
}: {
  user: User | null
  accessToken: string | null
  logout: AuthContextValue['logout']
  updateUser: AuthContextValue['updateUser']
}) {
  const actionsRef = useRef<HTMLDivElement>(null)
  const fileInputRef = useRef<HTMLInputElement>(null)
  const photoTriggerRef = useRef<HTMLButtonElement>(null)
  const sheetReplaceRef = useRef<HTMLButtonElement>(null)
  const fileInputId = useId()
  const userRef = useRef(user)
  const accessTokenRef = useRef(accessToken)
  const [uploading, setUploading] = useState(false)
  const [uploadError, setUploadError] = useState<string | null>(null)
  const [deleteOpen, setDeleteOpen] = useState(false)
  const [deleting, setDeleting] = useState(false)
  const [compactSheetOpen, setCompactSheetOpen] = useState(false)
  const isDesktop = useSyncExternalStore(
    subscribeDesktop,
    getDesktopSnapshot,
    getDesktopServerSnapshot,
  )

  const hasPhoto = Boolean(user?.avatar_version?.trim())
  const compact = !isDesktop
  // Derived: closing on desktop without setState-in-effect (eslint react-hooks).
  const showCompactSheet = compact && compactSheetOpen

  useEffect(() => {
    userRef.current = user
    accessTokenRef.current = accessToken
  }, [user, accessToken])

  const sameSession = (userId: string, token: string) =>
    userRef.current?.id === userId && accessTokenRef.current === token

  const openPicker = () => {
    setUploadError(null)
    setCompactSheetOpen(false)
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

    const startedUserId = user.id
    const startedToken = accessToken
    setUploading(true)
    setUploadError(null)
    try {
      const { avatar_version } = await putMyAvatar(file, startedToken)
      // Поздний ответ после logout/смены аккаунта не трогает чужой профиль.
      if (!sameSession(startedUserId, startedToken)) return
      invalidateAvatarCache(startedUserId)
      updateUser({ avatar_version }, { expectUserId: startedUserId })
    } catch (error) {
      if (!sameSession(startedUserId, startedToken)) return
      setUploadError(messageFromAvatarError(error))
    } finally {
      if (sameSession(startedUserId, startedToken)) setUploading(false)
    }
  }

  const onConfirmDelete = async () => {
    if (!user || !accessToken || deleting) return
    const startedUserId = user.id
    const startedToken = accessToken
    setDeleting(true)
    setUploadError(null)
    try {
      await deleteMyAvatar(startedToken)
      if (!sameSession(startedUserId, startedToken)) return
      invalidateAvatarCache(startedUserId)
      updateUser({ avatar_version: null }, { expectUserId: startedUserId })
      setDeleteOpen(false)
    } catch (error) {
      if (!sameSession(startedUserId, startedToken)) return
      setUploadError(messageFromAvatarError(error, 'delete'))
      setDeleteOpen(false)
    } finally {
      if (sameSession(startedUserId, startedToken)) setDeleting(false)
    }
  }

  const openDeleteFromSheet = () => {
    setCompactSheetOpen(false)
    setDeleteOpen(true)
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
              {hasPhoto && isDesktop ? (
                <Menu.Root>
                  <Menu.Trigger
                    disabled={uploading || deleting || !accessToken}
                    aria-label="Фото профиля"
                    className={cn(
                      'relative inline-flex rounded-full outline-none focus-visible:ring-2 focus-visible:ring-ring',
                      'disabled:pointer-events-none disabled:opacity-40',
                    )}
                  >
                    <UserAvatar
                      userId={user?.id}
                      username={user?.username ?? ''}
                      avatarVersion={user?.avatar_version}
                      size="lg"
                      uploading={uploading}
                    />
                  </Menu.Trigger>
                  <Menu.Portal>
                    <Menu.Positioner side="right" align="start" sideOffset={8} className="z-[50]">
                      <Menu.Popup
                        className={cn(
                          'min-w-[10rem] rounded-lg bg-white py-1 text-foreground outline-none',
                          'shadow-[0_4px_16px_rgb(0_0_0_/0.06)]',
                        )}
                      >
                        <Menu.Item
                          className={menuItemClass}
                          onClick={() => {
                            openPicker()
                          }}
                        >
                          Заменить фото
                        </Menu.Item>
                        <Menu.Separator className="my-1 h-px bg-border" />
                        <Menu.Item
                          className={cn(menuItemClass, 'text-destructive')}
                          onClick={() => {
                            setDeleteOpen(true)
                          }}
                        >
                          Удалить фото
                        </Menu.Item>
                      </Menu.Popup>
                    </Menu.Positioner>
                  </Menu.Portal>
                </Menu.Root>
              ) : hasPhoto ? (
                <button
                  ref={photoTriggerRef}
                  type="button"
                  disabled={uploading || deleting || !accessToken}
                  aria-label="Фото профиля"
                  aria-expanded={showCompactSheet}
                  aria-haspopup="dialog"
                  onClick={() => {
                    setUploadError(null)
                    setCompactSheetOpen(true)
                  }}
                  className={cn(
                    'relative inline-flex rounded-full outline-none focus-visible:ring-2 focus-visible:ring-ring',
                    'disabled:pointer-events-none disabled:opacity-40',
                  )}
                >
                  <UserAvatar
                    userId={user?.id}
                    username={user?.username ?? ''}
                    avatarVersion={user?.avatar_version}
                    size="lg"
                    uploading={uploading}
                  />
                  <span className={cameraBadgeClass} aria-hidden>
                    <Camera className="size-3" />
                  </span>
                </button>
              ) : (
                <UserAvatar
                  userId={user?.id}
                  username={user?.username ?? ''}
                  avatarVersion={user?.avatar_version}
                  size="lg"
                  uploading={uploading}
                />
              )}
              <input
                ref={fileInputRef}
                id={fileInputId}
                type="file"
                accept="image/jpeg,image/png"
                className="sr-only"
                disabled={uploading || deleting || !accessToken}
                onChange={(event) => {
                  void onFileChange(event)
                }}
              />
              {!hasPhoto ? (
                <button
                  type="button"
                  disabled={uploading || !accessToken}
                  onClick={openPicker}
                  aria-label="Загрузить фото профиля"
                  className={cn(
                    cameraBadgeClass,
                    'opacity-100 focus-visible:opacity-100',
                    '[@media(hover:hover)_and_(pointer:fine)]:opacity-0',
                    '[@media(hover:hover)_and_(pointer:fine)]:group-hover:opacity-100',
                    '[@media(hover:hover)_and_(pointer:fine)]:group-focus-within:opacity-100',
                    'disabled:pointer-events-none disabled:opacity-40',
                  )}
                >
                  <Camera className="size-3" aria-hidden />
                </button>
              ) : null}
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

      {/* Figma mobile/tablet: Dialog sheet с focus trap. На tablet центрируем без rail 68px. */}
      <Dialog.Root
        open={showCompactSheet}
        onOpenChange={(open) => {
          if (!open) setCompactSheetOpen(false)
        }}
      >
        <Dialog.Portal>
          <Dialog.Backdrop className="fixed inset-0 z-[55] bg-[#0f172a]/10 lg:hidden md:left-[68px]" />
          <Dialog.Popup
            initialFocus={sheetReplaceRef}
            finalFocus={photoTriggerRef}
            aria-modal="true"
            className="fixed inset-x-0 bottom-[68px] z-[56] flex flex-col items-center gap-2 border-0 bg-transparent p-0 px-6 shadow-none outline-none md:bottom-8 md:left-[68px] lg:hidden"
          >
            <Dialog.Title className="sr-only">Действия с фото</Dialog.Title>
            <button
              ref={sheetReplaceRef}
              type="button"
              disabled={uploading || !accessToken}
              className={cn(buttonVariants({ variant: 'outline' }), sheetActionClass)}
              onClick={openPicker}
            >
              Заменить фото
            </button>
            <button
              type="button"
              disabled={uploading || deleting || !accessToken}
              className={cn(buttonVariants({ variant: 'ghost' }), sheetActionClass, exitStyle)}
              onClick={openDeleteFromSheet}
            >
              Удалить фото
            </button>
          </Dialog.Popup>
        </Dialog.Portal>
      </Dialog.Root>

      <AlertDialog.Root open={deleteOpen} onOpenChange={setDeleteOpen}>
        <AlertDialog.Portal>
          <AlertDialog.Backdrop className="fixed inset-0 z-[60] bg-black/40" />
          <AlertDialog.Popup className="fixed top-1/2 left-1/2 z-[61] w-[min(calc(100vw-2.5rem),338px)] -translate-x-1/2 -translate-y-1/2 rounded-[8px] border border-border bg-card p-6 text-left shadow-[0_4px_16px_rgb(0_0_0_/0.06)] outline-none md:w-[min(calc(100vw-3rem),364px)]">
            <AlertDialog.Title className="text-lg/6 font-semibold">
              Удалить фотографию
            </AlertDialog.Title>
            <div className="mt-4 flex flex-wrap justify-end gap-2">
              <AlertDialog.Close
                className={cn(
                  buttonVariants({ variant: 'outline' }),
                  dialogAction,
                  'border-border text-foreground hover:text-foreground',
                )}
                disabled={deleting}
              >
                Отмена
              </AlertDialog.Close>
              <button
                type="button"
                className={cn(buttonVariants({ variant: 'ghost' }), dialogAction, exitStyle)}
                disabled={deleting}
                onClick={() => {
                  void onConfirmDelete()
                }}
              >
                Удалить
              </button>
            </div>
          </AlertDialog.Popup>
        </AlertDialog.Portal>
      </AlertDialog.Root>
    </div>
  )
}
