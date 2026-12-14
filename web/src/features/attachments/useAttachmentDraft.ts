import { useLayoutEffect, useRef, useState } from 'react'
import {
  type AttachmentLimits,
  type AttachmentScope,
  type AttachmentUpload,
  type MessageAttachment,
  attachmentErrorMessage,
  attachmentMediaType,
  attachmentScopeKey,
  formatAttachmentSize,
  getAttachmentLimits,
  isAttachmentChatDenial,
  requestForAttachmentSession,
  uploadAttachment,
  validAttachmentFileName,
} from '@/api/attachments'
import { isCoordinatorEpochCurrent } from '@/features/auth/recoverAuthSession'

export interface AttachmentDraftFile {
  key: string
  file: File
  status: 'selected' | 'uploading' | 'ready' | 'error'
  error: string | null
  previewUrl: string | null
}

interface DraftItem extends AttachmentDraftFile {
  upload: AttachmentUpload | null
}

interface DraftSnapshot {
  scope: string | null
  files: DraftItem[]
  limits: AttachmentLimits | null
  loadingLimits: boolean
  limitsError: string | null
  selectionError: string | null
  isPreparing: boolean
}

interface DraftRun {
  state: DraftSnapshot
  requests: Map<string, { controller: AbortController; promise: Promise<void> }>
  limitsRequest: AbortController | null
  nextKey: number
  selection: number
  prepareRun: symbol | null
}

const expired = (upload: AttachmentUpload) => Date.parse(upload.expires_at) <= Date.now()
const totalSize = (files: DraftItem[]) => files.reduce((total, item) => total + item.file.size, 0)

function emptyDraft(scope: string | null): DraftSnapshot {
  return {
    scope,
    files: [],
    limits: null,
    loadingLimits: false,
    limitsError: null,
    selectionError: null,
    isPreparing: false,
  }
}

function fileValidation(file: File, limits: AttachmentLimits): string | null {
  if (!file.size) return 'Файл пуст.'
  if (!validAttachmentFileName(file.name)) return 'Недопустимое имя файла.'
  if (file.size > limits.max_file_bytes) return 'Слишком большой файл.'
  const mediaType = attachmentMediaType(file.name)
  if (!mediaType || !limits.allowed_media_types.includes(mediaType)) {
    return 'Формат файла не поддерживается.'
  }
  return null
}

function validation(state: DraftSnapshot): string | null {
  const { limits, files } = state
  if (!limits) return null
  if (!limits.uploads_enabled) return 'Загрузка файлов временно отключена.'
  if (files.length > limits.max_files_per_message) {
    return `Можно отправить не более ${limits.max_files_per_message} файлов.`
  }
  if (files.length === 1 && files[0].file.size > limits.max_file_bytes) {
    return 'Слишком большой файл.'
  }
  if (totalSize(files) > limits.max_message_bytes) {
    return `Общий размер превышает ${formatAttachmentSize(limits.max_message_bytes)}.`
  }
  for (const { file } of files) {
    const error = fileValidation(file, limits)
    if (error) return error
  }
  return null
}

function revokePreview(url: string | null): void {
  if (url) URL.revokeObjectURL(url)
}

function preview(file: File, limits: AttachmentLimits): string | null {
  const mediaType = attachmentMediaType(file.name)
  if (!mediaType?.startsWith('image/') || fileValidation(file, limits)) return null
  if (typeof URL.createObjectURL !== 'function') return null
  return URL.createObjectURL(file)
}

function cancelRequests(run: DraftRun): void {
  run.limitsRequest?.abort()
  run.limitsRequest = null
  for (const { controller } of run.requests.values()) controller.abort()
  run.requests.clear()
}

/** Draft only lives in this chat/account/session. File handles, blob URLs and upload IDs are in memory. */
export function useAttachmentDraft(scope: AttachmentScope, onChatDenied?: () => void) {
  const key = attachmentScopeKey(scope)
  const accessToken = useRef(scope.accessToken)
  const currentRun = useRef<DraftRun | null>(null)
  const [snapshot, setSnapshot] = useState(() => emptyDraft(key))
  // Hide old session data on the render that first changes scope, not after an effect.
  const view = snapshot.scope === key ? snapshot : emptyDraft(key)
  if (view !== snapshot) setSnapshot(view)

  useLayoutEffect(() => {
    accessToken.current = scope.accessToken
  }, [scope.accessToken])

  useLayoutEffect(() => {
    if (key === null) return
    const run: DraftRun = {
      state: emptyDraft(key),
      requests: new Map(),
      limitsRequest: null,
      nextKey: 0,
      selection: 0,
      prepareRun: null,
    }
    currentRun.current = run
    return () => {
      currentRun.current = null
      cancelRequests(run)
      for (const { previewUrl } of run.state.files) revokePreview(previewUrl)
    }
  }, [key])

  function active(): DraftRun | null {
    const run = currentRun.current
    return run?.state.scope === key ? run : null
  }

  function update(run: DraftRun, patch: Partial<DraftSnapshot>) {
    if (currentRun.current !== run) return
    run.state = { ...run.state, ...patch }
    setSnapshot(run.state)
  }

  function updateFile(run: DraftRun, fileKey: string, patch: Partial<DraftItem>) {
    update(run, {
      files: run.state.files.map((file) => (file.key === fileKey ? { ...file, ...patch } : file)),
    })
  }

  async function loadLimits(): Promise<void> {
    const run = active()
    const token = accessToken.current
    if (!run || !token) return
    run.limitsRequest?.abort()
    const controller = new AbortController()
    run.limitsRequest = controller
    const current = () => currentRun.current === run && run.limitsRequest === controller
    update(run, { limits: null, loadingLimits: true, limitsError: null })
    try {
      const limits = await requestForAttachmentSession(
        token,
        scope.coordinatorEpoch,
        controller.signal,
        current,
        (jwt) => getAttachmentLimits(jwt, controller.signal),
      )
      if (current()) update(run, { limits, loadingLimits: false })
    } catch (error) {
      if (current()) {
        update(run, { loadingLimits: false, limitsError: attachmentErrorMessage(error, 'limits') })
      }
    } finally {
      if (current()) run.limitsRequest = null
    }
  }

  function addFiles(files: File[]): void {
    const run = active()
    const limits = run?.state.limits
    if (!run || !limits?.uploads_enabled || !files.length) return
    if (files.length > limits.max_files_per_message - run.state.files.length) {
      update(run, {
        selectionError: `Лимит вложений: ${limits.max_files_per_message}. Часть файлов нужно убрать из выбора.`,
      })
      return
    }
    run.selection++
    update(run, {
      selectionError: null,
      files: [
        ...run.state.files,
        ...files.map<DraftItem>((file) => ({
          key: String(++run.nextKey),
          file,
          status: 'selected',
          error: fileValidation(file, limits),
          previewUrl: preview(file, limits),
          upload: null,
        })),
      ],
    })
  }

  function removeFile(fileKey: string): void {
    const run = active()
    const item = run?.state.files.find((file) => file.key === fileKey)
    if (!run || !item) return
    run.selection++
    run.requests.get(fileKey)?.controller.abort()
    run.requests.delete(fileKey)
    revokePreview(item.previewUrl)
    update(run, {
      files: run.state.files.filter((file) => file.key !== fileKey),
      selectionError: null,
    })
  }

  function clear(): void {
    const run = active()
    if (!run) return
    run.selection++
    run.prepareRun = null
    cancelRequests(run)
    for (const { previewUrl } of run.state.files) revokePreview(previewUrl)
    update(run, {
      files: [],
      loadingLimits: false,
      limitsError: null,
      selectionError: null,
      isPreparing: false,
    })
  }

  async function uploadFile(run: DraftRun, fileKey: string): Promise<void> {
    const item = run.state.files.find((file) => file.key === fileKey)
    const limits = run.state.limits
    const token = accessToken.current
    if (!item || !limits?.uploads_enabled || !token || currentRun.current !== run) return
    if (item.upload && !expired(item.upload)) return
    const currentRequest = run.requests.get(fileKey)
    if (currentRequest) return currentRequest.promise
    const validationError = fileValidation(item.file, limits)
    if (validationError) return

    const controller = new AbortController()
    const current = () =>
      currentRun.current === run && run.requests.get(fileKey)?.controller === controller
    updateFile(run, fileKey, { status: 'uploading', error: null, upload: null })
    // Install the request identity before calling code which checks that identity.
    const promise = Promise.resolve().then(async () => {
      try {
        const upload = await requestForAttachmentSession(
          token,
          scope.coordinatorEpoch,
          controller.signal,
          current,
          (jwt) => uploadAttachment(scope.chatId, item.file, jwt, controller.signal),
        )
        if (current()) updateFile(run, fileKey, { status: 'ready', upload })
      } catch (error) {
        if (current()) {
          if (isAttachmentChatDenial(error)) {
            clear()
            onChatDenied?.()
            return
          }
          updateFile(run, fileKey, {
            status: 'error',
            error: attachmentErrorMessage(error, 'upload'),
          })
        }
      } finally {
        if (current()) run.requests.delete(fileKey)
      }
    })
    run.requests.set(fileKey, { controller, promise })
    return promise
  }

  async function retryFile(fileKey: string): Promise<void> {
    const run = active()
    if (run && !validation(run.state)) await uploadFile(run, fileKey)
  }

  async function prepare(): Promise<MessageAttachment[] | null> {
    const run = active()
    if (
      !run ||
      run.state.isPreparing ||
      !run.state.limits?.uploads_enabled ||
      !run.state.files.length ||
      validation(run.state)
    ) {
      return null
    }
    const selection = run.selection
    const prepareRun = Symbol()
    const validSelection = () =>
      currentRun.current === run &&
      run.selection === selection &&
      (scope.coordinatorEpoch === null || isCoordinatorEpochCurrent(scope.coordinatorEpoch))
    if (!validSelection()) return null
    run.prepareRun = prepareRun
    update(run, { isPreparing: true })
    try {
      // Upload one at a time; even if one fails the ready siblings can be reused.
      for (const { key: fileKey } of run.state.files) {
        if (!validSelection()) return null
        await uploadFile(run, fileKey)
      }
      if (!validSelection()) return null
      const attachments: MessageAttachment[] = []
      for (const file of run.state.files) {
        if (!file.upload) return null
        if (expired(file.upload)) {
          updateFile(run, file.key, { status: 'error', error: 'Срок загрузки истёк. Повторите.' })
          return null
        }
        attachments.push(file.upload.attachment)
      }
      return attachments
    } finally {
      // A new prepare after clear() owns the flag. Don't end it with an old completion.
      if (currentRun.current === run && run.prepareRun === prepareRun) {
        run.prepareRun = null
        update(run, { isPreparing: false })
      }
    }
  }

  return {
    files: view.files as AttachmentDraftFile[],
    limits: view.limits,
    loadingLimits: view.loadingLimits,
    limitsError: view.limitsError,
    isPreparing: view.isPreparing,
    validationError: validation(view),
    selectionError: view.selectionError,
    totalBytes: totalSize(view.files),
    loadLimits,
    addFiles,
    removeFile,
    retryFile,
    prepare,
    clear,
  }
}
