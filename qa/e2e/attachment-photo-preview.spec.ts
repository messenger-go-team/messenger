import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { expect } from '@playwright/test'
import { login, messageRow, openPersonalChat, register, reloadAndReadHistory, test, thread } from './fixtures'

test('a sent photo decodes for both sides on a phone viewport and stays downloadable after reload', async ({
  page, peer, request,
}) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await peer.setViewportSize({ width: 390, height: 844 })
  const a = await register(request)
  const b = await register(request)
  await login(page, a)
  await login(peer, b)
  const chatId = await openPersonalChat(page, a, b, 201)
  expect(await openPersonalChat(peer, b, a, 200)).toBe(chatId)

  const photo = await readFile(path.resolve(__dirname, '../../web/public/icons/icon-192.png'))
  const caption = 'Фото для проверки миниатюры'
  await thread(page, b).getByRole('button', { name: 'Прикрепить', exact: true }).click()
  await page.getByRole('button', { name: 'Фото', exact: true }).click()
  const dialog = page.getByRole('dialog', { name: 'Отправить медиа', exact: true })
  await dialog.getByTestId('attachment-input').setInputFiles({
    name: 'qa-photo.png', mimeType: 'image/png', buffer: photo,
  })
  await dialog.getByLabel('Добавить подпись').fill(caption)
  await dialog.getByRole('button', { name: 'Отправить вложения', exact: true }).click()

  const sender = messageRow(page, b, caption)
  const recipient = messageRow(peer, a, caption)
  for (const row of [sender, recipient]) {
    const image = row.locator('.attachment-message-preview img')
    await expect(image).toBeVisible()
    await expect(image).toHaveAttribute('src', /^blob:/)
    expect(await image.evaluate((img: HTMLImageElement) => img.naturalWidth)).toBe(192)
  }

  await reloadAndReadHistory(peer, chatId)
  await expect(recipient.locator('.attachment-message-preview img')).toBeVisible()
  const [download] = await Promise.all([
    peer.waitForEvent('download'),
    recipient.getByRole('button', { name: 'Скачать: qa-photo.png', exact: true }).click(),
  ])
  expect(download.suggestedFilename()).toBe('qa-photo.png')
  expect(await readFile(await download.path())).toEqual(photo)
})
