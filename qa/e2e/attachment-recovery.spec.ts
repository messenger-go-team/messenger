import { randomUUID } from 'node:crypto'
import { expect } from '@playwright/test'
import {
  chatSocket,
  history,
  login,
  openPersonalChat,
  parseFrame,
  register,
  test,
  thread,
  waitForResponse,
} from './fixtures'
import type { Frame } from './fixtures'

type AttachmentFrame = Frame & {
  payload: { attachment_ids?: string[]; code?: string }
}

test('a WebSocket attachment rejection after upload restores the caption without overwriting a new draft', async ({
  page, request, baseURL,
}) => {
  if (!baseURL) throw new Error('Configure the E2E baseURL')
  const [a, b] = [await register(request), await register(request)]
  const firstFile = { name: 'original.txt', mimeType: 'text/plain', buffer: Buffer.from('original') }
  const nextFile = { name: 'replacement.txt', mimeType: 'text/plain', buffer: Buffer.from('replacement') }
  const caption = 'Подпись к файлу'
  const attempts: AttachmentFrame[] = []
  const failures: AttachmentFrame[] = []

  await page.routeWebSocket((url) => chatSocket(url, baseURL), (client) => {
    const backend = client.connectToServer()
    client.onMessage((raw) => {
      const frame = parseFrame(raw) as AttachmentFrame | undefined
      if (frame?.type === 'message.send' && frame.payload.body === caption) {
        attempts.push(frame)
        if (attempts.length === 1) {
          // The upload is real. Emulate an unavailable (expired/missing) ID for
          // this attempt so real Chat rejects it before recording a message.
          backend.send(JSON.stringify({
            ...frame,
            payload: { ...frame.payload, attachment_ids: [randomUUID()] },
          }))
          return
        }
      }
      backend.send(raw)
    })
    backend.onMessage((raw) => {
      const frame = parseFrame(raw) as AttachmentFrame | undefined
      if (frame?.type === 'error' && frame.payload.code === 'attachment_unavailable') {
        failures.push(frame)
      }
      client.send(raw)
    })
  })

  const token = await login(page, a)
  const chatId = await openPersonalChat(page, a, b, 201)
  const uploadPath = `/chats/${chatId}/attachments`
  const composer = thread(page, b).getByRole('textbox', { name: 'Сообщение', exact: true })
  await composer.fill(caption)
  await thread(page, b).getByRole('button', { name: 'Прикрепить' }).click()
  await page.getByRole('button', { name: 'Файл', exact: true }).click()
  const dialog = page.getByRole('dialog', { name: 'Отправить файл' })
  const send = dialog.getByRole('button', { name: 'Отправить вложения' })
  await expect(dialog.getByRole('button', { name: 'Добавить файлы' })).toBeEnabled()
  await dialog.getByTestId('attachment-input').setInputFiles(firstFile)
  const [upload] = await Promise.all([waitForResponse(page, 'POST', uploadPath), send.click()])
  expect(upload.status()).toBe(201)
  const firstUpload = await upload.json()

  const reselect = thread(page, b).getByRole('button', { name: 'Выбрать вложения заново' })
  await expect(reselect).toBeVisible()
  expect(attempts).toHaveLength(1)
  expect(attempts[0].payload.attachment_ids).toEqual([firstUpload.attachment.id])
  expect(failures).toHaveLength(1)
  expect(failures[0].id).toBe(attempts[0].id)
  expect(await history(request, chatId, token)).toEqual([])

  const independentDraft = 'Отдельный черновик'
  await composer.fill(independentDraft)
  await reselect.click()
  await expect(dialog.getByRole('textbox', { name: 'Добавить подпись' })).toHaveValue(caption)
  await expect(send).toBeDisabled()
  await expect(dialog.getByRole('button', { name: 'Добавить файлы' })).toBeEnabled()
  await dialog.getByTestId('attachment-input').setInputFiles(nextFile)
  const [newUpload] = await Promise.all([waitForResponse(page, 'POST', uploadPath), send.click()])
  expect(newUpload.status()).toBe(201)
  const replacement = await newUpload.json()
  await expect(dialog).toHaveCount(0)
  await expect(thread(page, b).getByRole('button', { name: 'Скачать: replacement.txt' })).toBeVisible()
  await expect(composer).toHaveValue(independentDraft)
  await expect(reselect).toHaveCount(0)
  expect(attempts).toHaveLength(2)
  expect(attempts[1].payload.client_msg_id).not.toBe(attempts[0].payload.client_msg_id)
  expect(attempts[1].payload.attachment_ids).toEqual([replacement.attachment.id])
  expect(attempts[1].payload.attachment_ids).not.toEqual(attempts[0].payload.attachment_ids)
  expect(await history(request, chatId, token)).toEqual([
    expect.objectContaining({ body: caption, attachments: [replacement.attachment] }),
  ])
})
