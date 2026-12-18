import { render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AppNav } from '@/components/AppNav'

describe('AppNav', () => {
  afterEach(() => {
    vi.restoreAllMocks()
    document.documentElement.removeAttribute('data-android-pilot')
  })

  it.each([
    {
      userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) Safari/604.1',
      pilot: false,
      extraGap: true,
    },
    {
      userAgent:
        'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148',
      pilot: false,
      extraGap: true,
    },
    {
      userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) Safari/604.1',
      pilot: true,
      extraGap: false,
    },
    {
      userAgent: 'Mozilla/5.0 (iPad; CPU OS 18_0 like Mac OS X) Safari/604.1',
      pilot: false,
      extraGap: false,
    },
    {
      userAgent: 'Mozilla/5.0 (Linux; Android 15) Chrome/131.0 Mobile Safari/537.36',
      pilot: false,
      extraGap: false,
    },
  ])(
    'adds an in-app bottom gap only on iPhone web ($userAgent, TWA=$pilot)',
    ({ userAgent, pilot, extraGap }) => {
      vi.spyOn(window.navigator, 'userAgent', 'get').mockReturnValue(userAgent)
      if (pilot) document.documentElement.setAttribute('data-android-pilot', '')
      render(
        <MemoryRouter initialEntries={['/']}>
          <AppNav active="chats" />
        </MemoryRouter>,
      )

      const nav = screen.getByRole('navigation', { name: 'Основная навигация' })
      expect(nav.classList.contains('max-md:h-[66px]')).toBe(extraGap)
    },
  )

  it('shows Важно, Чаты, Контакты, Профиль (Figma mobile bottom / desktop rail)', () => {
    render(
      <MemoryRouter initialEntries={['/contacts']}>
        <AppNav active="contacts" onLogout={vi.fn()} />
      </MemoryRouter>,
    )

    const nav = screen.getByRole('navigation', { name: 'Основная навигация' })
    expect(nav).toBeInTheDocument()
    expect(nav.className).toMatch(/h-\[60px]/)
    expect(nav.className).toMatch(/md:w-\[68px\]/)
    expect(nav.className).toMatch(/lg:w-12/)
    expect(screen.getByRole('link', { name: 'Важно' })).toHaveAttribute('href', '/later')
    expect(screen.getByRole('link', { name: 'Чаты' })).toHaveAttribute('href', '/')
    expect(screen.getByLabelText('Контакты')).toHaveAttribute('aria-current', 'page')
    expect(screen.getByRole('link', { name: 'Профиль' })).toHaveAttribute('href', '/profile')
  })

  it('marks Важно current and keeps logout in the desktop rail', () => {
    const onLogout = vi.fn()
    render(
      <MemoryRouter initialEntries={['/later']}>
        <AppNav active="later" onLogout={onLogout} />
      </MemoryRouter>,
    )

    expect(screen.getByLabelText('Важно')).toHaveAttribute('aria-current', 'page')
    const logout = screen.getByRole('button', { name: 'Выйти' })
    expect(logout.className).toMatch(/hidden/)
    expect(logout.className).toMatch(/lg:inline-flex/)
  })
})
