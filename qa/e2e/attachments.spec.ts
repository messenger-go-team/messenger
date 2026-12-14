import { readFile } from 'node:fs/promises'
import { expect } from '@playwright/test'
import { history, login, openPersonalChat, register, reloadAndReadHistory, test, thread } from './fixtures'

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
