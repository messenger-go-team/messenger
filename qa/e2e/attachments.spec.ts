import { readFile } from 'node:fs/promises'
import { expect } from '@playwright/test'
import type { WebSocketRoute } from '@playwright/test'
import {
  chatSocket, history, login, messageRow, openPersonalChat, register, reloadAndReadHistory,
  sendMessage, test, thread,
} from './fixtures'

const chosen = [
  { name: 'one.txt', mimeType: 'text/plain', buffer: Buffer.from('Первый файл Tiding') },
  { name: 'two.txt', mimeType: 'text/plain', buffer: Buffer.from('Второй файл Tiding') },
  { name: 'three.txt', mimeType: 'text/plain', buffer: Buffer.from('Третий файл Tiding') },
]

interface SavedAttachment {
  id: string
  file_name: string
  size_bytes: number
  media_type: string
}

test('ordered file-only message reuses a ready upload, survives reload and downloads through History', async ({
  page, peer, request,
}) => {
  const [a, b] = [await register(request), await register(request)]
  await login(page, a)
  const peerToken = await login(peer, b)
  const chatId = await openPersonalChat(page, a, b, 201)
  expect(await openPersonalChat(peer, b, a, 200)).toBe(chatId)

  const uploadPath = `/chats/${chatId}/attachments`
  const attempts = new Map<string, number>()
  // Fail one actual upload at the browser boundary. Other files use real History.
  await page.route((url) => url.pathname === uploadPath, async (route) => {
    const upload = route.request()
    if (upload.method() !== 'POST') return route.continue()
    const name = chosen.find((file) => upload.postDataBuffer()?.includes(Buffer.from(file.name)))?.name
    if (name) attempts.set(name, (attempts.get(name) ?? 0) + 1)
    if (name === 'two.txt' && attempts.get(name) === 1) {
      return route.fulfill({
        status: 503,
        json: { code: 'attachment_upload_busy', message: 'File upload is busy' },
      })
    }
    return route.continue()
  })

  await thread(page, b).getByRole('button', { name: 'Прикрепить', exact: true }).click()
  await page.getByRole('button', { name: 'Файл', exact: true }).click()
  const dialog = page.getByRole('dialog', { name: 'Отправить файл' })
  await expect(dialog.getByRole('button', { name: 'Добавить файлы' })).toBeEnabled()
  await dialog.getByTestId('attachment-input').setInputFiles(chosen)
  await expect(dialog.getByText('three.txt', { exact: true })).toBeVisible()
  const send = dialog.getByRole('button', { name: 'Отправить вложения' })
  await send.click()
  const retry = dialog.getByRole('button', { name: 'Повторить загрузку: two.txt' })
  await expect(retry).toBeVisible()
  expect(await history(request, chatId, peerToken)).toEqual([])
  await retry.click()
  await expect(retry).toHaveCount(0)
  await expect(send).toBeEnabled()
  await send.click()

  const peerThread = thread(peer, a)
  const secondFile = peerThread.getByRole('button', { name: 'Скачать: two.txt', exact: true })
  await expect(secondFile).toBeEnabled()
  await expect(dialog).toHaveCount(0)
  expect([...attempts.entries()].sort()).toEqual([['one.txt', 1], ['three.txt', 1], ['two.txt', 2]])

  const stored = await reloadAndReadHistory(peer, chatId)
  expect(stored).toHaveLength(1)
  expect(stored[0].body).toBe('')
  const attachments = (stored[0] as { attachments?: SavedAttachment[] }).attachments
  expect(attachments).toEqual(chosen.map((file) => ({
    id: expect.any(String),
    file_name: file.name,
    size_bytes: file.buffer.length,
    media_type: file.mimeType,
  })))
  await expect(secondFile).toBeEnabled()

  const filePath = `${uploadPath}/${attachments?.[1].id}`
  const [download, response] = await Promise.all([
    peer.waitForEvent('download'),
    peer.waitForResponse((response) =>
      new URL(response.url()).pathname === filePath && response.request().method() === 'GET',
    ),
    secondFile.click(),
  ])
  expect(response.status()).toBe(200)
  expect((await response.request().allHeaders()).authorization).toMatch(/^Bearer /)
  expect(response.headers()['cache-control']).toContain('no-store')
  expect(download.suggestedFilename()).toBe('two.txt')
  expect(await readFile(await download.path())).toEqual(chosen[1].buffer)
})

test('a chat access denial stops remaining uploads and does not reopen the discarded draft', async ({
  page, request,
}) => {
  const [a, b] = [await register(request), await register(request)]
  const token = await login(page, a)
  const chatId = await openPersonalChat(page, a, b, 201)
  let attempts = 0
  await page.route((url) => url.pathname === `/chats/${chatId}/attachments`, (route) => {
    attempts++
    return route.fulfill({
      status: 403,
      json: { code: 'chat_membership_required', message: 'Members only' },
    })
  })

  await thread(page, b).getByRole('button', { name: 'Прикрепить', exact: true }).click()
  await page.getByRole('button', { name: 'Файл', exact: true }).click()
  const dialog = page.getByRole('dialog', { name: 'Отправить файл' })
  await expect(dialog.getByRole('button', { name: 'Добавить файлы' })).toBeEnabled()
  await dialog.getByTestId('attachment-input').setInputFiles(chosen)
  await dialog.getByRole('button', { name: 'Отправить вложения' }).click()
  await expect(page.getByText('Нет доступа к сообщениям. Повторите попытку.')).toBeVisible()
  await expect(dialog).toHaveCount(0)
  expect(attempts).toBe(1)
  expect(await history(request, chatId, token)).toEqual([])

  // History now confirms access again. The dismissed picker must stay dismissed.
  await page.getByRole('button', { name: 'Повторить', exact: true }).click()
  await expect(thread(page, b).getByRole('button', { name: 'Прикрепить' })).toBeEnabled()
  await expect(dialog).toHaveCount(0)
})


test('a recipient recovers a missed attachment through History on WebSocket reconnect without reload', async ({
  page, peer, request, baseURL,
}) => {
  if (!baseURL) throw new Error('Configure the E2E baseURL')
  let connected = 0
  let upstream: WebSocketRoute | undefined
  let allowReconnect!: () => void
  const reconnectGate = new Promise<void>((resolve) => { allowReconnect = resolve })
  await peer.routeWebSocket((url) => chatSocket(url, baseURL), async (client) => {
    connected++
    if (connected > 1) await reconnectGate
    const server = client.connectToServer()
    upstream = server
    let closing = false
    server.onClose((code, reason) => {
      if (closing) return
      closing = true
      void client.close({ code, reason })
    })
    client.onClose((code, reason) => {
      if (closing) return
      closing = true
      void server.close({ code, reason })
    })
  })

  try {
    const [a, b] = [await register(request), await register(request)]
    await login(page, a)
    const peerToken = await login(peer, b)
    const chatId = await openPersonalChat(page, a, b, 201)
    expect(await openPersonalChat(peer, b, a, 200)).toBe(chatId)
    await sendMessage(page, b, 'Последнее сообщение перед отключением')
    const before = messageRow(peer, a, 'Последнее сообщение перед отключением')
    await expect(before).toHaveAttribute('data-seq', '1')
    expect(connected).toBe(1)
    if (!upstream) throw new Error('Recipient never connected to the upstream WebSocket')
    const documentUrl = peer.url()
    const navigations: string[] = []
    peer.on('framenavigated', (frame) => {
      if (frame === peer.mainFrame()) navigations.push(frame.url())
    })

    await upstream.close({ code: 4001, reason: 'E2E controlled recipient disconnect' })
    await expect.poll(() => connected).toBe(2)

    const file = { name: 'missed.txt', mimeType: 'text/plain', buffer: Buffer.from('Пропущенное вложение') }
    const attach = thread(page, b).getByRole('button', { name: 'Прикрепить', exact: true })
    await attach.click()
    await page.getByRole('button', { name: 'Файл', exact: true }).click()
    const dialog = page.getByRole('dialog', { name: 'Отправить файл' })
    await dialog.getByTestId('attachment-input').setInputFiles(file)
    await dialog.getByRole('button', { name: 'Отправить вложения' }).click()
    await expect.poll(async () => (await history(request, chatId, peerToken)).length).toBe(2)
    const missed = (await history(request, chatId, peerToken))[1]
    expect(missed).toMatchObject({
      seq: 2,
      attachments: [{
        id: expect.any(String), file_name: file.name, size_bytes: file.buffer.length, media_type: file.mimeType,
      }],
    })
    const downloadButton = thread(peer, a).getByRole('button', { name: 'Скачать: missed.txt', exact: true })
    await expect(downloadButton).toHaveCount(0)

    const caughtUp = peer.waitForResponse(async (response) => {
      const url = new URL(response.url())
      if (response.request().method() !== 'GET' || url.pathname !== `/chats/${chatId}/messages` ||
          !url.searchParams.has('after_seq') || response.status() !== 200) return false
      const { messages } = await response.json()
      return messages.some((message: { id: string }) => message.id === missed.id)
    }, { timeout: 10_000 })
    allowReconnect()
    await caughtUp
    await expect(downloadButton).toBeEnabled()
    await expect(downloadButton).toHaveCount(1)
    const [download] = await Promise.all([peer.waitForEvent('download'), downloadButton.click()])
    expect(await readFile(await download.path())).toEqual(file.buffer)
    expect(navigations).toEqual([])
    await expect(peer).toHaveURL(documentUrl)
  } finally {
    allowReconnect()
  }
})
