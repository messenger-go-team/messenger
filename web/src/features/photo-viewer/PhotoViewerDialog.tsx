import { Dialog } from '@base-ui/react/dialog'
import { ArrowLeft, X } from 'lucide-react'
import {
  useRef,
  type CSSProperties,
  type KeyboardEventHandler,
  type ReactNode,
  type RefObject,
} from 'react'
import { useTwaBack } from '@/android/useTwaBack'
import { cn } from '@/lib/utils'
import '@/features/attachments/attachments.css'

interface PhotoViewerDialogProps {
  open: boolean
  title: string
  trigger: RefObject<HTMLButtonElement | null>
  onClose: () => void
  ratio?: number
  single?: boolean
  toolbar?: ReactNode
  backdropRef?: RefObject<HTMLDivElement | null>
  onKeyDown?: KeyboardEventHandler<HTMLDivElement>
  children?: ReactNode
}

export function PhotoViewerDialog({
  open,
  title,
  trigger,
  onClose,
  ratio,
  single,
  toolbar,
  backdropRef,
  onKeyDown,
  children,
}: PhotoViewerDialogProps) {
  const closeRef = useRef<HTMLButtonElement>(null)
  useTwaBack(open, 80, onClose)

  return (
    <Dialog.Root
      open={open}
      onOpenChange={(next) => {
        if (!next) onClose()
      }}
    >
      <Dialog.Portal>
        <Dialog.Backdrop
          ref={backdropRef}
          className={cn('attachment-photo-backdrop', single && 'attachment-photo-backdrop-single')}
        />
        <Dialog.Popup
          className={cn('attachment-photo-viewer', single && 'attachment-photo-viewer-single')}
          data-panorama={ratio !== undefined && ratio >= 2.5 ? '' : undefined}
          style={ratio ? ({ '--attachment-photo-ratio': ratio } as CSSProperties) : undefined}
          initialFocus={closeRef}
          finalFocus={() => (trigger.current?.isConnected ? trigger.current : false)}
          onKeyDown={onKeyDown}
        >
          <Dialog.Title className="sr-only">{title}</Dialog.Title>
          {open ? (
            <>
              <header className="attachment-photo-toolbar">
                <Dialog.Close
                  type="button"
                  className="attachment-action attachment-photo-close"
                  aria-label="Закрыть просмотр фото"
                  ref={closeRef}
                >
                  <ArrowLeft className="attachment-photo-close-touch" aria-hidden="true" />
                  <X className="attachment-photo-close-desktop" aria-hidden="true" />
                </Dialog.Close>
                {toolbar}
              </header>
              {children}
            </>
          ) : null}
        </Dialog.Popup>
      </Dialog.Portal>
    </Dialog.Root>
  )
}
