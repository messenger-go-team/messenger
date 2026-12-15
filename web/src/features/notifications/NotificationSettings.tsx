import { useState, useSyncExternalStore } from 'react'
import { PushControl } from './PushControl'
import { setSoundEnabled, soundEnabled, subscribeSoundPreferences, type SoundKind } from './sounds'

function SoundControl({ kind, label, owner }: { kind: SoundKind; label: string; owner: string }) {
  const enabled = useSyncExternalStore(subscribeSoundPreferences, () => soundEnabled(owner, kind))
  return (
    <label className="flex min-h-11 cursor-pointer items-center justify-between gap-3 text-sm">
      {label}
      <input
        type="checkbox"
        className="size-5 shrink-0 accent-teal-600"
        checked={enabled}
        onChange={(event) => setSoundEnabled(owner, kind, event.target.checked)}
      />
    </label>
  )
}

export function NotificationSettings({ owner }: { owner: string }) {
  const [expanded, setExpanded] = useState(false)
  return (
    <details
      onToggle={(event) => setExpanded(event.currentTarget.open)}
      className="mt-4 w-full rounded-lg border border-border px-3 text-left"
    >
      <summary className="cursor-pointer py-3 text-sm font-medium">Уведомления</summary>
      {expanded ? (
        <div className="border-t border-border py-2">
          <SoundControl kind="message" owner={owner} label="Звук сообщений" />
          <SoundControl kind="later" owner={owner} label="Звук «Вернуться позже»" />
          <p className="pb-2 text-xs leading-4 text-muted-foreground">
            Звуки работают в активной вкладке после первого нажатия. В открытом чате входящие не
            звучат.
          </p>
          <PushControl />
        </div>
      ) : null}
    </details>
  )
}
