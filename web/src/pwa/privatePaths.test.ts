import { describe, expect, it } from 'vitest'
import { isPrivateHttpPath } from './privatePaths.ts'

describe('isPrivateHttpPath (#152)', () => {
  it.each([
    '/auth/login',
    '/auth/refresh',
    '/me',
    '/users/search',
    '/contacts',
    '/contacts/search',
    '/chats',
    '/groups',
    '/groups/',
    '/groups/link',
    '/groups/abc/link',
    '/chats/abc/messages',
    '/chats/abc/messages/mid/context',
    '/chats/abc/read',
    '/chats/abc/attachments',
    '/chats/abc/attachments/file-id',
    '/attachments/limits',
    '/later',
    '/notifications/push',
    '/later/id/done',
    '/ws',
    '/internal/users/x',
    '/readyz',
    '/healthz',
    '/metrics',
  ])('marks %s as private', (path) => {
    expect(isPrivateHttpPath(path)).toBe(true)
  })

  it.each([
    '/app/',
    '/app/index.html',
    '/app/assets/index-abc.js',
    '/app/manifest.webmanifest',
    '/app/icons/icon-192-v2.png',
    '/app/sw.js',
    '/app/later-ui', // не API Later
    '/groups-extra',
  ])('keeps shell path %s public', (path) => {
    expect(isPrivateHttpPath(path)).toBe(false)
  })
})
