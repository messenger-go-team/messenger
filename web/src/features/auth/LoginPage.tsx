import { isAndroidTwa } from '@/android/twa'
import { useId, useState, type FormEvent } from 'react'
import { Link, Navigate, useNavigate } from 'react-router'
import { EyeIcon, EyeOffIcon } from 'lucide-react'
import { Button, buttonVariants } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { cn } from '@/lib/utils'
import { useAuth } from '@/features/auth/useAuth'
import { isAuthFlowCancelled, messageFromAuthError } from '@/features/auth/authErrors'
import { consumeSessionExpired } from '@/features/auth/sessionEnded'
import { dismissVirtualKeyboard } from '@/lib/dismissVirtualKeyboard'
import { AuthLayout } from '@/features/auth/AuthLayout'
import { SessionBootstrapStatus } from '@/features/auth/SessionBootstrapStatus'
import { readRememberedUsername, writeRememberedUsername } from '@/features/auth/rememberUsername'
import { hasFieldErrors, validateCredentials } from '@/features/auth/validation'

/** Экран входа по username и паролю (SPEC FR-AUTH / FR-WEB-1). */
export function LoginPage() {
  const { login, logout, logoutError, isAuthenticated, isReady, sessionLoadError } = useAuth()
  const androidTwa = isAndroidTwa()
  const navigate = useNavigate()
  const usernameId = useId()
  const passwordId = useId()
  const rememberId = useId()

  const remembered = readRememberedUsername()
  const [username, setUsername] = useState(remembered ?? '')
  const [password, setPassword] = useState('')
  const [rememberMe, setRememberMe] = useState(Boolean(remembered))
  const [showPassword, setShowPassword] = useState(false)
  const [fieldErrors, setFieldErrors] = useState<{ username?: string; password?: string }>({})
  const [formError, setFormError] = useState<string | null>(null)
  const [sessionExpired] = useState(() => consumeSessionExpired())
  const [submitting, setSubmitting] = useState(false)
  const [retryingLogout, setRetryingLogout] = useState(false)

  async function onRetryLogout() {
    setRetryingLogout(true)
    try {
      await logout()
    } finally {
      setRetryingLogout(false)
    }
  }

  if (!isReady || sessionLoadError) {
    return <SessionBootstrapStatus variant="auth" />
  }

  if (isAuthenticated) {
    return <Navigate to="/" replace />
  }

  async function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    setFormError(null)

    const errors = validateCredentials(username, password)
    setFieldErrors(errors)
    if (hasFieldErrors(errors)) {
      return
    }

    setSubmitting(true)
    try {
      await login({ username, password })
      writeRememberedUsername(username, rememberMe)
      // iOS: иначе после клавиатуры чаты/табы остаются «по центру» сжатого viewport.
      dismissVirtualKeyboard()
      void navigate('/', { replace: true })
    } catch (error) {
      if (isAuthFlowCancelled(error)) {
        return
      }
      setFormError(messageFromAuthError(error))
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <AuthLayout
      title="Вход"
      compactPhoneLogin
      footer={
        <>
          Нажимая «Вход» вы принимаете политику конфиденциальности, пользовательское соглашение
          {!androidTwa ? <br className="md:hidden" /> : null}{' '}
          <span>и правило персональных рекомендаций</span>
        </>
      }
    >
      <form
        data-slot="android-login-form"
        className="flex flex-col gap-8"
        onSubmit={onSubmit}
        noValidate
      >
        {sessionExpired ? (
          <p className="text-sm text-destructive" role="alert" data-testid="session-expired-notice">
            Сессия истекла. Войдите снова.
          </p>
        ) : null}
        {logoutError ? (
          <div className="flex flex-col gap-2" role="alert">
            <p className="text-sm text-destructive">{logoutError}</p>
            <Button
              type="button"
              variant="outline"
              size="lg"
              className="w-full rounded-lg"
              onClick={() => void onRetryLogout()}
              disabled={retryingLogout}
            >
              {retryingLogout ? 'Выход…' : 'Повторить выход'}
            </Button>
          </div>
        ) : null}
        <div data-slot="android-login-fields" className="flex flex-col gap-3">
          <div className="flex flex-col gap-1">
            <Label htmlFor={usernameId}>Логин</Label>
            <Input
              id={usernameId}
              name="username"
              autoComplete="username"
              value={username}
              onChange={(event) => setUsername(event.target.value)}
              aria-invalid={Boolean(fieldErrors.username)}
              aria-describedby={fieldErrors.username ? `${usernameId}-error` : undefined}
              disabled={submitting}
            />
            {fieldErrors.username ? (
              <p id={`${usernameId}-error`} className="text-xs text-destructive" role="alert">
                {fieldErrors.username}
              </p>
            ) : null}
          </div>

          <div data-slot="android-login-password" className="flex flex-col gap-4">
            <div className="flex flex-col gap-1">
              <Label htmlFor={passwordId}>Пароль</Label>
              <div className="relative">
                <Input
                  id={passwordId}
                  name="password"
                  type={showPassword ? 'text' : 'password'}
                  autoComplete="current-password"
                  value={password}
                  onChange={(event) => setPassword(event.target.value)}
                  aria-invalid={Boolean(fieldErrors.password)}
                  aria-describedby={fieldErrors.password ? `${passwordId}-error` : undefined}
                  disabled={submitting}
                  className="pr-10"
                />
                <button
                  type="button"
                  className="absolute top-1/2 right-3 -translate-y-1/2 rounded-md p-1 text-muted-foreground hover:text-foreground"
                  onClick={() => setShowPassword((value) => !value)}
                  aria-label={showPassword ? 'Скрыть пароль' : 'Показать пароль'}
                >
                  {showPassword ? (
                    <EyeOffIcon className="size-5" />
                  ) : (
                    <EyeIcon className="size-5" />
                  )}
                </button>
              </div>
              {fieldErrors.password ? (
                <p id={`${passwordId}-error`} className="text-xs text-destructive" role="alert">
                  {fieldErrors.password}
                </p>
              ) : null}
            </div>

            {/* Figma 129:3455: Checkbox 20h + «Забыли пароль» 12/16 right-aligned */}
            <div className="flex h-5 items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <Checkbox
                  id={rememberId}
                  checked={rememberMe}
                  onCheckedChange={(checked) => setRememberMe(checked)}
                  disabled={submitting}
                  className="size-5"
                />
                <Label
                  htmlFor={rememberId}
                  className="cursor-pointer text-sm leading-5 font-medium"
                >
                  Запомнить меня
                </Label>
              </div>
              <Link
                to="/forgot-password"
                onClick={(event) => {
                  if (isAndroidTwa()) {
                    event.preventDefault()
                    setFormError('Восстановление пароля недоступно в тестовой Android-сборке.')
                  }
                }}
                className="shrink-0 text-xs leading-4 tracking-[0.024px] text-primary hover:underline"
              >
                Забыли пароль
              </Link>
            </div>
          </div>
        </div>

        {formError ? (
          <p className="text-sm text-destructive" role="alert">
            {formError}
          </p>
        ) : null}

        <div data-slot="android-login-actions" className="flex flex-col items-center gap-1">
          <Button type="submit" size="lg" className="w-full rounded-lg" disabled={submitting}>
            {submitting ? 'Вход…' : 'Войти'}
          </Button>
          <p className="text-xs leading-4 tracking-[0.024px] text-muted-foreground">или</p>
          <Link
            to="/register"
            className={cn(buttonVariants({ variant: 'outline', size: 'lg' }), 'w-full rounded-lg')}
          >
            Зарегистрироваться
          </Link>
        </div>
      </form>
    </AuthLayout>
  )
}
