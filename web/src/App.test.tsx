import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { markSessionExpired, consumeSessionExpired } from '@/features/auth/sessionEnded'
import { MemoryRouter } from 'react-router'
import { describe, expect, it } from 'vitest'
import { seedLaterMocks } from '../mocks/handlers/later'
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

  it('keeps the due reminder badge across sections and clears it after completion', async () => {
    const createdAt = '2026-11-01T11:01:00Z'
    seedLaterMocks([
      {
        id: '98fcaed4-d453-4cba-b561-4100fe7aa314',
        message: {
          id: '20000000-0000-4000-8000-000000000001',
          chat_id: '10000000-0000-4000-8000-000000000001',
          sender_id: '00000000-0000-4000-8000-000000000001',
          seq: 1,
          body: 'Привет, Боб!',
          created_at: createdAt,
        },
        created_at: createdAt,
        updated_at: createdAt,
        due_at: createdAt,
      },
    ])
    const user = userEvent.setup()
    render(
      <MemoryRouter initialEntries={['/login']}>
        <App />
      </MemoryRouter>,
    )

    await user.type(await screen.findByLabelText('Логин'), 'alice_1')
    await user.type(screen.getByLabelText('Пароль'), 'correct-horse-battery')
    await user.click(screen.getByRole('button', { name: 'Войти' }))

    const toast = await screen.findByRole('region', { name: 'Напоминание' })
    await user.click(within(toast).getByRole('button', { name: 'Позже' }))

    for (const section of ['Важно', 'Контакты', 'Профиль', 'Чаты']) {
      const bell = screen.getByLabelText('Важно', { exact: true })
      expect(bell).toHaveAccessibleDescription('Пора вернуться: 1')
      expect(within(bell).getByText('1')).toBeVisible()
      await user.click(screen.getByRole('link', { name: section }))
    }
    await user.click(screen.getByRole('link', { name: 'Важно' }))
    await user.click(await screen.findByRole('button', { name: 'Готово' }))
    const dialog = await screen.findByRole('alertdialog')
    await user.click(within(dialog).getByRole('button', { name: 'Готово' }))
    await waitFor(() => {
      const bell = screen.getByLabelText('Важно', { exact: true })
      expect(bell).not.toHaveAttribute('aria-description')
      expect(within(bell).queryByText('1')).not.toBeInTheDocument()
    })
    await user.click(screen.getByRole('link', { name: 'Чаты' }))
    expect(screen.getByRole('link', { name: 'Важно' })).not.toHaveAttribute('aria-description')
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
