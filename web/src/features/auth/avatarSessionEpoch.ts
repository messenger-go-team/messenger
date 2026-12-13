type AvatarOperation = 'upload' | 'delete'

let epoch = 0
let operation: AvatarOperation | null = null
const listeners = new Set<() => void>()

function setOperation(next: AvatarOperation | null): void {
  if (operation === next) return
  operation = next
  for (const listener of listeners) listener()
}

export function currentAvatarSessionEpoch(): number {
  return epoch
}

/** Смена сессии освобождает блокировку до публикации нового пользователя. */
export function bumpAvatarSessionEpoch(): void {
  epoch += 1
  setOperation(null)
}

export function matchesAvatarSessionEpoch(started: number): boolean {
  return epoch === started
}

export function getAvatarOperation(): AvatarOperation | null {
  return operation
}

export function subscribeAvatarOperation(listener: () => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

/** Один PUT или DELETE на сессию, включая переходы между страницами. */
export function beginAvatarOperation(next: AvatarOperation): number | null {
  if (operation !== null) return null
  const started = epoch
  setOperation(next)
  return started
}

export function finishAvatarOperation(started: number): void {
  if (matchesAvatarSessionEpoch(started)) setOperation(null)
}
