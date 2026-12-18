import { useRef, useState } from 'react'
import { UserAvatar, type LoadedAvatarPhoto } from '@/features/avatar/UserAvatar'
import { AvatarPhotoViewer } from '@/features/avatar/AvatarPhotoViewer'

interface ChatPeerAvatarProps {
  userId: string | null | undefined
  username: string
  avatarVersion?: string | null
  allowOpen: boolean
  className?: string
}

export function ChatPeerAvatar({
  userId,
  username,
  avatarVersion,
  allowOpen,
  className,
}: ChatPeerAvatarProps) {
  const trigger = useRef<HTMLButtonElement>(null)
  const [photo, setPhoto] = useState<LoadedAvatarPhoto>()
  return (
    <>
      <UserAvatar
        userId={userId}
        username={username}
        avatarVersion={avatarVersion}
        className={className}
        onPhotoOpen={
          allowOpen
            ? (button, loaded) => {
                trigger.current = button
                setPhoto(loaded)
              }
            : undefined
        }
      />
      <AvatarPhotoViewer
        photo={allowOpen ? photo : undefined}
        username={username}
        trigger={trigger}
        onClose={() => setPhoto(undefined)}
      />
    </>
  )
}
