import { useTwaBack } from '@/android/useTwaBack'
import { AlertDialog } from '@base-ui/react/alert-dialog'
import { Dialog } from '@base-ui/react/dialog'
import { Menu } from '@base-ui/react/menu'
import { Camera, X } from 'lucide-react'
import { useId, useRef, useState, useSyncExternalStore } from 'react'
import { Link } from 'react-router'
import { deleteMyAvatar, putMyAvatar } from '@/api/auth'
import { ApiError } from '@/api/client'
import toastIcon from '@/assets/toast.svg'
import { AppNav } from '@/components/AppNav'
import { buttonVariants } from '@/components/ui/button'
import type { User } from '@/api/auth'
import type { AuthContextValue } from '@/features/auth/auth-context'
import { useAuth } from '@/features/auth/useAuth'
import { UserAvatar, type LoadedAvatarPhoto } from '@/features/avatar/UserAvatar'
import { AvatarPhotoViewer } from '@/features/avatar/AvatarPhotoViewer'
import { invalidateAvatarCache } from '@/features/avatar/avatarCache'
import { messageFromAvatarError } from '@/features/avatar/avatarErrors'
import { prepareAvatarFile } from '@/features/avatar/prepareAvatar'
import {
  beginAvatarOperation,
  currentAvatarSessionEpoch,
  finishAvatarOperation,
  getAvatarOperation,
  matchesAvatarSessionEpoch,
  subscribeAvatarOperation,
} from '@/features/auth/avatarSessionEpoch'
import { BREAKPOINTS } from '@/lib/breakpoints'
import { NotificationSettings } from '@/features/notifications/NotificationSettings'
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
/** Общий текст ошибки загрузки в макетах, без разбивки по коду API. */
const UPLOAD_ERROR_TEXT = 'Загрузка фотографии не удалась. Попробуйте еще раз'

type AvatarPreviewSource = 'menu' | 'sheet'
type AvatarPreviewRequest = { scope: string; stage: AvatarPreviewSource | 'viewer' }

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
  const sessionKey = `${user?.id ?? ''}:${currentAvatarSessionEpoch()}`

  // Ротация токена сохраняет операции текущего пользователя; смена сессии сбрасывает их.
  return (
    <ProfilePageContent
      key={sessionKey}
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
  const sheetPreviewRef = useRef<HTMLButtonElement>(null)
  const fileInputId = useId()
  const operation = useSyncExternalStore(subscribeAvatarOperation, getAvatarOperation)
  const uploading = operation === 'upload'
  const deleting = operation === 'delete'
  const [notice, setNotice] = useState<{ title: string; message: string } | null>(null)
  const [deleteOpen, setDeleteOpen] = useState(false)
  const [logoutOpen, setLogoutOpen] = useState(false)
  const [avatarMenuOpen, setAvatarMenuOpen] = useState(false)
  const [compactSheetOpen, setCompactSheetOpen] = useState(false)
  const [decodedAvatar, setDecodedAvatar] = useState<{
    version: string
    photo: LoadedAvatarPhoto
  }>()
  const [avatarPreview, setAvatarPreview] = useState<AvatarPreviewRequest>()
  const isDesktop = useSyncExternalStore(
    subscribeDesktop,
    getDesktopSnapshot,
    getDesktopServerSnapshot,
  )

  const avatarVersion = user?.avatar_version?.trim() || null
  const hasPhoto = Boolean(avatarVersion)
  const compact = !isDesktop
  const previewScope = JSON.stringify([
    avatarVersion,
    Boolean(accessToken),
    operation,
    logoutOpen,
    deleteOpen,
  ])
  if (
    avatarPreview &&
    (avatarPreview.scope !== previewScope ||
      (avatarPreview.stage === 'menu' && compact) ||
      (avatarPreview.stage === 'sheet' && !compact))
  ) {
    // Drop a pending handoff if its source was unmounted; a live viewer survives rotation.
    setAvatarPreview(undefined)
  }
  const previewStage = avatarPreview?.scope === previewScope ? avatarPreview.stage : undefined
  const availableAvatar =
    accessToken &&
    !operation &&
    !logoutOpen &&
    !deleteOpen &&
    decodedAvatar?.version === avatarVersion
      ? decodedAvatar.photo
      : undefined
  const showAvatarMenu = !compact && hasPhoto && avatarMenuOpen && !previewStage
  const showCompactSheet = compact && compactSheetOpen && !previewStage
  // Base UI finishes closing the actions on a later frame. Keep handling Back
  // until the handoff settles; once open, the viewer's higher priority wins.
  useTwaBack(showAvatarMenu || showCompactSheet || previewStage !== undefined, 60, () => {
    setAvatarPreview(undefined)
    setAvatarMenuOpen(false)
    setCompactSheetOpen(false)
  })
  useTwaBack(logoutOpen, 70, () => setLogoutOpen(false))
  useTwaBack(deleteOpen, 70, () => {
    if (!deleting) setDeleteOpen(false)
  })
  useTwaBack(notice !== null, 90, () => setNotice(null))

  function onAvatarDecode(photo: LoadedAvatarPhoto | null) {
    setDecodedAvatar(avatarVersion && photo ? { version: avatarVersion, photo } : undefined)
    if (!photo) setAvatarPreview(undefined)
  }

  function requestAvatarPreview(source: AvatarPreviewSource) {
    if (!availableAvatar) return
    setNotice(null)
    setAvatarPreview({ scope: previewScope, stage: source })
    if (source === 'menu') setAvatarMenuOpen(false)
    else setCompactSheetOpen(false)
  }

  function finishAvatarHandoff(source: AvatarPreviewSource, open: boolean) {
    if (open) return
    // Let Base UI finish unmounting the action layer before opening another modal.
    setAvatarPreview((request) =>
      request?.stage === source && request.scope === previewScope
        ? availableAvatar
          ? { ...request, stage: 'viewer' }
          : undefined
        : request,
    )
  }

  const openPicker = () => {
    setNotice(null)
    setCompactSheetOpen(false)
    fileInputRef.current?.click()
  }

  const onFileChange = async (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0]
    event.target.value = ''
    if (!file || !user || !accessToken) return

    const startedUserId = user.id
    const startedToken = accessToken
    const startedVersion = user.avatar_version ?? null
    const startedEpoch = beginAvatarOperation('upload')
    if (startedEpoch === null) return
    setNotice(null)
    try {
      const prepared = await prepareAvatarFile(file)
      if (!matchesAvatarSessionEpoch(startedEpoch)) return
      if (!prepared.ok) {
        setNotice({ title: 'Ошибка загрузки', message: UPLOAD_ERROR_TEXT })
        return
      }
      const { avatar_version } = await putMyAvatar(prepared.file, startedToken)
      // Смена аккаунта сбрасывает эпоху. Ротация токена того же пользователя — нет.
      if (!matchesAvatarSessionEpoch(startedEpoch)) return
      if (avatar_version !== startedVersion) invalidateAvatarCache(startedUserId)
      updateUser({ avatar_version }, { expectUserId: startedUserId })
    } catch {
      if (!matchesAvatarSessionEpoch(startedEpoch)) return
      setNotice({ title: 'Ошибка загрузки', message: UPLOAD_ERROR_TEXT })
    } finally {
      finishAvatarOperation(startedEpoch)
    }
  }

  const onConfirmDelete = async () => {
    if (!user || !accessToken) return
    const startedUserId = user.id
    const startedToken = accessToken
    const clearAvatar = () => {
      invalidateAvatarCache(startedUserId)
      updateUser({ avatar_version: null }, { expectUserId: startedUserId })
    }
    if (!hasPhoto) {
      setDeleteOpen(false)
      return
    }
    const startedEpoch = beginAvatarOperation('delete')
    if (startedEpoch === null) return
    setNotice(null)
    try {
      await deleteMyAvatar(startedToken)
      if (!matchesAvatarSessionEpoch(startedEpoch)) return
      clearAvatar()
      setDeleteOpen(false)
    } catch (error) {
      if (!matchesAvatarSessionEpoch(startedEpoch)) return
      if (error instanceof ApiError && error.code === 'avatar_not_found') {
        clearAvatar()
      } else {
        setNotice({
          title: 'Ошибка удаления',
          message: messageFromAvatarError(error, 'delete'),
        })
      }
      setDeleteOpen(false)
    } finally {
      finishAvatarOperation(startedEpoch)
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
          <h1
            data-slot="android-profile-title"
            // Figma Sidebar Header (mobile 1527:66808 / tablet 1527:65975): заголовок 18/24, сверху 16 (планшет 40)
            className="flex h-16 items-start border-b border-border px-4 pt-4 font-auth text-lg/6 font-semibold tracking-normal md:h-[132px] md:px-6 md:pt-10 lg:h-[108px] lg:justify-start lg:px-4 lg:pt-[17px]"
          >
            Профиль
          </h1>
        </header>

        <div className="flex flex-col items-center px-5 pt-10 pb-8 lg:bg-background lg:py-6">
          <div className="flex w-full max-w-[344px] flex-col items-center text-center lg:my-auto lg:rounded-lg lg:bg-card lg:p-10">
            <div className="group relative">
              {hasPhoto && isDesktop ? (
                <Menu.Root
                  open={showAvatarMenu}
                  onOpenChange={(open, details) => {
                    if (open && previewStage) details.cancel()
                    else setAvatarMenuOpen(open)
                  }}
                  onOpenChangeComplete={(open) => finishAvatarHandoff('menu', open)}
                >
                  <Menu.Trigger
                    ref={photoTriggerRef}
                    disabled={uploading || deleting || !accessToken}
                    openOnHover={!previewStage}
                    delay={100}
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
                      onPhotoDecode={onAvatarDecode}
                    />
                  </Menu.Trigger>
                  <Menu.Portal>
                    <Menu.Positioner side="right" align="start" sideOffset={8} className="z-[50]">
                      <Menu.Popup
                        finalFocus={() => (previewStage ? false : true)}
                        className={cn(
                          'w-[120px] rounded-lg bg-white py-1 text-foreground outline-none',
                          'shadow-[0_4px_16px_rgb(0_0_0_/0.06)]',
                        )}
                      >
                        {availableAvatar ? (
                          <Menu.Item
                            className={menuItemClass}
                            onClick={() => requestAvatarPreview('menu')}
                          >
                            Открыть фото
                          </Menu.Item>
                        ) : null}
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
              ) : compact ? (
                <button
                  ref={photoTriggerRef}
                  type="button"
                  disabled={uploading || deleting || !accessToken}
                  aria-label="Фото профиля"
                  aria-expanded={showCompactSheet}
                  aria-haspopup="dialog"
                  onClick={() => {
                    setNotice(null)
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
                    onPhotoDecode={onAvatarDecode}
                  />
                  <span
                    className={cn(
                      cameraBadgeClass,
                      !showCompactSheet &&
                        'opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 group-active:opacity-100',
                    )}
                    aria-hidden
                  >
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
              {!hasPhoto && !compact ? (
                <button
                  type="button"
                  disabled={uploading || deleting || !accessToken}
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
            {notice ? (
              <div className="pointer-events-none fixed top-1/2 left-1/2 z-[70] flex w-[min(calc(100vw-2rem),343px)] -translate-x-1/2 -translate-y-1/2 justify-center md:left-[calc(50%+34px)] lg:left-[calc(50%+196px)] lg:w-[328px]">
                <section
                  role="alert"
                  className="pointer-events-auto w-full rounded-lg border border-border bg-card p-4 text-left shadow-lg"
                >
                  <div className="flex items-start gap-2">
                    <img
                      src={toastIcon}
                      alt=""
                      width={20}
                      height={20}
                      className="size-5 shrink-0"
                    />
                    <h2 className="min-w-0 flex-1 text-sm leading-5 font-semibold">
                      {notice.title}
                    </h2>
                    <button
                      type="button"
                      aria-label="Закрыть уведомление"
                      className="inline-flex size-8 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-muted focus-visible:outline-2"
                      onClick={() => {
                        setNotice(null)
                      }}
                    >
                      <X className="size-4" aria-hidden />
                    </button>
                  </div>
                  <p className="mt-2 text-sm leading-5 text-muted-foreground">{notice.message}</p>
                </section>
              </div>
            ) : null}
            <p className="mt-4 max-w-full text-lg/6 font-semibold wrap-anywhere">
              {user?.username ?? '—'}
            </p>
            {user?.created_at ? (
              <p className="mt-1 text-sm/5 text-muted-foreground">
                с {new Date(user.created_at).toLocaleDateString('ru-RU')}
              </p>
            ) : null}

            {user ? <NotificationSettings owner={user.id} /> : null}
            <div ref={actionsRef} className="relative mt-6 flex flex-col items-center gap-4">
              <Link
                to="/change-password"
                className={cn(buttonVariants({ variant: 'outline' }), profileAction, 'font-normal')}
              >
                Сменить пароль
              </Link>
              <AlertDialog.Root open={logoutOpen} onOpenChange={setLogoutOpen}>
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
        onOpenChangeComplete={(open) => finishAvatarHandoff('sheet', open)}
      >
        <Dialog.Portal>
          <Dialog.Backdrop className="fixed inset-0 z-[55] bg-[#0f172a]/10 lg:hidden md:left-[68px]" />
          <Dialog.Popup
            initialFocus={() => sheetPreviewRef.current ?? sheetReplaceRef.current}
            finalFocus={() => (previewStage ? false : photoTriggerRef.current)}
            aria-modal="true"
            className="fixed inset-x-0 bottom-[68px] z-[56] flex flex-col items-center gap-2 border-0 bg-transparent p-0 px-6 shadow-none outline-none md:left-[68px] lg:hidden"
          >
            <Dialog.Title className="sr-only">Действия с фото</Dialog.Title>
            {availableAvatar ? (
              <button
                ref={sheetPreviewRef}
                type="button"
                className={cn(buttonVariants({ variant: 'outline' }), sheetActionClass)}
                onClick={() => requestAvatarPreview('sheet')}
              >
                Открыть фото
              </button>
            ) : null}
            <button
              ref={sheetReplaceRef}
              type="button"
              disabled={uploading || deleting || !accessToken}
              className={cn(buttonVariants({ variant: 'outline' }), sheetActionClass)}
              onClick={openPicker}
            >
              {hasPhoto ? 'Заменить фото' : 'Загрузить из галереи'}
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

      <AvatarPhotoViewer
        photo={previewStage === 'viewer' ? availableAvatar : undefined}
        username={user?.username ?? ''}
        trigger={photoTriggerRef}
        onClose={() => setAvatarPreview(undefined)}
      />

      <AlertDialog.Root open={deleteOpen} onOpenChange={setDeleteOpen}>
        <AlertDialog.Portal>
          <AlertDialog.Backdrop className="fixed inset-0 z-[60] bg-black/40" />
          <AlertDialog.Popup className="fixed top-1/2 left-1/2 z-[61] w-[245px] -translate-x-1/2 -translate-y-1/2 rounded-[8px] border border-border bg-card p-6 text-left shadow-[0_4px_16px_rgb(0_0_0_/0.06)] outline-none md:left-[calc(50%+34px)] md:max-lg:top-auto md:max-lg:bottom-[68px] md:max-lg:translate-y-0 lg:top-1/2 lg:bottom-auto lg:left-[calc(50%+196px)] lg:-translate-y-1/2">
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
