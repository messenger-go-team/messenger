import { act, render, screen, waitFor } from '@testing-library/react'
import { http, HttpResponse } from 'msw'
import { afterEach, describe, expect, it } from 'vitest'
import { login, putMyAvatar, type User } from '@/api/auth'
import { AuthContext, type AuthContextValue } from '@/features/auth/auth-context'
import { UserAvatar } from '@/features/avatar/UserAvatar'
import { __avatarCacheTestReset } from '@/features/avatar/avatarCache'
import { server } from '../../../mocks/server'

const ALICE: User = {
  id: '00000000-0000-4000-8000-000000000001',
  username: 'alice_1',
  created_at: '2026-01-01T00:00:00Z',
}

const PNG = new Blob([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], { type: 'image/png' })

afterEach(() => {
  __avatarCacheTestReset()
})

async function authWithToken(user: User = ALICE): Promise<AuthContextValue> {
  const session = await login({ username: 'alice_1', password: 'correct-horse-battery' })
  return {
    user,
    accessToken: session.access_token,
    isReady: true,
    isAuthenticated: true,
    logoutError: null,
    sessionLoadError: null,
    coordinatorEpoch: 0,
    retrySessionLoad: async () => undefined,
    login: async () => undefined,
    register: async () => undefined,
    logout: async () => undefined,
    updateUser: () => undefined,
  }
}

describe('UserAvatar', () => {
  it('shows initials when avatar_version is missing', async () => {
    const auth = await authWithToken()
    render(
      <AuthContext.Provider value={auth}>
        <UserAvatar userId={ALICE.id} username="alice_1" avatarVersion={null} />
      </AuthContext.Provider>,
    )
    expect(screen.getByText('A')).toBeInTheDocument()
    expect(screen.queryByRole('img')).not.toBeInTheDocument()
  })

  it('shows the photo when avatar_version is set', async () => {
    const auth = await authWithToken()
    const uploaded = await putMyAvatar(PNG, auth.accessToken!)
    render(
      <AuthContext.Provider value={auth}>
        <UserAvatar
          userId={ALICE.id}
          username="alice_1"
          avatarVersion={uploaded.avatar_version}
          compactContactFallback
        />
      </AuthContext.Provider>,
    )
    await waitFor(() => {
      const photo = document.querySelector('img')
      expect(photo).toBeTruthy()
      expect(photo?.parentElement?.className).not.toMatch(/max-lg:bg/)
    })
  })

  it('falls back to initials when GET avatar fails', async () => {
    const auth = await authWithToken()
    server.use(
      http.get('/users/:userId/avatar', () =>
        HttpResponse.json({ code: 'avatar_not_found', message: 'missing' }, { status: 404 }),
      ),
    )
    render(
      <AuthContext.Provider value={auth}>
        <UserAvatar userId={ALICE.id} username="bob_2" avatarVersion={crypto.randomUUID()} />
      </AuthContext.Provider>,
    )
    await waitFor(() => {
      expect(screen.getByText('B')).toBeInTheDocument()
    })
    expect(document.querySelector('img')).toBeNull()
  })

  it('falls back to initials when the img element fails to decode', async () => {
    const auth = await authWithToken()
    const uploaded = await putMyAvatar(PNG, auth.accessToken!)
    render(
      <AuthContext.Provider value={auth}>
        <UserAvatar userId={ALICE.id} username="alice_1" avatarVersion={uploaded.avatar_version} />
      </AuthContext.Provider>,
    )
    const image = await waitFor(() => {
      const node = document.querySelector('img')
      expect(node).toBeTruthy()
      return node as HTMLImageElement
    })
    await act(async () => {
      image.dispatchEvent(new Event('error'))
    })
    await waitFor(() => {
      expect(screen.getByText('A')).toBeInTheDocument()
    })
    expect(document.querySelector('img')).toBeNull()
  })

  it('shows a loading spinner while uploading', async () => {
    const auth = await authWithToken()
    render(
      <AuthContext.Provider value={auth}>
        <UserAvatar userId={ALICE.id} username="alice_1" uploading />
      </AuthContext.Provider>,
    )
    expect(screen.getByTestId('avatar-loading')).toBeInTheDocument()
  })
})
