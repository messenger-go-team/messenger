import { render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { afterEach, describe, expect, it } from 'vitest'
import { AuthContext, type AuthContextValue } from '@/features/auth/auth-context'
import { LoginPage } from '@/features/auth/LoginPage'
import { markSessionExpired } from '@/features/auth/sessionEnded'

const guestAuth: AuthContextValue = {
  user: null,
  accessToken: null,
  isReady: true,
  isAuthenticated: false,
  logoutError: null,
  sessionLoadError: null,
  coordinatorEpoch: null,
  retrySessionLoad: async () => undefined,
  login: async () => undefined,
  register: async () => undefined,
  logout: async () => undefined,
  updateUser: () => undefined,
}

afterEach(() => {
  sessionStorage.clear()
})

describe('LoginPage session expired', () => {
  it('shows notice when session was cleared by 401/refresh failure', () => {
    markSessionExpired()
    render(
      <AuthContext.Provider value={guestAuth}>
        <MemoryRouter>
          <LoginPage />
        </MemoryRouter>
      </AuthContext.Provider>,
    )
    expect(screen.getByTestId('session-expired-notice')).toHaveTextContent(
      'Сессия истекла. Войдите снова.',
    )
  })
})
