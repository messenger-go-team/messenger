import type { ReactNode } from 'react'
import { Link } from 'react-router'
import {
  BellRing,
  LogOut,
  MessagesSquare,
  UserRound,
  UsersRound,
  type LucideIcon,
} from 'lucide-react'
import { Button } from '@/components/ui/button'
import { useOptionalLaterReminders } from '@/features/later/useLaterReminders'
import { cn } from '@/lib/utils'

export type AppNavActive = 'later' | 'chats' | 'contacts' | 'profile'

interface AppNavProps {
  active: AppNavActive
  /** «Выйти» только в side rail (md+). На mobile logout в профиле. */
  onLogout?: () => void
  className?: string
}

/**
 * Навигация MVP (Figma ready messenger):
 * - mobile (&lt;580): нижний tab bar 375×60
 * - tablet (md…lg): левый rail 68px (Figma Tablet navigation)
 * - desktop (lg+): левый rail 48px
 */
export function AppNav({ active, onLogout, className }: AppNavProps) {
  const reminders = useOptionalLaterReminders()
  const laterDueCount = reminders?.entries.filter((entry) => entry.status === 'due').length ?? 0

  return (
    <nav
      aria-label="Основная навигация"
      className={cn(
        'flex shrink-0 border-border bg-muted/40',
        // Mobile bottom bar
        'h-[60px] w-full flex-row items-center justify-around border-t px-10',
        // Tablet side rail 68px
        'md:h-auto md:w-[68px] md:flex-col md:justify-between md:border-t-0 md:border-r md:px-0 md:py-6',
        // Desktop side rail 48px
        'lg:w-12 lg:py-4',
        className,
      )}
    >
      <div className="contents md:flex md:flex-col md:items-center md:gap-3">
        <NavItem
          label="Важно"
          to="/later"
          active={active === 'later'}
          description={laterDueCount > 0 ? `Пора вернуться: ${laterDueCount}` : undefined}
        >
          <span className="relative inline-flex">
            <NavIcon icon={BellRing} active={active === 'later'} attention />
            {laterDueCount > 0 ? (
              <span
                aria-hidden
                className="absolute -top-2 -right-0.5 flex h-5 min-w-5 items-center justify-center rounded-full bg-destructive px-1 text-xs font-medium text-white"
              >
                {laterDueCount > 99 ? '99+' : laterDueCount}
              </span>
            ) : null}
          </span>
        </NavItem>
        <NavItem label="Чаты" to="/" active={active === 'chats'}>
          <NavIcon icon={MessagesSquare} active={active === 'chats'} />
        </NavItem>
        <NavItem label="Контакты" to="/contacts" active={active === 'contacts'}>
          <NavIcon icon={UsersRound} active={active === 'contacts'} />
        </NavItem>
      </div>
      {/* Reserve the logout slot so the profile tab stays in place across sections. */}
      <div className="contents md:flex md:flex-col md:items-center md:gap-2">
        <NavItem label="Профиль" to="/profile" active={active === 'profile'}>
          <NavIcon icon={UserRound} active={active === 'profile'} />
        </NavItem>
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          aria-label="Выйти"
          title="Выйти"
          className={cn('hidden md:inline-flex', !onLogout && 'invisible')}
          aria-hidden={!onLogout || undefined}
          tabIndex={onLogout ? undefined : -1}
          onClick={onLogout}
        >
          <LogOut className="size-4" />
        </Button>
      </div>
    </nav>
  )
}

function NavIcon({
  icon: Icon,
  active,
  attention = false,
}: {
  icon: LucideIcon
  active: boolean
  attention?: boolean
}) {
  const size = active && !attention ? 24 : 20

  return (
    <span
      aria-hidden
      className={cn(
        'inline-flex size-10 items-center justify-center rounded-[8px]',
        active ? (attention ? 'bg-[#e0f7f9]' : 'bg-[#e2e8f0]') : 'bg-[#f8fafc]',
        attention ? 'text-[#38bdf8]' : 'text-[#64748b]',
      )}
    >
      <Icon size={size} strokeWidth={1.5} absoluteStrokeWidth />
    </span>
  )
}

function NavItem({
  children,
  label,
  to,
  active,
  description,
}: {
  children: ReactNode
  label: string
  to: string
  active: boolean
  description?: string
}) {
  // Figma tablet hit target 44×44; desktop 40×40.
  const className = 'inline-flex size-11 items-center justify-center rounded-xl lg:size-10'

  if (active) {
    return (
      <span
        className={className}
        aria-label={label}
        aria-description={description}
        title={label}
        aria-current="page"
      >
        {children}
      </span>
    )
  }

  return (
    <Link
      to={to}
      className={className}
      aria-label={label}
      aria-description={description}
      title={label}
    >
      {children}
    </Link>
  )
}
