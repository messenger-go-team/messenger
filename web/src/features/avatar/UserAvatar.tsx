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

export type UserAvatarSize = keyof typeof SIZE_CLASS

export interface UserAvatarProps {
  userId: string | null | undefined
  username: string
  avatarVersion?: string | null
  size?: UserAvatarSize
  className?: string
  /** Серый круг со спиннером (загрузка фото в профиле). */
  uploading?: boolean
  /** Показывать индикатор загрузки при fetch аватара. */
  showFetchLoading?: boolean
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
  uploading = false,
  showFetchLoading = false,
}: UserAvatarProps) {
  const { accessToken } = useAuth()
  const version = avatarVersion?.trim() || null
  const letter = username.trim().charAt(0).toUpperCase() || '?'
  const [resolved, setResolved] = useState<{ version: string; src: string | null } | null>(null)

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

  return (
    <span
      aria-hidden
      className={cn(
        'relative inline-flex shrink-0 items-center justify-center overflow-hidden rounded-full',
        SIZE_CLASS[size],
        showLoading ? 'bg-slate-200' : showImage ? 'bg-muted' : 'bg-[#aee6e8]',
        !showImage && !showLoading && 'font-semibold text-slate-900',
        className,
      )}
    >
      {showImage ? (
        <img
          src={src!}
          alt=""
          className="size-full object-cover"
          onError={() => {
            if (version) setResolved({ version, src: null })
          }}
        />
      ) : showLoading ? null : (
        letter
      )}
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
