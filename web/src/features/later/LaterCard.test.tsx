import { render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { describe, expect, it, vi } from 'vitest'
import type { LaterEntry } from '@/api/later'
import { LaterCard } from '@/features/later/LaterCard'

const base = {
  id: '98fcaed4-d453-4cba-b561-4100fe7aa314',
  status: 'scheduled',
  message: {
    id: '20000000-0000-4000-8000-000000000001',
    chat_id: '10000000-0000-4000-8000-000000000001',
    sender_id: '00000000-0000-4000-8000-000000000001',
    seq: 1,
    body: 'Не забыть ответить',
    created_at: '2026-11-24T11:00:00Z',
  },
  created_at: '2026-11-24T11:00:00Z',
  updated_at: '2026-11-24T11:00:00Z',
} as const

function card(dueAt: string, rescheduling = false) {
  const entry: LaterEntry = { ...base, due_at: dueAt }
  return (
    <MemoryRouter>
      <ul>
        <LaterCard
          entry={entry}
          authorName="alice_1"
          rescheduling={rescheduling}
          rescheduleBusy={false}
          completing={false}
          onReschedule={vi.fn()}
          onComplete={vi.fn()}
          onOpenInline={() => false}
        />
      </ul>
    </MemoryRouter>
  )
}

describe('LaterCard', () => {
  it('uses the browser-local day for the compact label and keeps the full legacy date', () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date(2026, 10, 25, 12, 0))
    try {
      const currentDay = new Date(2026, 10, 25, 14, 0).toISOString()
      const otherDay = new Date(2026, 10, 26, 13, 0).toISOString()
      const result = render(card(currentDay))
      expect(screen.getByText('Сегодня в 14:00')).toBeInTheDocument()
      expect(screen.getByText('25.11.26 в 14:00')).toBeInTheDocument()
      result.rerender(card(otherDay))
      expect(screen.getByText('26.11 в 13:00')).toBeInTheDocument()
      expect(screen.getByText('26.11.26 в 13:00')).toBeInTheDocument()
    } finally {
      vi.useRealTimers()
    }
  })

  it('indicates an open reschedule popup on its trigger', () => {
    const dueAt = new Date(2026, 10, 25, 14, 0).toISOString()
    const result = render(card(dueAt))
    const button = screen.getByRole('button', { name: 'Перенести' })
    expect(button).toHaveAttribute('aria-expanded', 'false')
    expect(button).not.toHaveClass('max-lg:bg-[#E2E8F0]')
    result.rerender(card(dueAt, true))
    expect(button).toHaveAttribute('aria-expanded', 'true')
    expect(button).toHaveClass('max-lg:bg-[#E2E8F0]')
  })
})
