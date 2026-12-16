import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { http, HttpResponse } from 'msw'
import { useEffect, useState } from 'react'
import { Link, MemoryRouter, Route, Routes } from 'react-router'
import { afterEach, describe, expect, it, vi } from 'vitest'
import * as authAPI from '@/api/auth'
import { login, putMyAvatar, type User } from '@/api/auth'
import { expectMainTabs } from '@/test/mainTabs'
import { AuthContext, type AuthContextValue } from '@/features/auth/auth-context'
import { __avatarCacheTestReset } from '@/features/avatar/avatarCache'
import * as avatarSession from '@/features/auth/avatarSessionEpoch'
import { bumpAvatarSessionEpoch } from '@/features/auth/avatarSessionEpoch'
import { ProfilePage } from '@/features/profile/ProfilePage'
import { server } from '../../../mocks/server'

vi.mock('@/features/avatar/prepareAvatar', () => ({
  prepareAvatarFile: async (file: Blob) => {
    const { validateAvatarFile } = await import('@/api/auth')
    const validation = validateAvatarFile(file)
    if (!validation.ok) return validation
    return { ok: true as const, file }
  },
}))

const ALICE: User = {
  id: '00000000-0000-4000-8000-000000000001',
  username: 'alice_1',
  created_at: '2026-01-01T00:00:00Z',
  avatar_version: null,
}

const PNG = new Blob([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], { type: 'image/png' })

function stubDesktopMatchMedia(matchesDesktop: boolean) {
  vi.stubGlobal(
    'matchMedia',
    vi.fn((query: string) => ({
      matches: matchesDesktop && query.includes('1080'),
      media: query,
      onchange: null,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      addListener: vi.fn(),
      removeListener: vi.fn(),
      dispatchEvent: vi.fn(),
    })),
  )
}

afterEach(() => {
  __avatarCacheTestReset()
  vi.unstubAllGlobals()
})

const BOB: User = {
  id: '00000000-0000-4000-8000-000000000002',
  username: 'bob_2',
  created_at: '2026-01-01T00:00:00Z',
  avatar_version: null,
}

function ProfileHarness({
  initialUser,
  accessToken: initialAccessToken,
  logout = vi.fn(async () => undefined),
  sessionRef,
  onUpdateUser,
}: {
  initialUser: User
  accessToken: string
  logout?: AuthContextValue['logout']
  onUpdateUser?: AuthContextValue['updateUser']
  sessionRef?: { current: { setSession: (next: { user: User; accessToken: string }) => void } }
}) {
  const [user, setUser] = useState(initialUser)
  const [accessToken, setAccessToken] = useState(initialAccessToken)
  useEffect(() => {
    if (!sessionRef) return
    sessionRef.current = {
      setSession: ({ user: nextUser, accessToken: nextToken }) => {
        act(() => {
          if (user.id !== nextUser.id) bumpAvatarSessionEpoch()
          setUser(nextUser)
          setAccessToken(nextToken)
        })
      },
    }
  }, [sessionRef, user.id])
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
    updateUser: (partial, options) => {
      onUpdateUser?.(partial, options)
      setUser((current) => {
        if (!current) return current
        if (options?.expectUserId && current.id !== options.expectUserId) return current
        return { ...current, ...partial }
      })
    },
  }
  return (
    <AuthContext.Provider value={auth}>
      <MemoryRouter initialEntries={['/profile']}>
        <Routes>
          <Route path="/profile" element={<ProfilePage />} />
          <Route
            path="/change-password"
            element={
              <>
                <h1>Смена пароля</h1>
                <Link to="/profile">Вернуться в профиль</Link>
              </>
            }
          />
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

async function renderProfileWithPhoto() {
  const session = await login({ username: 'alice_1', password: 'correct-horse-battery' })
  const uploaded = await putMyAvatar(PNG, session.access_token)
  const harness = await renderProfile(
    vi.fn(async () => undefined),
    {
      ...ALICE,
      avatar_version: uploaded.avatar_version,
    },
  )
  await waitFor(() => {
    expect(screen.getByLabelText('Фото профиля').querySelector('img.object-cover')).toBeTruthy()
  })
  return { ...harness, uploaded }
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

  it('opens gallery and delete actions on a compact profile without a photo', async () => {
    stubDesktopMatchMedia(false)
    const { user } = await renderProfile()

    expect(screen.queryByLabelText('Загрузить фото профиля')).not.toBeInTheDocument()
    await user.click(screen.getByLabelText('Фото профиля'))

    const sheet = await screen.findByRole('dialog', { name: 'Действия с фото' })
    expect(within(sheet).queryByRole('button', { name: 'Открыть фото' })).toBeNull()
    expect(within(sheet).getByRole('button', { name: 'Загрузить из галереи' })).toBeInTheDocument()
    expect(within(sheet).getByRole('button', { name: 'Удалить фото' })).toBeInTheDocument()
  })

  it('shows initials and camera upload when the user has no avatar_version', async () => {
    await renderProfile()
    const camera = screen.getByLabelText('Загрузить фото профиля')
    expect(screen.queryByLabelText('Фото профиля')).not.toBeInTheDocument()
    const avatar = camera.previousElementSibling?.previousElementSibling as HTMLElement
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
      expect(screen.getByLabelText('Фото профиля').querySelector('img.object-cover')).toBeTruthy()
    })
    expect(screen.queryByLabelText('Загрузить фото профиля')).not.toBeInTheDocument()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it('opens replace/delete menu from the avatar when a photo exists (desktop)', async () => {
    stubDesktopMatchMedia(true)
    const { user } = await renderProfileWithPhoto()

    expect(screen.queryByLabelText('Загрузить фото профиля')).not.toBeInTheDocument()
    await user.click(screen.getByLabelText('Фото профиля'))
    expect(await screen.findByRole('menuitem', { name: 'Заменить фото' })).toBeInTheDocument()
    expect(screen.getByRole('menuitem', { name: 'Удалить фото' })).toBeInTheDocument()
    expect(screen.getByRole('menu').className).toContain('w-[120px]')
  })

  it('opens bottom action sheet with Figma button styles on compact widths', async () => {
    stubDesktopMatchMedia(false)
    const { user } = await renderProfileWithPhoto()

    const trigger = screen.getByLabelText('Фото профиля')
    const camera = trigger.querySelector('.bg-sky-400')
    expect(camera?.className).toContain('opacity-0')
    expect(camera?.className).toContain('group-hover:opacity-100')
    await user.click(trigger)
    expect(trigger.querySelector('.bg-sky-400')?.className).not.toContain('opacity-0')

    const sheet = await screen.findByRole('dialog', { name: 'Действия с фото' })
    expect(sheet.className).toContain('bottom-[68px]')
    expect(sheet.className).not.toContain('bottom-8')
    const replace = within(sheet).getByRole('button', { name: 'Заменить фото' })
    const remove = within(sheet).getByRole('button', { name: 'Удалить фото' })
    expect(replace.className).toMatch(/border-primary/)
    expect(replace.className).toMatch(/h-11/)
    expect(remove.className).toMatch(/bg-destructive/)
    expect(remove.className).toMatch(/text-white/)
    expect(screen.queryByRole('menuitem')).not.toBeInTheDocument()
  })

  it.each([true, false])(
    'hands focus from avatar actions to the viewer without refetching (desktop=%s)',
    async (desktop) => {
      stubDesktopMatchMedia(desktop)
      const fetchAvatar = vi.spyOn(authAPI, 'getUserAvatar')
      try {
        const { user } = await renderProfileWithPhoto()
        const trigger = screen.getByRole('button', { name: 'Фото профиля' })
        const image = trigger.querySelector('img')!
        const actions = () =>
          desktop
            ? screen.findByRole('menu')
            : screen.findByRole('dialog', { name: 'Действия с фото' })
        const actionRole = desktop ? 'menuitem' : 'button'

        await user.click(trigger)
        const actionLayer = await actions()
        expect(within(actionLayer).queryByRole(actionRole, { name: 'Открыть фото' })).toBeNull()
        Object.defineProperties(image, {
          naturalWidth: { value: 320, configurable: true },
          naturalHeight: { value: 160, configurable: true },
        })
        fireEvent.load(image)

        const open = within(actionLayer).getByRole(actionRole, { name: 'Открыть фото' })
        expect(within(actionLayer).getAllByRole(actionRole)[0]).toBe(open)
        expect(
          within(actionLayer).getByRole(actionRole, { name: 'Заменить фото' }),
        ).toBeInTheDocument()
        expect(
          within(actionLayer).getByRole(actionRole, { name: 'Удалить фото' }),
        ).toBeInTheDocument()
        expect(trigger.querySelector('button')).toBeNull()
        await user.click(open)

        const viewer = await screen.findByRole('dialog', { name: 'Фото профиля: alice_1' })
        expect(actionLayer).not.toBeInTheDocument()
        expect(screen.getAllByRole('dialog')).toEqual([viewer])
        expect(within(viewer).getByRole('img')).toHaveAttribute('src', image.getAttribute('src'))
        const close = within(viewer).getByRole('button', { name: 'Закрыть просмотр фото' })
        await waitFor(() => expect(close).toHaveFocus())
        await user.keyboard('{Escape}')
        await waitFor(() => expect(viewer).not.toBeInTheDocument())
        await waitFor(() => expect(trigger).toHaveFocus())
        expect(fetchAvatar).toHaveBeenCalledTimes(1)
      } finally {
        fetchAvatar.mockRestore()
      }
    },
  )

  it.each([true, false])(
    'cancels the pending avatar viewer on Android Back during handoff (desktop=%s)',
    async (desktop) => {
      stubDesktopMatchMedia(desktop)
      const watchers: BackWatcher[] = []
      class BackWatcher extends EventTarget {
        destroy = vi.fn()

        constructor() {
          super()
          watchers.push(this)
        }
      }
      vi.stubGlobal('CloseWatcher', BackWatcher)
      document.documentElement.setAttribute('data-android-pilot', '')
      let finishExit = () => {}
      try {
        const { user } = await renderProfileWithPhoto()
        const trigger = screen.getByRole('button', { name: 'Фото профиля' })
        const image = trigger.querySelector('img')!
        Object.defineProperties(image, {
          naturalWidth: { value: 320, configurable: true },
          naturalHeight: { value: 160, configurable: true },
        })
        fireEvent.load(image)
        await user.click(trigger)
        const actions = desktop
          ? await screen.findByRole('menu')
          : await screen.findByRole('dialog', { name: 'Действия с фото' })

        // Hold the Base UI close completion so Back lands during the handoff.
        const exit = new Promise<void>((resolve) => {
          finishExit = resolve
        })
        Object.defineProperty(actions, 'getAnimations', {
          value: () => [{ finished: exit }],
        })
        await user.click(
          within(actions).getByRole(desktop ? 'menuitem' : 'button', { name: 'Открыть фото' }),
        )
        expect(actions).toHaveAttribute('data-ending-style')
        const viewer = { name: 'Фото профиля: alice_1' }
        expect(screen.queryByRole('dialog', viewer)).toBeNull()
        expect(watchers).toHaveLength(1)
        expect(watchers[0].destroy).not.toHaveBeenCalled()

        await act(() => {
          watchers[0].dispatchEvent(new Event('close'))
        })
        await act(() => finishExit())
        await waitFor(() => {
          expect(actions).not.toBeInTheDocument()
          expect(trigger).toHaveFocus()
        })
        expect(screen.queryByRole('dialog', viewer)).toBeNull()
        expect(watchers).toHaveLength(1)
      } finally {
        finishExit()
        document.documentElement.removeAttribute('data-android-pilot')
      }
    },
  )

  it('closes the profile viewer when an operation or avatar version changes', async () => {
    stubDesktopMatchMedia(true)
    const session = await login({ username: 'alice_1', password: 'correct-horse-battery' })
    const uploaded = await putMyAvatar(PNG, session.access_token)
    const sessionRef: {
      current: { setSession: (next: { user: User; accessToken: string }) => void }
    } = { current: { setSession: () => undefined } }
    const user = userEvent.setup()
    render(
      <ProfileHarness
        initialUser={{ ...ALICE, avatar_version: uploaded.avatar_version }}
        accessToken={session.access_token}
        sessionRef={sessionRef}
      />,
    )
    const trigger = screen.getByRole('button', { name: 'Фото профиля' })
    const loadAvatar = async () => {
      const image = await waitFor(() => {
        const found = trigger.querySelector('img')
        expect(found).toBeInstanceOf(HTMLImageElement)
        return found!
      })
      Object.defineProperties(image, {
        naturalWidth: { value: 320, configurable: true },
        naturalHeight: { value: 160, configurable: true },
      })
      fireEvent.load(image)
    }
    const viewerName = { name: 'Фото профиля: alice_1' }
    const showViewer = async () => {
      await user.click(trigger)
      await user.click(await screen.findByRole('menuitem', { name: 'Открыть фото' }))
      return screen.findByRole('dialog', viewerName)
    }
    await loadAvatar()
    const first = await showViewer()
    let epoch: number | null = null
    act(() => {
      epoch = avatarSession.beginAvatarOperation('upload')
    })
    expect(epoch).not.toBeNull()
    try {
      await waitFor(() => expect(first).not.toBeInTheDocument())
    } finally {
      act(() => avatarSession.finishAvatarOperation(epoch!))
    }
    expect(screen.queryByRole('dialog', viewerName)).toBeNull()

    await loadAvatar()
    const second = await showViewer()
    sessionRef.current.setSession({
      user: { ...ALICE, avatar_version: crypto.randomUUID() },
      accessToken: session.access_token,
    })
    await waitFor(() => expect(second).not.toBeInTheDocument())
    expect(screen.queryByRole('dialog', viewerName)).toBeNull()
  })

  it('replaces the photo via the menu action', async () => {
    stubDesktopMatchMedia(true)
    const { user } = await renderProfileWithPhoto()
    const input = document.querySelector('input[type="file"]') as HTMLInputElement
    const clickSpy = vi.spyOn(input, 'click')

    await user.click(screen.getByLabelText('Фото профиля'))
    await user.click(await screen.findByRole('menuitem', { name: 'Заменить фото' }))
    expect(clickSpy).toHaveBeenCalled()

    const file = new File([new Uint8Array([0xff, 0xd8, 0xff])], 'next.jpg', {
      type: 'image/jpeg',
    })
    await user.upload(input, file)

    await waitFor(() => {
      expect(screen.getByLabelText('Фото профиля').querySelector('img.object-cover')).toBeTruthy()
    })
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it('deletes the photo after confirmation and shows initials again', async () => {
    stubDesktopMatchMedia(true)
    const { user } = await renderProfileWithPhoto()

    await user.click(screen.getByLabelText('Фото профиля'))
    await user.click(await screen.findByRole('menuitem', { name: 'Удалить фото' }))

    const dialog = await screen.findByRole('alertdialog', { name: 'Удалить фотографию' })
    expect(dialog.className).toContain('w-[245px]')
    expect(dialog.className).toContain('lg:left-[calc(50%+196px)]')
    expect(dialog.className).toContain('md:max-lg:bottom-[68px]')
    await user.click(within(dialog).getByRole('button', { name: 'Удалить' }))

    await waitFor(() => {
      expect(screen.getByLabelText('Загрузить фото профиля')).toBeInTheDocument()
    })
    expect(screen.queryByLabelText('Фото профиля')).not.toBeInTheDocument()
    const camera = screen.getByLabelText('Загрузить фото профиля')
    const avatar = camera.previousElementSibling?.previousElementSibling as HTMLElement
    expect(avatar).toHaveTextContent('A')
    expect(avatar.querySelector('img')).toBeNull()
  })

  it('clears the stale profile photo when it was already deleted elsewhere', async () => {
    stubDesktopMatchMedia(true)
    const { user } = await renderProfileWithPhoto()

    server.use(
      http.delete('/me/avatar', () =>
        HttpResponse.json({ code: 'avatar_not_found', message: 'missing' }, { status: 404 }),
      ),
    )

    await user.click(screen.getByLabelText('Фото профиля'))
    await user.click(await screen.findByRole('menuitem', { name: 'Удалить фото' }))
    const dialog = await screen.findByRole('alertdialog', { name: 'Удалить фотографию' })
    await user.click(within(dialog).getByRole('button', { name: 'Удалить' }))

    const uploadTrigger = await screen.findByLabelText('Загрузить фото профиля')
    const avatar = uploadTrigger.previousElementSibling?.previousElementSibling as HTMLElement
    expect(avatar).toHaveTextContent('A')
    expect(avatar.querySelector('img')).toBeNull()
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it('keeps the photo and shows an error when delete fails', async () => {
    stubDesktopMatchMedia(true)
    const { user } = await renderProfileWithPhoto()

    server.use(
      http.delete('/me/avatar', () =>
        HttpResponse.json({ code: 'internal_error', message: 'failed' }, { status: 500 }),
      ),
    )

    await user.click(screen.getByLabelText('Фото профиля'))
    await user.click(await screen.findByRole('menuitem', { name: 'Удалить фото' }))
    const dialog = await screen.findByRole('alertdialog', { name: 'Удалить фотографию' })
    await user.click(within(dialog).getByRole('button', { name: 'Удалить' }))

    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent('Ошибка удаления')
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument()
    const avatar = screen.getByLabelText('Фото профиля')
    expect(avatar.querySelector('img.object-cover')).toBeTruthy()
    expect(screen.queryByLabelText('Загрузить фото профиля')).not.toBeInTheDocument()
  })

  it('deletes via compact sheet then confirmation dialog', async () => {
    stubDesktopMatchMedia(false)
    const { user } = await renderProfileWithPhoto()

    await user.click(screen.getByLabelText('Фото профиля'))
    await user.click(
      within(await screen.findByRole('dialog', { name: 'Действия с фото' })).getByRole('button', {
        name: 'Удалить фото',
      }),
    )

    const dialog = await screen.findByRole('alertdialog', { name: 'Удалить фотографию' })
    await user.click(within(dialog).getByRole('button', { name: 'Удалить' }))

    await waitFor(() => {
      const avatar = screen.getByLabelText('Фото профиля')
      expect(avatar.querySelector('img')).toBeNull()
      expect(avatar).toHaveTextContent('A')
    })
    expect(screen.queryByLabelText('Загрузить фото профиля')).not.toBeInTheDocument()
  })

  it('keeps the photo when delete is cancelled', async () => {
    stubDesktopMatchMedia(true)
    const { user } = await renderProfileWithPhoto()

    await user.click(screen.getByLabelText('Фото профиля'))
    await user.click(await screen.findByRole('menuitem', { name: 'Удалить фото' }))

    const dialog = await screen.findByRole('alertdialog', { name: 'Удалить фотографию' })
    await user.click(within(dialog).getByRole('button', { name: 'Отмена' }))

    await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument())
    expect(screen.getByLabelText('Фото профиля').querySelector('img.object-cover')).toBeTruthy()
    expect(screen.queryByLabelText('Загрузить фото профиля')).not.toBeInTheDocument()
  })

  it('keeps the previous photo when upload fails', async () => {
    const { user } = await renderProfileWithPhoto()

    const avatarRoot = screen.getByLabelText('Фото профиля')
    const previousSrc = avatarRoot.querySelector('img.object-cover')?.getAttribute('src')

    server.use(
      http.put('/me/avatar', () =>
        HttpResponse.json({ code: 'avatar_upload_busy', message: 'busy' }, { status: 503 }),
      ),
    )

    const input = document.querySelector('input[type="file"]') as HTMLInputElement
    const file = new File([new Uint8Array([0xff, 0xd8, 0xff])], 'next.jpg', {
      type: 'image/jpeg',
    })
    await user.upload(input, file)

    const alert = await screen.findByRole('alert')
    expect(alert.parentElement?.className).toContain('top-1/2')
    expect(alert.parentElement?.className).toContain('w-[min(calc(100vw-2rem),343px)]')
    expect(alert).toHaveTextContent('Ошибка загрузки')
    expect(alert).toHaveTextContent('Загрузка фотографии не удалась. Попробуйте еще раз')
    await user.click(screen.getByRole('button', { name: 'Закрыть уведомление' }))
    await waitFor(() => expect(screen.queryByRole('alert')).not.toBeInTheDocument())
    await waitFor(() => {
      expect(avatarRoot.querySelector('img.object-cover')?.getAttribute('src')).toBe(previousSrc)
    })
  })

  it('shows a Russian error for client-side type validation', async () => {
    await renderProfile()
    const input = document.querySelector('input[type="file"]') as HTMLInputElement
    const file = new File([new Uint8Array([1, 2, 3])], 'x.gif', { type: 'image/gif' })
    fireEvent.change(input, { target: { files: [file] } })
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Загрузка фотографии не удалась. Попробуйте еще раз',
    )
  })

  it('processes a late upload success without updating the new session', async () => {
    let complete!: (result: authAPI.AvatarUploadResponse) => void
    const response = new Promise<authAPI.AvatarUploadResponse>((resolve) => {
      complete = resolve
    })
    const upload = vi.spyOn(authAPI, 'putMyAvatar').mockReturnValueOnce(response)
    const finishUpload = vi.spyOn(avatarSession, 'finishAvatarOperation')
    const onUpdateUser = vi.fn()

    try {
      const sessionRef: {
        current: { setSession: (next: { user: User; accessToken: string }) => void }
      } = {
        current: { setSession: () => undefined },
      }
      const user = userEvent.setup()
      render(
        <ProfileHarness
          initialUser={ALICE}
          accessToken="alice-test-session"
          sessionRef={sessionRef}
          onUpdateUser={onUpdateUser}
        />,
      )

      const input = document.querySelector('input[type="file"]') as HTMLInputElement
      const file = new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], 'avatar.png', {
        type: 'image/png',
      })
      await user.upload(input, file)
      await waitFor(() => expect(upload).toHaveBeenCalledWith(file, 'alice-test-session'))
      sessionRef.current.setSession({ user: BOB, accessToken: 'bob-test-session' })
      expect(screen.getByText('bob_2')).toBeInTheDocument()

      await act(async () => {
        complete({ avatar_version: crypto.randomUUID() })
        await response
      })
      // Verify that the production handler resumed and reached finally.
      // Checking just the UI would let the independent expectUserId guard
      // hide a missing avatar-session guard.
      expect(finishUpload).toHaveBeenCalledOnce()
      expect(onUpdateUser).not.toHaveBeenCalled()
      expect(screen.getByLabelText('Загрузить фото профиля')).toBeInTheDocument()
      expect(screen.queryByTestId('avatar-loading')).not.toBeInTheDocument()
    } finally {
      upload.mockRestore()
      finishUpload.mockRestore()
    }
  })

  it('applies a delayed upload after the same user gets a new token', async () => {
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const lateVersion = crypto.randomUUID()
    server.use(
      http.put('/me/avatar', async () => {
        await gate
        return HttpResponse.json({ avatar_version: lateVersion })
      }),
    )

    const aliceSession = await login({ username: 'alice_1', password: 'correct-horse-battery' })
    const sessionRef: {
      current: { setSession: (next: { user: User; accessToken: string }) => void }
    } = {
      current: { setSession: () => undefined },
    }
    const user = userEvent.setup()
    render(
      <ProfileHarness
        initialUser={ALICE}
        accessToken={aliceSession.access_token}
        sessionRef={sessionRef}
      />,
    )

    const input = document.querySelector('input[type="file"]') as HTMLInputElement
    await user.upload(
      input,
      new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], 'avatar.png', { type: 'image/png' }),
    )
    sessionRef.current.setSession({
      user: ALICE,
      accessToken: `${aliceSession.access_token}-rotated`,
    })
    release()

    await waitFor(() => {
      expect(screen.queryByTestId('avatar-loading')).not.toBeInTheDocument()
    })
    expect(screen.getByText('alice_1')).toBeInTheDocument()
    expect(await screen.findByLabelText('Фото профиля')).toBeInTheDocument()
    expect(screen.queryByLabelText('Загрузить фото профиля')).not.toBeInTheDocument()
  })

  it('keeps the current photo when the same file is uploaded again', async () => {
    stubDesktopMatchMedia(true)
    const { user } = await renderProfileWithPhoto()
    const before = screen.getByLabelText('Фото профиля').querySelector('img.object-cover')
    const src = before?.getAttribute('src')
    expect(src).toBeTruthy()

    const input = document.querySelector('input[type="file"]') as HTMLInputElement
    await user.click(screen.getByLabelText('Фото профиля'))
    await user.click(await screen.findByRole('menuitem', { name: 'Заменить фото' }))
    await user.upload(
      input,
      new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], 'avatar.png', { type: 'image/png' }),
    )

    await waitFor(() => {
      expect(screen.queryByTestId('avatar-loading')).not.toBeInTheDocument()
    })
    const after = screen.getByLabelText('Фото профиля').querySelector('img.object-cover')
    expect(after).toBeTruthy()
    expect(after?.getAttribute('src')).toBe(src)
  })

  it('ignores a delayed delete result after the account switches', async () => {
    stubDesktopMatchMedia(true)
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    server.use(
      http.delete('/me/avatar', async () => {
        await gate
        return new HttpResponse(null, { status: 204 })
      }),
    )

    const aliceSession = await login({ username: 'alice_1', password: 'correct-horse-battery' })
    const uploaded = await putMyAvatar(PNG, aliceSession.access_token)
    const bobSession = await login({ username: 'bob_2', password: 'correct-horse-battery' })
    const bobWithPhoto: User = {
      ...BOB,
      avatar_version: crypto.randomUUID(),
    }
    const sessionRef: {
      current: { setSession: (next: { user: User; accessToken: string }) => void }
    } = {
      current: { setSession: () => undefined },
    }
    const user = userEvent.setup()
    render(
      <ProfileHarness
        initialUser={{ ...ALICE, avatar_version: uploaded.avatar_version }}
        accessToken={aliceSession.access_token}
        sessionRef={sessionRef}
      />,
    )

    await user.click(await screen.findByLabelText('Фото профиля'))
    await user.click(await screen.findByRole('menuitem', { name: 'Удалить фото' }))
    const dialog = await screen.findByRole('alertdialog', { name: 'Удалить фотографию' })
    await user.click(within(dialog).getByRole('button', { name: 'Удалить' }))

    sessionRef.current.setSession({ user: bobWithPhoto, accessToken: bobSession.access_token })
    release()

    await waitFor(() => {
      expect(screen.getByText('bob_2')).toBeInTheDocument()
    })
    expect(
      screen.queryByRole('alertdialog', { name: 'Удалить фотографию' }),
    ).not.toBeInTheDocument()
    const bobPhoto = screen.getByLabelText('Фото профиля')
    expect(bobPhoto).toBeInTheDocument()
    expect(bobPhoto).not.toBeDisabled()
    expect(screen.queryByLabelText('Загрузить фото профиля')).not.toBeInTheDocument()
  })

  it.each(['refresh', 'navigation'])('keeps a pending delete locked after %s', async (scenario) => {
    stubDesktopMatchMedia(true)
    const session = await login({ username: 'alice_1', password: 'correct-horse-battery' })
    const uploaded = await putMyAvatar(PNG, session.access_token)
    const initialUser = { ...ALICE, avatar_version: uploaded.avatar_version }
    const sessionRef: NonNullable<Parameters<typeof ProfileHarness>[0]['sessionRef']> = {
      current: { setSession: () => undefined },
    }
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    let deleteStarted = false
    server.use(
      http.delete('/me/avatar', async () => {
        deleteStarted = true
        await gate
        return new HttpResponse(null, { status: 204 })
      }),
    )
    const user = userEvent.setup()
    render(
      <ProfileHarness
        initialUser={initialUser}
        accessToken={session.access_token}
        sessionRef={sessionRef}
      />,
    )

    await user.click(screen.getByLabelText('Фото профиля'))
    await user.click(await screen.findByRole('menuitem', { name: 'Удалить фото' }))
    const dialog = screen.getByRole('alertdialog', { name: 'Удалить фотографию' })
    await user.click(within(dialog).getByRole('button', { name: 'Удалить' }))
    try {
      await waitFor(() => expect(deleteStarted).toBe(true))

      if (scenario === 'refresh') {
        sessionRef.current.setSession({ user: initialUser, accessToken: 'rotated-token' })
        const currentDialog = screen.getByRole('alertdialog', { name: 'Удалить фотографию' })
        expect(within(currentDialog).getByRole('button', { name: 'Удалить' })).toBeDisabled()
      } else {
        // Имитируем смену маршрута браузером, пока модальный диалог открыт.
        const changePassword = screen.getByText('Сменить пароль').closest('a')!
        fireEvent.click(changePassword)
        await user.click(await screen.findByRole('link', { name: 'Вернуться в профиль' }))
        expect(screen.getByLabelText('Фото профиля')).toBeDisabled()
      }
    } finally {
      release()
    }

    expect(await screen.findByLabelText('Загрузить фото профиля')).toBeEnabled()
  })

  it('resets a stuck delete dialog when the session switches mid-request', async () => {
    stubDesktopMatchMedia(true)
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    server.use(
      http.delete('/me/avatar', async () => {
        await gate
        return new HttpResponse(null, { status: 204 })
      }),
    )

    const aliceSession = await login({ username: 'alice_1', password: 'correct-horse-battery' })
    const uploaded = await putMyAvatar(PNG, aliceSession.access_token)
    const bobSession = await login({ username: 'bob_2', password: 'correct-horse-battery' })
    const bobWithPhoto: User = { ...BOB, avatar_version: crypto.randomUUID() }
    const sessionRef: {
      current: { setSession: (next: { user: User; accessToken: string }) => void }
    } = { current: { setSession: () => undefined } }
    const user = userEvent.setup()
    render(
      <ProfileHarness
        initialUser={{ ...ALICE, avatar_version: uploaded.avatar_version }}
        accessToken={aliceSession.access_token}
        sessionRef={sessionRef}
      />,
    )

    await user.click(await screen.findByLabelText('Фото профиля'))
    await user.click(await screen.findByRole('menuitem', { name: 'Удалить фото' }))
    const dialog = await screen.findByRole('alertdialog', { name: 'Удалить фотографию' })
    await user.click(within(dialog).getByRole('button', { name: 'Удалить' }))
    expect(within(dialog).getByRole('button', { name: 'Удалить' })).toBeDisabled()

    sessionRef.current.setSession({ user: bobWithPhoto, accessToken: bobSession.access_token })
    await waitFor(() => {
      expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument()
    })
    expect(screen.getByLabelText('Фото профиля')).not.toBeDisabled()
    release()
  })

  it('moves focus into the compact photo sheet and traps Tab', async () => {
    stubDesktopMatchMedia(false)
    const { user } = await renderProfileWithPhoto()
    const trigger = screen.getByLabelText('Фото профиля')
    trigger.focus()
    await user.click(trigger)

    const sheet = await screen.findByRole('dialog', { name: 'Действия с фото' })
    expect(sheet).toHaveAttribute('aria-modal', 'true')
    const replace = within(sheet).getByRole('button', { name: 'Заменить фото' })
    const remove = within(sheet).getByRole('button', { name: 'Удалить фото' })
    await waitFor(() => expect(replace).toHaveFocus())

    const focusStaysInModal = () => {
      const active = document.activeElement
      expect(active).toBeTruthy()
      expect(active).not.toBe(trigger)
      expect(sheet.contains(active) || active?.hasAttribute('data-base-ui-focus-guard')).toBe(true)
    }

    await user.tab()
    expect(remove).toHaveFocus()
    await user.tab()
    focusStaysInModal()
    await user.keyboard('{Escape}')
    await waitFor(() =>
      expect(screen.queryByRole('dialog', { name: 'Действия с фото' })).not.toBeInTheDocument(),
    )
    await waitFor(() => expect(trigger).toHaveFocus())
  })
})
