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
import { isAndroidTwa } from '@/android/twa'
import { Button } from '@/components/ui/button'
import { useOptionalLaterReminders } from '@/features/later/useLaterReminders'
import { cn } from '@/lib/utils'

export type AppNavActive = 'later' | 'chats' | 'contacts' | 'profile'

interface AppNavProps {
  active: AppNavActive
  /** «Выйти» только в desktop rail (lg+). В компактной раскладке выход в профиле. */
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
  const compactWeb = !isAndroidTwa()
  const needsIPhoneGap =
    compactWeb && typeof navigator !== 'undefined' && /\biPhone\b/.test(navigator.userAgent)

  return (
    <nav
      aria-label="Основная навигация"
      className={cn(
        'flex shrink-0 border-border bg-card',
        compactWeb && 'max-lg:border-[#F0F3F7] dark:max-lg:border-border',
        // Mobile bottom bar (Figma 496:84220): 375×60, плитки 44×44 с шагом 24 по центру, отступ сверху 16
        'h-[60px] w-full flex-row items-start justify-center gap-6 border-t px-1 pt-[15px]',
        // Default viewport-fit leaves the OS inset outside the app. Add only the 6px
        // design adjustment within the bar; the tiles still start at 16px and are 44px tall.
        needsIPhoneGap && 'max-md:h-[66px]',
        // Tablet side rail 68px (Figma 537:109520): отступы 24/12, шаг плиток 28
        'md:h-auto md:w-[68px] md:flex-col md:items-stretch md:justify-between md:gap-0 md:border-t-0 md:border-r md:px-0 md:py-6',
        // Short landscape may lose more height to the network banner. Keep a native scroll area
        // even below the height that fits four full hit targets.
        'md:max-lg:min-h-0 md:max-lg:overflow-y-auto md:max-lg:overscroll-y-contain',
        'md:max-lg:[@media(max-height:340px)]:pt-3 md:max-lg:[@media(max-height:340px)]:pb-1',
        // Desktop side rail 48px
        'lg:w-12 lg:py-4',
        className,
      )}
    >
      <div className="contents md:flex md:flex-col md:items-center md:gap-7 md:max-lg:shrink-0 md:max-lg:[@media(max-height:340px)]:gap-1 lg:gap-3">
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
                className="absolute -top-3 -right-0.5 flex h-5 min-w-5 items-center justify-center rounded-full bg-destructive px-1 text-xs font-medium text-white lg:-top-2"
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
      {/* Tablet profile sits 24px above the bottom edge (Figma 537:109520). */}
      <div className="contents md:flex md:min-h-11 md:flex-col md:items-center md:gap-2 md:max-lg:shrink-0 lg:min-h-[76px]">
        <NavItem label="Профиль" to="/profile" active={active === 'profile'}>
          <NavIcon icon={UserRound} active={active === 'profile'} />
        </NavItem>
        {onLogout ? (
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            aria-label="Выйти"
            title="Выйти"
            className="hidden lg:inline-flex"
            onClick={onLogout}
          >
            <LogOut className="size-4" />
          </Button>
        ) : null}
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
        // Mobile/tablet плитка 44×44 r8 (Figma 455:48289/48291/48293), desktop 40×40.
        'inline-flex size-11 items-center justify-center rounded-[8px] lg:size-10',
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
