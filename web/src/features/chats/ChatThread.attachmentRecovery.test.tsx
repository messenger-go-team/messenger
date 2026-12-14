import { act, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router'
import { afterEach, describe, expect, it, vi } from 'vitest'
import * as attachmentsApi from '@/api/attachments'
import { login } from '@/api/auth'
import { AuthContext, type AuthContextValue } from '@/features/auth/auth-context'
import { ChatThread } from '@/features/chats/ChatThread'
import { resetChatAccessBlocks } from '@/features/chats/chatAccessBlock'
import { WsProvider } from '@/features/ws/WsProvider'
import { MockWebSocketServer } from '@/ws/mock/server'
import { registerMockAttachment, resetMockAttachments } from '../../../mocks/data/attachments'
import { INITIAL_CHAT_ID } from '../../../mocks/data/history'

const alice = { id: '00000000-0000-4000-8000-000000000001', username: 'alice_1' }
const bob = { id: '00000000-0000-4000-8000-000000000002', username: 'bob_2' }
const oldFile = new File(['report'], 'report.txt', { type: 'text/plain' })
const newFile = new File(['new report'], 'revised.txt', { type: 'text/plain' })

async function authValue(user = alice): Promise<AuthContextValue> {
  const session = await login({ username: user.username, password: 'correct-horse-battery' })
  return {
    user: { ...user, created_at: '2026-01-01T00:00:00Z' },
    accessToken: session.access_token,
    isReady: true,
    isAuthenticated: true,
    logoutError: null,
    sessionLoadError: null,
    coordinatorEpoch: 0,
    retrySessionLoad: async () => undefined,
    login: async () => undefined,
    register: async () => undefined,
    logout: async () => undefined,
    updateUser: () => undefined,
  }
}

function thread(auth: AuthContextValue, ws: MockWebSocketServer, chatId = INITIAL_CHAT_ID) {
  return (
    <AuthContext.Provider value={auth}>
      <WsProvider webSocketFactory={ws.webSocketFactory} disableApiMockSocket>
        <MemoryRouter>
          <ChatThread chatId={chatId} peerUsername="bob_2" />
        </MemoryRouter>
      </WsProvider>
    </AuthContext.Provider>
  )
}

function registerFile(file: File) {
  return registerMockAttachment(
    INITIAL_CHAT_ID,
    alice.id,
    file.name,
    'text/plain',
    new ArrayBuffer(file.size),
  )
}

async function triggerUnavailable(
  user: ReturnType<typeof userEvent.setup>,
  ws: MockWebSocketServer,
) {
  await user.type(await screen.findByRole('textbox', { name: 'Сообщение' }), 'Старая подпись')
  const attach = await screen.findByRole('button', { name: 'Прикрепить' })
  await waitFor(() => expect(attach).toBeEnabled())
  await user.click(attach)
  await user.click(await screen.findByRole('button', { name: 'Файл' }))
  const dialog = within(await screen.findByRole('dialog', { name: 'Отправить файл' }))
  const input = dialog.getByTestId('attachment-input')
  await waitFor(() => expect(input).toBeEnabled())
  await user.upload(input, oldFile)
  ws.failNextCommand({
    code: 'attachment_unavailable',
    message: 'Attachment no longer available',
    retryable: false,
    request_type: 'message.send',
    client_msg_id: null,
  })
  await user.click(dialog.getByRole('button', { name: 'Отправить вложения' }))
  return screen.findByRole('button', { name: 'Выбрать вложения заново' })
}

afterEach(() => {
  resetMockAttachments()
  resetChatAccessBlocks()
  vi.restoreAllMocks()
})

describe('attachment reselection after WebSocket rejection', () => {
  it('reopens the original caption, preserves a new draft and submits only the replacement', async () => {
    const user = userEvent.setup()
    const originals = registerFile(oldFile)
    const replacement = registerFile(newFile)
    const upload = vi
      .spyOn(attachmentsApi, 'uploadAttachment')
      .mockResolvedValueOnce(originals)
      .mockResolvedValueOnce(replacement)
    const ws = new MockWebSocketServer({ senderId: alice.id })
    ws.ensureSequenceAtLeast(INITIAL_CHAT_ID, 6)
    render(thread(await authValue(), ws))
    const reselect = await triggerUnavailable(user, ws)
    expect(upload).toHaveBeenCalledTimes(1)
    expect(ws.received).toHaveLength(1)
    expect(ws.storedMessages).toHaveLength(0)
    expect(ws.received[0]?.payload.attachment_ids).toEqual([originals.attachment.id])

    const composer = screen.getByRole('textbox', { name: 'Сообщение' })
    await user.type(composer, 'Независимый черновик')
    await user.click(reselect)
    let dialog = within(await screen.findByRole('dialog', { name: 'Отправить файл' }))
    expect(dialog.getByRole('textbox', { name: 'Добавить подпись' })).toHaveValue('Старая подпись')
    expect(dialog.getByRole('button', { name: 'Отправить вложения' })).toBeDisabled()
    await user.click(dialog.getByRole('button', { name: 'Закрыть' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    expect(composer).toHaveValue('Независимый черновик')
    expect(ws.received).toHaveLength(1)

    await user.click(await screen.findByRole('button', { name: 'Выбрать вложения заново' }))
    dialog = within(await screen.findByRole('dialog', { name: 'Отправить файл' }))
    expect(dialog.getByRole('textbox', { name: 'Добавить подпись' })).toHaveValue('Старая подпись')
    const input = dialog.getByTestId('attachment-input')
    await waitFor(() => expect(input).toBeEnabled())
    await user.upload(input, newFile)
    await user.click(dialog.getByRole('button', { name: 'Отправить вложения' }))
    await waitFor(() => expect(ws.storedMessages).toHaveLength(1))
    expect(ws.received).toHaveLength(2)
    const [rejected, accepted] = ws.received
    expect(accepted.payload.client_msg_id).not.toBe(rejected.payload.client_msg_id)
    expect(accepted.payload).toMatchObject({
      body: 'Старая подпись',
      attachment_ids: [replacement.attachment.id],
    })
    expect(await screen.findByRole('button', { name: 'Скачать: revised.txt' })).toBeEnabled()
    expect(
      screen.queryByRole('button', { name: 'Выбрать вложения заново' }),
    ).not.toBeInTheDocument()
    expect(screen.queryByText('report.txt', { exact: true })).not.toBeInTheDocument()
    expect(screen.getAllByText('Старая подпись', { exact: true })).toHaveLength(1)
    expect(composer).toHaveValue('Независимый черновик')
  })

  it.each(['chat', 'account'] as const)(
    'does not send a stale recovery after changing %s during the replacement upload',
    async (change) => {
      const user = userEvent.setup()
      const originals = registerFile(oldFile)
      const replacement = registerFile(newFile)
      let finish!: (upload: attachmentsApi.AttachmentUpload) => void
      const uploading = new Promise<attachmentsApi.AttachmentUpload>((resolve) => {
        finish = resolve
      })
      const upload = vi
        .spyOn(attachmentsApi, 'uploadAttachment')
        .mockResolvedValueOnce(originals)
        .mockReturnValueOnce(uploading)
      const ws = new MockWebSocketServer({ senderId: alice.id })
      const auth = await authValue()
      const nextAuth = change === 'account' ? await authValue(bob) : auth
      const nextChat = change === 'chat' ? '10000000-0000-4000-8000-000000000099' : INITIAL_CHAT_ID
      const view = render(thread(auth, ws))
      const reselect = await triggerUnavailable(user, ws)
      await user.click(reselect)
      const dialog = within(await screen.findByRole('dialog', { name: 'Отправить файл' }))
      const input = dialog.getByTestId('attachment-input')
      await waitFor(() => expect(input).toBeEnabled())
      await user.upload(input, newFile)
      await user.click(dialog.getByRole('button', { name: 'Отправить вложения' }))
      await waitFor(() => expect(upload).toHaveBeenCalledTimes(2))
      const signal = upload.mock.calls[1]?.[3]
      view.rerender(thread(nextAuth, ws, nextChat))
      expect(signal?.aborted).toBe(true)
      await act(async () => finish(replacement))
      expect(ws.received).toHaveLength(1)
      expect(ws.storedMessages).toHaveLength(0)
      await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
      expect(screen.getByRole('textbox', { name: 'Сообщение' })).toHaveValue('')
    },
  )
})
