import messageSound from './sms.mp3'
import reminderSound from './napominanie.mp3'

const urls = { message: messageSound, later: reminderSound }
export type SoundKind = keyof typeof urls

// Only two preferences per account. No message content, sound history or credentials.
const localFallback = new Map<string, boolean>()
const changed = 'tiding:sound-preference'

function soundKey(owner: string, kind: SoundKind): string {
  return `tiding:sound:${owner}:${kind}`
}

export function soundEnabled(owner: string, kind: SoundKind): boolean {
  const key = soundKey(owner, kind)
  if (localFallback.has(key)) return localFallback.get(key)!
  try {
    return localStorage.getItem(key) !== 'off'
  } catch {
    return true
  }
}

export function setSoundEnabled(owner: string, kind: SoundKind, enabled: boolean) {
  const key = soundKey(owner, kind)
  try {
    localStorage.setItem(key, enabled ? 'on' : 'off')
    localFallback.delete(key)
  } catch {
    localFallback.set(key, enabled)
  }
  window.dispatchEvent(new Event(changed))
}

export function subscribeSoundPreferences(listener: () => void) {
  window.addEventListener('storage', listener)
  window.addEventListener(changed, listener)
  return () => {
    window.removeEventListener('storage', listener)
    window.removeEventListener(changed, listener)
  }
}

export interface ForegroundSounds {
  incoming: (chatId: string) => void
  due: () => void
  openChat: (chatId: string) => () => void
}

/** One player per signed-in session. Hidden tabs never compete with OS notifications. */
export function createForegroundSounds(owner: string) {
  let context: AudioContext | undefined
  let openChat: string | undefined
  const samples = new Map<SoundKind, Promise<AudioBuffer>>()
  function load(ctx: AudioContext, kind: SoundKind) {
    const cached = samples.get(kind)
    if (cached) return cached
    const sample = fetch(urls[kind]).then(async (response) => {
      if (!response.ok) throw new Error('Sound unavailable')
      return ctx.decodeAudioData(await response.arrayBuffer())
    })
    samples.set(kind, sample)
    void sample.catch(() => {
      if (samples.get(kind) === sample) samples.delete(kind)
    })
    return sample
  }

  function unlock() {
    if (typeof AudioContext === 'undefined') return
    try {
      const ctx = (context ??= new AudioContext())
      if (ctx.state !== 'running') void ctx.resume().catch(() => undefined)
      load(ctx, 'message')
      load(ctx, 'later')
    } catch {
      // Autoplay rules or unavailable audio must not affect login or messaging.
    }
  }

  function canPlay(kind: SoundKind, chatId?: string) {
    return (
      !document.hidden &&
      document.hasFocus() &&
      soundEnabled(owner, kind) &&
      (kind !== 'message' || openChat !== chatId?.toLowerCase())
    )
  }

  async function play(kind: SoundKind, chatId?: string) {
    const ctx = context
    if (!ctx || ctx.state !== 'running' || !canPlay(kind, chatId)) return
    const start = performance.now()
    const sample = await load(ctx, kind)
    if (
      context !== ctx ||
      ctx.state !== 'running' ||
      performance.now() - start > 2000 ||
      !canPlay(kind, chatId)
    )
      return
    const player = ctx.createBufferSource()
    player.buffer = sample
    player.connect(ctx.destination)
    player.start()
  }

  return {
    listen() {
      const gestures = ['click', 'pointerup', 'keydown']
      for (const event of gestures) window.addEventListener(event, unlock, true)
      return () => {
        for (const event of gestures) window.removeEventListener(event, unlock, true)
        const previous = context
        context = undefined
        samples.clear()
        if (previous) void previous.close().catch(() => undefined)
      }
    },
    incoming(chatId: string) {
      void play('message', chatId).catch(() => undefined)
    },
    due() {
      void play('later').catch(() => undefined)
    },
    openChat(chatId: string) {
      const id = chatId.toLowerCase()
      openChat = id
      return () => {
        if (openChat === id) openChat = undefined
      }
    },
  }
}
