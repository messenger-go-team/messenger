import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter, Route, Routes } from 'react-router'
import { afterEach, describe, expect, it } from 'vitest'
import { SessionExpiredScreen } from '@/features/auth/SessionExpiredScreen'

function renderExpiredScreen() {
  render(
    <MemoryRouter>
      <Routes>
        <Route path="/" element={<SessionExpiredScreen />} />
        <Route path="/login" element={<h1>Вход</h1>} />
      </Routes>
    </MemoryRouter>,
  )
}

afterEach(() => {
  document.documentElement.removeAttribute('data-android-pilot')
})

describe('SessionExpiredScreen', () => {
  it('keeps the compact visual search inside the inert backdrop and focuses the sign-in link', async () => {
    const user = userEvent.setup()
    renderExpiredScreen()

    const mockSearch = screen.getByText('найти')
    expect(mockSearch).toHaveClass('max-md:inline')
    expect(mockSearch.closest('[inert]')).toHaveAttribute('aria-hidden', 'true')
    expect(screen.queryByRole('searchbox')).not.toBeInTheDocument()

    const dialog = screen.getByRole('dialog', { name: 'Сессия истекла' })
    expect(dialog).toHaveAttribute('aria-modal', 'true')
    const heading = within(dialog).getByRole('heading', { name: 'Сессия истекла' })
    expect(heading.querySelector('svg')).toHaveAttribute('aria-hidden', 'true')
    expect(heading.querySelector('svg')).toHaveClass('max-md:size-5')
    const link = within(dialog).getByRole('link', { name: 'Зайдите снова' })
    expect(link).toHaveClass('max-md:text-base')
    expect(link).toHaveFocus()
    await user.keyboard('{Enter}')
    expect(screen.getByRole('heading', { name: 'Вход' })).toBeVisible()
  })

  it('preserves the independent Android pilot styling', () => {
    document.documentElement.setAttribute('data-android-pilot', '')
    renderExpiredScreen()

    expect(screen.queryByText('найти')).not.toBeInTheDocument()
    const heading = screen.getByRole('heading', { name: 'Сессия истекла' })
    expect(heading.querySelector('svg')).not.toHaveClass('max-md:size-5')
    expect(screen.getByRole('link', { name: 'Зайдите снова' })).not.toHaveClass('max-md:text-base')
  })
})
