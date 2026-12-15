import { ApiError } from '@/api/client'
import { listLater, type LaterEntry } from '@/api/later'
import { compareLaterEntries } from '@/features/later/laterOrder'
import { loadErrorMessage } from '@/features/ui/loadErrorMessage'
import {
  MAX_POLL_INTERVAL_MS,
  POLL_INTERVAL_MS,
  MIN_DUE_REFETCH_MS,
  dueDelayMs,
  nextBackoffDelayMs,
  reminderKey,
} from '@/features/later/reminderTiming'

export type LaterRemindersStatus = 'loading' | 'ready' | 'error'

export const LATER_LOAD_ERROR = 'Не удалось загрузить напоминания. Повторите попытку.'

/** Неизменяемый срез состояния; новый объект создаётся только при реальном изменении. */
export interface LaterRemindersSnapshot {
  entries: LaterEntry[]
  serverTime: string | null
  /** `error` только пока не было ни одного успешного ответа; позже ошибка не очищает список. */
  status: LaterRemindersStatus
  /** Последний неудачный GET; сбрасывается успешным ответом. */
  error: string | null
  /** Просроченная запись из свежего успешного ответа, ещё не отложенная «Позже». */
  activeReminder: LaterEntry | null
}

/** Актуальные учётные данные сессии; провайдер обновляет их без пересоздания store. */
export interface LaterRemindersCredentials {
  accessToken: string | null
  /** Обычное восстановление сессии на 401 (refresh через общий coordinator). */
  recoverAuth: () => Promise<unknown>
}

const INITIAL_SNAPSHOT: LaterRemindersSnapshot = {
  entries: [],
  serverTime: null,
  status: 'loading',
  error: null,
  activeReminder: null,
}

/**
 * Единственный владелец GET /later для авторизованной вкладки.
 * Один таймер объединяет периодический опрос (≤30 с), ближайший `due_at` и backoff после ошибок;
 * запросы single-flight. Экземпляр живёт для одного пользователя: смена аккаунта = новый store.
 */
export class LaterRemindersStore {
  private credentials: LaterRemindersCredentials = {
    accessToken: null,
    recoverAuth: () => Promise.resolve(),
  }
  private readonly listeners = new Set<() => void>()
  private snapshot: LaterRemindersSnapshot = INITIAL_SNAPSHOT

  private running = false
  private generation = 0
  private inFlight: Promise<void> | null = null
  private abortController: AbortController | null = null
  private rerunRequested = false
  /** Событие `online` пришло во время активного GET — перечитать сразу после завершения. */
  private onlineRerunRequested = false
  /** Локальные правки (Готово / перенос / сохранение) новее начатого GET. */
  private mutationEpoch = 0
  private lastRequestToken: string | null = null
  private timer: ReturnType<typeof setTimeout> | null = null
  private failures = 0
  private hasLoaded = false
  /** Локальное время ближайшего регулярного опроса или повтора после ошибки. */
  private pollAt = 0
  /** id запланированной записи → локальное время её срока (localNow + due_at - server_time). */
  private readonly dueAt = new Map<string, number>()
  /** id → ключ напоминания из свежего успешного ответа. */
  private readonly reminders = new Map<string, string>()
  private readonly dismissed = new Set<string>()

  /** `ownerId` фиксирует владельца: store живёт ровно для одного пользователя. */
  readonly ownerId: string | null

  private readonly onDue?: () => void
  private continuous = false

  constructor(ownerId: string | null, onDue?: () => void) {
    this.onDue = onDue
    this.ownerId = ownerId
  }

  setCredentials(credentials: LaterRemindersCredentials): void {
    this.credentials = credentials
  }

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  readonly getSnapshot = (): LaterRemindersSnapshot => this.snapshot

  /** Запускает опрос (повторный вызов безопасен); при видимой вкладке сразу делает GET. */
  start(): void {
    if (this.running) return
    this.running = true
    this.generation += 1
    document.addEventListener('visibilitychange', this.onVisibilityChange)
    window.addEventListener('focus', this.onFocus)
    window.addEventListener('online', this.onOnline)
    if (this.isVisible()) void this.refresh()
  }

  /** Останавливает таймеры, отменяет GET и отбрасывает ответы, начатые до остановки. */
  stop(): void {
    this.running = false
    this.continuous = false
    this.generation += 1
    this.abortInFlight()
    this.inFlight = null
    this.rerunRequested = false
    this.onlineRerunRequested = false
    this.clearTimer()
    document.removeEventListener('visibilitychange', this.onVisibilityChange)
    window.removeEventListener('focus', this.onFocus)
    window.removeEventListener('online', this.onOnline)
  }

  /** Single-flight GET /later: параллельные вызовы получают один и тот же promise. */
  refresh = (): Promise<void> => {
    if (!this.running) return Promise.resolve()
    if (this.inFlight) return this.inFlight
    const token = this.credentials.accessToken
    if (!token) return Promise.resolve()

    this.clearTimer()
    this.lastRequestToken = token
    if (this.snapshot.status === 'error') this.setSnapshot({ status: 'loading' })

    const generation = this.generation
    const controller = new AbortController()
    this.abortController = controller
    const run = this.load(token, generation, controller.signal, this.mutationEpoch).finally(() => {
      if (this.generation !== generation) return
      this.inFlight = null
      const rerun = this.rerunRequested
      const onlineRerun = this.onlineRerunRequested
      this.rerunRequested = false
      this.onlineRerunRequested = false
      // Сеть вернулась во время активного GET: перечитать сразу, не ждать backoff.
      if (onlineRerun && this.isVisible()) {
        void this.refresh()
        return
      }
      // Немедленный повтор — только после успешного (в т.ч. устаревшего) ответа.
      // После 5xx/сети уже выставлен backoff: иначе «Готово» во время GET обходит паузу.
      if (rerun && this.failures === 0 && this.isVisible()) {
        void this.refresh()
        return
      }
      this.arm()
    })
    this.inFlight = run
    return run
  }

  /** Access token ротировался: повторить GET уже с новым токеном (после текущего запроса). */
  tokenChanged(): void {
    if (!this.running) return
    const token = this.credentials.accessToken
    if (!token || token === this.lastRequestToken) return
    if (this.inFlight) {
      this.rerunRequested = true
      return
    }
    if (this.isVisible()) void this.refresh()
  }

  /** Убирает запись (complete, 404 контекста) и её напоминание. */
  removeEntry(entryId: string): void {
    this.noteMutation()
    this.reminders.delete(entryId)
    this.dueAt.delete(entryId)
    this.setSnapshot({ entries: this.snapshot.entries.filter((entry) => entry.id !== entryId) })
    this.arm()
  }

  /**
   * Заменяет или добавляет запись после PATCH/POST. Прежнее напоминание снимается, если срок
   * изменился; новое показывается только из следующего свежего GET (не из тела POST/PATCH).
   */
  replaceEntry(entry: LaterEntry, serverTime?: string): void {
    this.noteMutation()
    const entries = this.snapshot.entries.some((item) => item.id === entry.id)
      ? this.snapshot.entries.map((item) => (item.id === entry.id ? entry : item))
      : [...this.snapshot.entries, entry]

    if (this.reminders.get(entry.id) !== reminderKey(entry)) this.reminders.delete(entry.id)
    this.trackDue(entry, serverTime ?? this.snapshot.serverTime, Date.now())
    this.setSnapshot({ entries })
    this.arm()
    // Уже due после сохранения: не ждать до 30 с — сразу свежий GET покажет toast.
    if (entry.status === 'due' && this.isVisible()) void this.refresh()
  }

  /** «Позже» на toast: скрывает напоминание в этой сессии, запись остаётся в списке. */
  dismissReminder(entryId: string): void {
    const entry = this.snapshot.entries.find((item) => item.id === entryId)
    if (entry) this.dismissed.add(reminderKey(entry))
    this.reminders.delete(entryId)
    this.setSnapshot({})
  }

  private noteMutation(): void {
    this.mutationEpoch += 1
    if (this.inFlight) this.rerunRequested = true
  }

  private abortInFlight(): void {
    this.abortController?.abort()
    this.abortController = null
  }

  private async load(
    token: string,
    generation: number,
    signal: AbortSignal,
    epochAtStart: number,
  ): Promise<void> {
    try {
      const response = await listLater(token, { signal })
      if (generation !== this.generation || signal.aborted) return
      // Любой успешный HTTP сбрасывает backoff до проверки свежести снимка.
      this.failures = 0
      // Ответ начат до «Готово» / переноса / сохранения — не откатываем локальный список.
      if (epochAtStart !== this.mutationEpoch) return
      this.applySuccess(response.entries, response.server_time)
    } catch (error) {
      if (generation !== this.generation || signal.aborted) return
      this.continuous = false
      if (error instanceof ApiError && error.status === 401) {
        await this.recoverFromUnauthorized(generation)
        return
      }
      this.applyFailure(error)
    }
  }

  private applySuccess(entries: LaterEntry[], serverTime: string): void {
    const receivedAt = Date.now()
    this.failures = 0
    this.hasLoaded = true
    this.pollAt = receivedAt + POLL_INTERVAL_MS

    // Hydration, returning to a hidden tab or refetch after a network error
    // must not play an old reminder. Compare the same scheduled occurrence.
    const scheduled = new Set(
      this.snapshot.entries
        .filter((entry) => entry.status === 'scheduled' && entry.due_at)
        .map(reminderKey),
    )
    let becameDue = false
    this.dueAt.clear()
    this.reminders.clear()
    for (const entry of entries) {
      this.trackDue(entry, serverTime, receivedAt)
      const key = reminderKey(entry)
      if (entry.status === 'due' && !this.dismissed.has(key)) {
        this.reminders.set(entry.id, key)
        if (this.continuous && scheduled.has(key)) becameDue = true
      }
    }

    this.setSnapshot({ entries, serverTime, status: 'ready', error: null })
    this.continuous = this.isVisible()
    if (becameDue && this.continuous) this.onDue?.()
  }

  private applyFailure(error?: unknown): void {
    this.pollAt = Date.now() + nextBackoffDelayMs(this.failures)
    this.failures += 1
    // Ошибка не превращается в пустой список: прежние записи остаются как были.
    this.setSnapshot({
      status: this.hasLoaded ? 'ready' : 'error',
      error: loadErrorMessage(error, LATER_LOAD_ERROR),
    })
  }

  /** 401 — не временный сбой: без backoff просим обычное восстановление сессии. */
  private async recoverFromUnauthorized(generation: number): Promise<void> {
    try {
      await this.credentials.recoverAuth()
    } catch {
      // Финальный отказ AuthProvider сам снимет сессию; временный — подберёт опрос ниже.
    }
    if (generation !== this.generation) return
    this.pollAt = Date.now() + MAX_POLL_INTERVAL_MS
  }

  private trackDue(entry: LaterEntry, serverTime: string | null, receivedAt: number): void {
    if (entry.status !== 'scheduled' || entry.due_at === null || serverTime === null) {
      this.dueAt.delete(entry.id)
      return
    }
    const delay = dueDelayMs(entry.due_at, serverTime)
    if (delay === null) {
      this.dueAt.delete(entry.id)
      return
    }
    this.dueAt.set(entry.id, receivedAt + Math.max(delay, MIN_DUE_REFETCH_MS))
  }

  /** Ставит ровно один таймер на ближайшее из: опрос, повтор, due_at. */
  private arm(): void {
    this.clearTimer()
    if (!this.running || this.inFlight || !this.hasLoadedOrFailed() || !this.isVisible()) return

    const now = Date.now()
    let target = this.pollAt
    // После ошибки ждём backoff. Прошедший due_at иначе даёт delay 0 и зацикливает GET.
    if (this.failures === 0) {
      for (const due of this.dueAt.values()) {
        if (due > now && due < target) target = due
      }
    }
    const delay = Math.min(Math.max(0, target - now), MAX_POLL_INTERVAL_MS)
    this.timer = setTimeout(() => {
      this.timer = null
      void this.refresh()
    }, delay)
  }

  private hasLoadedOrFailed(): boolean {
    return this.pollAt > 0
  }

  private clearTimer(): void {
    if (this.timer !== null) {
      clearTimeout(this.timer)
      this.timer = null
    }
  }

  private isVisible(): boolean {
    return !document.hidden
  }

  private readonly onVisibilityChange = (): void => {
    if (this.isVisible()) void this.refresh()
    else {
      this.continuous = false
      this.clearTimer()
    }
  }

  private readonly onFocus = (): void => {
    if (this.isVisible()) void this.refresh()
  }

  /** Сеть вернулась: перечитать Later с сервера, не полагаясь на устаревший снимок (#152). */
  private readonly onOnline = (): void => {
    this.continuous = false
    if (!this.running || !this.isVisible()) return
    if (this.inFlight) {
      this.onlineRerunRequested = true
      return
    }
    void this.refresh()
  }

  private setSnapshot(patch: Partial<LaterRemindersSnapshot>): void {
    const next = { ...this.snapshot, ...patch }
    next.activeReminder = this.pickActiveReminder(next.entries)
    this.snapshot = next
    for (const listener of this.listeners) listener()
  }

  private pickActiveReminder(entries: readonly LaterEntry[]): LaterEntry | null {
    const candidates = entries
      .filter((entry) => this.reminders.get(entry.id) === reminderKey(entry))
      .sort(compareLaterEntries)
    return candidates[0] ?? null
  }
}
