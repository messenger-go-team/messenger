import { ListSkeleton } from '@/components/ListSkeleton'
import { RetryPanel } from '@/components/RetryPanel'
import { useAuth } from '@/features/auth/useAuth'

/** Загрузка сессии или ошибка bootstrap /me с ручным «Повторить» (#47). */
export function SessionBootstrapStatus({ variant = 'app' }: { variant?: 'app' | 'auth' }) {
  const { sessionLoadError, retrySessionLoad } = useAuth()

  if (sessionLoadError) {
    if (variant === 'auth') {
      return (
        <div className="p-8">
          <RetryPanel message={sessionLoadError} onRetry={() => void retrySessionLoad()} />
        </div>
      )
    }
    return (
      <main
        className="flex min-h-screen items-center justify-center bg-background p-6"
        role="alert"
        aria-label="Ошибка загрузки сессии"
      >
        <div className="w-full max-w-sm">
          <RetryPanel message={sessionLoadError} onRetry={() => void retrySessionLoad()} />
        </div>
      </main>
    )
  }

  if (variant === 'auth') {
    return (
      <p role="status" className="p-8 text-center text-sm text-muted-foreground">
        Проверяем сессию…
      </p>
    )
  }

  return (
    <main
      className="flex min-h-screen items-center justify-center bg-background p-6"
      role="status"
      aria-label="Загрузка сессии"
    >
      <div className="w-full max-w-sm">
        <ListSkeleton rows={4} label="Загрузка сессии" />
      </div>
    </main>
  )
}
