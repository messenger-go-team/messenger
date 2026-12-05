import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { markSessionExpired, consumeSessionExpired } from '@/features/auth/sessionEnded'
import { MemoryRouter } from 'react-router'
import { describe, expect, it } from 'vitest'
import App from './App'

describe('App', () => {
  it('redirects unauthenticated users from home to login', async () => {
    render(
      <MemoryRouter initialEntries={['/']}>
        <App />
      </MemoryRouter>,
    )

    expect(await screen.findByRole('heading', { name: 'Вход' })).toBeInTheDocument()
  })

  it('requires an explicit return to login when a protected session has expired', async () => {
    markSessionExpired()
    const user = userEvent.setup()
    try {
      render(
        <MemoryRouter initialEntries={['/chats/private-chat']}>
          <App />
        </MemoryRouter>,
      )
      expect(await screen.findByRole('dialog', { name: 'Сессия истекла' })).toBeVisible()
      expect(screen.queryByRole('navigation')).not.toBeInTheDocument()
      expect(screen.queryByRole('heading', { name: 'Вход' })).not.toBeInTheDocument()

      expect(screen.getByRole('link', { name: 'Зайдите снова' })).toHaveFocus()
      await user.keyboard('{Enter}')
      expect(await screen.findByRole('heading', { name: 'Вход' })).toBeVisible()
    } finally {
      consumeSessionExpired()
    }
  })

  it('renders login route', async () => {
    render(
      <MemoryRouter initialEntries={['/login']}>
        <App />
      </MemoryRouter>,
    )

    expect(await screen.findByRole('heading', { name: 'Вход' })).toBeInTheDocument()
    expect(screen.getByLabelText('Логин')).toBeInTheDocument()
    expect(screen.getByLabelText('Пароль')).toBeInTheDocument()
  })

  it('renders not found page for unknown routes', async () => {
    render(
      <MemoryRouter initialEntries={['/unknown']}>
        <App />
      </MemoryRouter>,
    )

    expect(
      await screen.findByRole('heading', {
        name: '404 — Страница не найдена',
      }),
    ).toBeInTheDocument()
  })
})
