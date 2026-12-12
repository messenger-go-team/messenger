import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { http, HttpResponse } from 'msw'
import { useState } from 'react'
import { MemoryRouter, Route, Routes } from 'react-router'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { login, putMyAvatar, type User } from '@/api/auth'
import { expectMainTabs } from '@/test/mainTabs'
import { AuthContext, type AuthContextValue } from '@/features/auth/auth-context'
import { __avatarCacheTestReset } from '@/features/avatar/avatarCache'
import { ProfilePage } from '@/features/profile/ProfilePage'
import { server } from '../../../mocks/server'

const ALICE: User = {
  id: '00000000-0000-4000-8000-000000000001',
  username: 'alice_1',
  created_at: '2026-01-01T00:00:00Z',
  avatar_version: null,
}

const PNG = new Blob([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], { type: 'image/png' })

afterEach(() => {
  __avatarCacheTestReset()
})

function ProfileHarness({
  initialUser,
  accessToken,
  logout = vi.fn(async () => undefined),
}: {
  initialUser: User
  accessToken: string
  logout?: AuthContextValue['logout']
}) {
  const [user, setUser] = useState(initialUser)
  const auth: AuthContextValue = {
    user,
    accessToken,
    isReady: true,
    isAuthenticated: true,
    logoutError: null,
    sessionLoadError: null,
    coordinatorEpoch: 0,
    retrySessionLoad: async () => undefined,
    login: async () => undefined,
    register: async () => undefined,
    logout,
    updateUser: (partial) => setUser((current) => ({ ...current, ...partial })),
  }
  return (
    <AuthContext.Provider value={auth}>
      <MemoryRouter initialEntries={['/profile']}>
        <Routes>
          <Route path="/profile" element={<ProfilePage />} />
          <Route path="/change-password" element={<h1>Смена пароля</h1>} />
        </Routes>
      </MemoryRouter>
    </AuthContext.Provider>
  )
}

async function renderProfile(
  logout: AuthContextValue['logout'] = vi.fn(async () => undefined),
  user: User = ALICE,
) {
  const session = await login({ username: 'alice_1', password: 'correct-horse-battery' })
  return {
    logout,
    user: userEvent.setup(),
    accessToken: session.access_token,
    ...render(
      <ProfileHarness initialUser={user} accessToken={session.access_token} logout={logout} />,
    ),
  }
}

describe('ProfilePage', () => {
  it('shows all main tabs including Later', async () => {
    await renderProfile()
    expectMainTabs(null)
  })

  it('shows username and logout confirmation dialog', async () => {
    const { user, logout } = await renderProfile()

    expect(screen.getByRole('heading', { name: 'Профиль' })).toBeInTheDocument()
    expect(screen.getByText('alice_1')).toBeInTheDocument()
    expect(screen.queryByText('@alice_1')).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Выйти' }))
    const dialog = screen.getByRole('alertdialog', { name: 'Выйти из аккаунта' })
    await user.click(within(dialog).getByRole('button', { name: 'Выйти' }))
    expect(logout).toHaveBeenCalledTimes(1)
  })

  it('moves focus into the dialog, traps Tab, and restores focus on Escape', async () => {
    const { user, logout } = await renderProfile()
    const logoutButton = screen.getByRole('button', { name: 'Выйти' })
    logoutButton.focus()
    expect(logoutButton).toHaveFocus()

    await user.keyboard('{Enter}')
    const dialog = await screen.findByRole('alertdialog')
    const cancel = within(dialog).getByRole('button', { name: 'Отмена' })
    const confirm = within(dialog).getByRole('button', { name: 'Выйти' })
    await waitFor(() => expect(cancel).toHaveFocus())

    const focusStaysInModal = () => {
      const active = document.activeElement
      expect(active).toBeTruthy()
      expect(active).not.toBe(logoutButton)
      expect(dialog.contains(active) || active?.hasAttribute('data-base-ui-focus-guard')).toBe(true)
    }

    await user.tab()
    expect(confirm).toHaveFocus()
    await user.tab()
    focusStaysInModal()
    await user.tab({ shift: true })
    focusStaysInModal()

    await user.keyboard('{Escape}')
    await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument())
    expect(logoutButton).toHaveFocus()
    expect(logout).not.toHaveBeenCalled()
  })

  it('closes the dialog via Cancel without logging out and restores focus', async () => {
    const { user, logout } = await renderProfile()
    const logoutButton = screen.getByRole('button', { name: 'Выйти' })
    await user.click(logoutButton)
    const dialog = await screen.findByRole('alertdialog')
    await user.click(within(dialog).getByRole('button', { name: 'Отмена' }))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument())
    expect(logoutButton).toHaveFocus()
    expect(logout).not.toHaveBeenCalled()
  })

  it('keeps the profile main region scrollable', async () => {
    await renderProfile()
    const main = screen.getByRole('main')
    expect(main.className).toMatch(/overflow-y-auto/)
  })

  it('opens change-password from the profile action', async () => {
    const { user } = await renderProfile()
    await user.click(screen.getByRole('link', { name: 'Сменить пароль' }))
    expect(await screen.findByRole('heading', { name: 'Смена пароля' })).toBeInTheDocument()
  })

  it('shows initials when the user has no avatar_version', async () => {
    await renderProfile()
    const avatar = screen.getByLabelText('Загрузить фото профиля').previousElementSibling
      ?.previousElementSibling as HTMLElement
    expect(avatar).toHaveTextContent('A')
    expect(avatar.querySelector('img')).toBeNull()
  })

  it('uploads a photo and shows the image after success', async () => {
    const { user } = await renderProfile()
    const input = document.querySelector('input[type="file"]') as HTMLInputElement
    expect(input).toBeTruthy()

    const file = new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], 'avatar.png', {
      type: 'image/png',
    })
    await user.upload(input, file)

    await waitFor(() => {
      expect(input.parentElement?.querySelector('img.object-cover')).toBeTruthy()
    })
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it('keeps the previous photo when upload fails', async () => {
    const session = await login({ username: 'alice_1', password: 'correct-horse-battery' })
    const uploaded = await putMyAvatar(PNG, session.access_token)
    const { user } = await renderProfile(vi.fn(async () => undefined), {
      ...ALICE,
      avatar_version: uploaded.avatar_version,
    })

    const avatarRoot = screen.getByLabelText('Загрузить фото профиля').parentElement
    await waitFor(() => {
      expect(avatarRoot?.querySelector('img.object-cover')).toBeTruthy()
    })
    const previousSrc = avatarRoot?.querySelector('img.object-cover')?.getAttribute('src')

    server.use(
      http.put('/me/avatar', () =>
        HttpResponse.json(
          { code: 'avatar_upload_busy', message: 'busy' },
          { status: 503 },
        ),
      ),
    )

    const input = document.querySelector('input[type="file"]') as HTMLInputElement
    const file = new File([new Uint8Array([0xff, 0xd8, 0xff])], 'next.jpg', {
      type: 'image/jpeg',
    })
    await user.upload(input, file)

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Сервер занят загрузкой. Попробуйте чуть позже.',
    )
    await waitFor(() => {
      expect(avatarRoot?.querySelector('img.object-cover')?.getAttribute('src')).toBe(previousSrc)
    })
  })

  it('shows a Russian error for client-side type validation', async () => {
    await renderProfile()
    const input = document.querySelector('input[type="file"]') as HTMLInputElement
    const file = new File([new Uint8Array([1, 2, 3])], 'x.gif', { type: 'image/gif' })
    fireEvent.change(input, { target: { files: [file] } })
    expect(await screen.findByRole('alert')).toHaveTextContent('Нужен JPEG или PNG.')
  })
})
