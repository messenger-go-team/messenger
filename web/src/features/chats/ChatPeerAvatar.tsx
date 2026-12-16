import { useRef, useState } from 'react'
import { UserAvatar, type LoadedAvatarPhoto } from '@/features/avatar/UserAvatar'
import { PhotoViewerDialog } from '@/features/photo-viewer/PhotoViewerDialog'
import { usePhotoViewerGestures } from '@/features/photo-viewer/usePhotoViewerGestures'

interface ChatPeerAvatarProps {
  userId: string | null | undefined
  username: string
  avatarVersion?: string | null
  allowOpen: boolean
}

export function ChatPeerAvatar({
  userId,
  username,
  avatarVersion,
  allowOpen,
}: ChatPeerAvatarProps) {
  const trigger = useRef<HTMLButtonElement>(null)
  const [photo, setPhoto] = useState<LoadedAvatarPhoto>()
  const { touchBindings, reset } = usePhotoViewerGestures({
    onDismiss: close,
    dismissOnAnyTouch: true,
  })

  function close() {
    reset()
    setPhoto(undefined)
  }

  return (
    <>
      <UserAvatar
        userId={userId}
        username={username}
        avatarVersion={avatarVersion}
        onPhotoOpen={
          allowOpen
            ? (button, loaded) => {
                trigger.current = button
                setPhoto(loaded)
              }
            : undefined
        }
      />
      <PhotoViewerDialog
        open={allowOpen && Boolean(photo)}
        single
        title={`Фото профиля: ${username}`}
        ratio={photo?.ratio}
        trigger={trigger}
        onClose={close}
      >
        {photo ? (
          <div className="attachment-photo-stage" {...touchBindings}>
            <div className="attachment-photo-image">
              <img
                src={photo.src}
                alt={`Аватар пользователя ${username}`}
                draggable={false}
                data-ready
                onError={close}
              />
            </div>
          </div>
        ) : null}
      </PhotoViewerDialog>
    </>
  )
}
