import { Loader2 } from 'lucide-react'
import { useEffect, useState } from 'react'
import { useAuth } from '@/features/auth/useAuth'
import { getAvatarObjectUrl } from '@/features/avatar/avatarCache'
import { cn } from '@/lib/utils'

const SIZE_CLASS = {
  sm: 'size-8 text-xs',
  md: 'size-10 text-sm',
  lg: 'size-14 text-2xl',
} as const

const CONTACT_FALLBACKS = [
  'max-lg:bg-[#BDECB2]',
  'max-lg:bg-[#ECCCB2]',
  'max-lg:bg-[#ECB2E4]',
  'max-lg:bg-[#ECE8B2]',
  'max-lg:bg-[#B2E8EC]',
] as const

function contactFallback(identity: string) {
  let hash = 0x811c9dc5
  for (const character of identity.toLowerCase()) {
    hash = Math.imul(hash ^ character.codePointAt(0)!, 0x01000193)
  }
  return CONTACT_FALLBACKS[(hash >>> 0) % CONTACT_FALLBACKS.length]
}

export type UserAvatarSize = keyof typeof SIZE_CLASS

export interface LoadedAvatarPhoto {
  src: string
  ratio: number
}

export interface UserAvatarProps {
  userId: string | null | undefined
  username: string
  avatarVersion?: string | null
  size?: UserAvatarSize
  className?: string
  /** Stable initial-only compact tint, used by Contacts without changing real photos. */
  compactContactFallback?: boolean
  /** Серый круг со спиннером (загрузка фото в профиле). */
  uploading?: boolean
  /** Показывать индикатор загрузки при fetch аватара. */
  showFetchLoading?: boolean
  /** Optional action for a decoded photo; fallback avatars remain non-interactive. */
  onPhotoOpen?: (trigger: HTMLButtonElement, photo: LoadedAvatarPhoto) => void
  /** Exposes the same decoded image to a parent that already owns the trigger. */
  onPhotoDecode?: (photo: LoadedAvatarPhoto | null) => void
}

/**
 * Аватар с авторизованным fetch и fallback на инициалы (нет версии / 404 / ошибка).
 * Object URL берётся из session-кэша.
 */
export function UserAvatar({
  userId,
  username,
  avatarVersion,
  size = 'md',
  className,
  compactContactFallback = false,
  uploading = false,
  showFetchLoading = false,
  onPhotoOpen,
  onPhotoDecode,
}: UserAvatarProps) {
  const { accessToken } = useAuth()
  const version = avatarVersion?.trim() || null
  const letter = username.trim().charAt(0).toUpperCase() || '?'
  const [resolved, setResolved] = useState<{ version: string; src: string | null } | null>(null)

  const [decoded, setDecoded] = useState<LoadedAvatarPhoto>()
  useEffect(() => {
    if (!userId || !version || !accessToken) return

    let cancelled = false
    void getAvatarObjectUrl(userId, version, accessToken)
      .then((url) => {
        if (!cancelled) setResolved({ version, src: url })
      })
      .catch(() => {
        if (!cancelled) setResolved({ version, src: null })
      })

    return () => {
      cancelled = true
    }
  }, [userId, version, accessToken])

  const matched = resolved?.version === version
  const src = matched ? resolved.src : null
  const fetching = Boolean(userId && version && accessToken) && !matched
  const showLoading = uploading || (showFetchLoading && fetching)
  const showImage = Boolean(src) && !uploading
  const openPhoto =
    showImage && decoded && decoded.src === src && onPhotoOpen
      ? { photo: decoded, action: onPhotoOpen }
      : undefined

  return (
    <span
      aria-hidden={openPhoto ? undefined : true}
      className={cn(
        'relative inline-flex shrink-0 items-center justify-center overflow-hidden rounded-full',
        SIZE_CLASS[size],
        showLoading ? 'bg-slate-200' : showImage ? 'bg-muted' : 'bg-[#aee6e8]',
        !showImage && !showLoading && 'font-semibold text-slate-900',
        compactContactFallback && !showImage && !showLoading && contactFallback(userId ?? username),
        className,
      )}
    >
      {showImage ? (
        <img
          src={src!}
          alt=""
          className="size-full object-cover"
          onLoad={
            onPhotoOpen || onPhotoDecode
              ? ({ currentTarget }) => {
                  const ratio = currentTarget.naturalWidth / currentTarget.naturalHeight
                  if (!Number.isFinite(ratio) || ratio <= 0) return
                  const photo = { src: src!, ratio }
                  if (onPhotoOpen) setDecoded(photo)
                  onPhotoDecode?.(photo)
                }
              : undefined
          }
          onError={() => {
            if (version) setResolved({ version, src: null })
            onPhotoDecode?.(null)
          }}
        />
      ) : showLoading ? null : (
        letter
      )}
      {openPhoto ? (
        <button
          type="button"
          className="absolute inset-0 cursor-zoom-in rounded-full touch-manipulation focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
          aria-haspopup="dialog"
          aria-label={`Открыть фото профиля: ${username}`}
          onClick={(event) => openPhoto.action(event.currentTarget, openPhoto.photo)}
        />
      ) : null}
      {showLoading ? (
        <Loader2
          className="absolute size-1/2 animate-spin text-slate-500"
          aria-hidden
          data-testid="avatar-loading"
        />
      ) : null}
    </span>
  )
}
