import { createContext } from 'react'
import type { LoginRequest, RegisterRequest, User } from '@/api/auth'

export interface AuthContextValue {
  user: User | null
  accessToken: string | null
  /** false пока не завершена попытка восстановить сессию через refresh. */
  isReady: boolean
  isAuthenticated: boolean
  /** Задан, если выход не подтверждён и cookie могла сохраниться. */
  logoutError: string | null
  /**
   * Временный сбой загрузки профиля при bootstrap исчерпал автоповторы —
   * показать «Повторить», не уводить на login.
   */
  sessionLoadError: string | null
  /**
   * Эпоха общего refresh-координатора, в которой выдан `accessToken`.
   * null — сессии нет. Нужна, чтобы поздний 401 не ротировал cookie другого аккаунта.
   */
  coordinatorEpoch: number | null
  retrySessionLoad: () => Promise<void>
  login: (credentials: LoginRequest) => Promise<void>
  register: (data: RegisterRequest) => Promise<void>
  logout: () => Promise<void>
  /** Частичное обновление профиля; `expectUserId` игнорирует чужую/устаревшую сессию. */
  updateUser: (partial: Partial<User>, options?: { expectUserId?: string }) => void
}

export const AuthContext = createContext<AuthContextValue | null>(null)
