/**
 * Счётчик сессии для запоздалых PUT/DELETE аватара.
 * Увеличивается синхронно при смене пользователя или токена, до повторного рендера.
 */
let epoch = 0

export function currentAvatarSessionEpoch(): number {
  return epoch
}

export function bumpAvatarSessionEpoch(): void {
  epoch += 1
}

export function matchesAvatarSessionEpoch(started: number): boolean {
  return epoch === started
}
