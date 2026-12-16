import { render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import androidWordmark from '@/assets/android-tiding-wordmark.png'
import { AuthLayout } from '@/features/auth/AuthLayout'

describe('AuthLayout', () => {
  it('keeps the existing Android TWA wordmark and its dimensions', () => {
    document.documentElement.setAttribute('data-android-pilot', '')
    try {
      render(<AuthLayout title="Вход">Форма</AuthLayout>)
      const wordmark = screen.getByRole('img', { name: 'Tiding' })
      expect(wordmark).toHaveAttribute('src', androidWordmark)
      expect(wordmark).toHaveAttribute('width', '160')
      expect(wordmark).toHaveAttribute('height', '64')
    } finally {
      document.documentElement.removeAttribute('data-android-pilot')
    }
  })
})
