/**
 * HTTP-пути API и служебных ручек, которые офлайн-SW не должен перехватывать и кешировать (#152).
 * Публичные location Nginx: auth / contacts / history / groups / attachments / later / ws (+ health).
 */
export const PRIVATE_PATH_PREFIXES = [
  '/auth',
  '/me',
  '/users',
  '/contacts',
  '/chats',
  '/groups',
  '/attachments',
  '/later',
  '/notifications',
  '/ws',
  '/internal',
  '/readyz',
  '/healthz',
  '/metrics',
] as const

/** True для Auth, History, Later, WS и прочих userdata/API путей (не оболочка `/app/`). */
export function isPrivateHttpPath(pathname: string): boolean {
  const path = pathname.startsWith('/') ? pathname : `/${pathname}`
  const normalized = path.length > 1 && path.endsWith('/') ? path.slice(0, -1) : path
  for (const prefix of PRIVATE_PATH_PREFIXES) {
    if (normalized === prefix || normalized.startsWith(`${prefix}/`)) return true
  }
  return false
}
