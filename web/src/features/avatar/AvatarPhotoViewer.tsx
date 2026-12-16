import type { RefObject } from 'react'
import type { LoadedAvatarPhoto } from '@/features/avatar/UserAvatar'
import { PhotoViewerDialog } from '@/features/photo-viewer/PhotoViewerDialog'
import { usePhotoViewerGestures } from '@/features/photo-viewer/usePhotoViewerGestures'

interface AvatarPhotoViewerProps {
  photo?: LoadedAvatarPhoto
  username: string
  trigger: RefObject<HTMLButtonElement | null>
  onClose: () => void
}

export function AvatarPhotoViewer({ photo, username, trigger, onClose }: AvatarPhotoViewerProps) {
  const { touchBindings, reset } = usePhotoViewerGestures({
    onDismiss: close,
    dismissOnAnyTouch: true,
  })

  function close() {
    reset()
    onClose()
  }

  return (
    <PhotoViewerDialog
      open={Boolean(photo)}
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
  )
}
