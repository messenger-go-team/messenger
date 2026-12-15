import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { crc32 } from 'node:zlib'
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
  await expect(dialog.getByRole('button', { name: 'Добавить фото' })).toBeEnabled()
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
  for (const [client, row] of [[page, sender], [peer, recipient]] as const) {
    const trigger = row.getByRole('button', { name: 'Открыть фото: qa-photo.png', exact: true })
    await trigger.click()
    const viewer = client.getByRole('dialog', { name: 'Просмотр фото' })
    const image = viewer.getByRole('img', { name: 'qa-photo.png', exact: true })
    await expect(image).toBeVisible()
    expect(await image.evaluate((img: HTMLImageElement) => img.naturalWidth)).toBe(192)
    await client.keyboard.press('Escape')
    await expect(viewer).toBeHidden()
    await expect(trigger).toBeFocused()
  }
  const [download] = await Promise.all([
    peer.waitForEvent('download'),
    recipient.getByRole('button', { name: 'Скачать: qa-photo.png', exact: true }).click(),
  ])
  expect(download.suggestedFilename()).toBe('qa-photo.png')
  expect(await readFile(await download.path())).toEqual(photo)
})

test('mixed photo and PDF keep their height and recheck access after scrolling on mobile', async ({
  page, peer, request,
}) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await peer.setViewportSize({ width: 390, height: 844 })
  const a = await register(request)
  const b = await register(request)
  await login(page, a)
  await login(peer, b)
  const chat = await openPersonalChat(page, a, b, 201)
  await openPersonalChat(peer, b, a, 200)

  let release!: () => void
  const pause = new Promise<void>((resolve) => (release = resolve))
  let previews = 0
  await peer.route((url) => url.pathname.startsWith(`/chats/${chat}/attachments/`), async (route) => {
    if (route.request().method() === 'GET') {
      previews++
      if (previews === 2) {
        // History uses this response for both missing files and lost membership.
        await route.fulfill({
          status: 404,
          headers: { 'cache-control': 'no-store' },
          json: { code: 'attachment_not_found', message: 'Вложение не найдено.' },
        })
        return
      }
      await pause
    }
    await route.continue()
  })

  const caption = 'Фото и документ на телефоне'
  const photo = await readFile(path.resolve(__dirname, '../../web/public/icons/icon-192.png'))
  await thread(page, b).getByRole('button', { name: 'Прикрепить', exact: true }).click()
  await page.getByRole('button', { name: 'Файл', exact: true }).click()
  const dialog = page.getByRole('dialog', { name: 'Отправить файл', exact: true })
  await expect(dialog.getByRole('button', { name: 'Добавить файлы' })).toBeEnabled()
  await dialog.getByTestId('attachment-input').setInputFiles([
    { name: 'qa-photo.png', mimeType: 'image/png', buffer: photo },
    { name: 'qa-document.pdf', mimeType: 'application/pdf', buffer: Buffer.from('%PDF-1.4\n%%EOF\n') },
  ])
  await dialog.getByLabel('Добавить подпись').fill(caption)
  await dialog.getByRole('button', { name: 'Отправить вложения', exact: true }).click()

  const row = messageRow(peer, a, caption)
  const area = row.locator('.attachment-message-preview')
  const image = area.locator('img')
  const measure = () => row.evaluate((el) => el.getBoundingClientRect().height)
  try {
    await expect.poll(() => previews).toBe(1)
    expect((await area.boundingBox())?.height).toBeGreaterThan(50)
    await expect(image).toHaveCount(0)
    const before = await measure()
    release()
    await expect(image).toBeVisible()
    expect(await measure()).toBeCloseTo(before, 0)
    await expect(row.getByRole('button', { name: 'Скачать: qa-document.pdf' })).toBeEnabled()

    // Fixture-only spacer gives the real feed enough room to scroll this tile out of view.
    const feed = peer.getByTestId('chat-thread-scroll')
    await feed.evaluate((el) => {
      const spacer = document.createElement('div')
      spacer.style.height = '1500px'
      spacer.setAttribute('aria-hidden', 'true')
      el.prepend(spacer)
      el.scrollTop = 0
    })
    await expect(image).toHaveCount(0)
    expect(await measure()).toBeCloseTo(before, 0)
    const [freshResponse] = await Promise.all([
      peer.waitForResponse((response) =>
        response.request().method() === 'GET' &&
        new URL(response.url()).pathname.startsWith(`/chats/${chat}/attachments/`),
      ),
      area.scrollIntoViewIfNeeded(),
    ])
    expect(freshResponse.status()).toBe(404)
    expect(previews).toBe(2)
    await expect(image).toHaveCount(0)
    expect(await measure()).toBeCloseTo(before, 0)
    await expect(row.getByRole('button', { name: 'Скачать: qa-photo.png' })).toBeVisible()
    await expect(row.getByRole('button', { name: 'Скачать: qa-document.pdf' })).toBeEnabled()
  } finally {
    release()
  }
})

test('large photo preview and download have separate targets at 320 and 360 px', async ({
  page, peer, request,
}) => {
  await page.setViewportSize({ width: 360, height: 844 })
  await peer.setViewportSize({ width: 320, height: 844 })
  const a = await register(request)
  const b = await register(request)
  await login(page, a)
  await login(peer, b)
  const chat = await openPersonalChat(page, a, b, 201)
  await openPersonalChat(peer, b, a, 200)

  // Add a valid PNG ancillary chunk so History stores a real image above 512 KiB.
  const icon = await readFile(path.resolve(__dirname, '../../web/public/icons/icon-192.png'))
  const chunk = Buffer.alloc(700 * 1024 - icon.length, 0x78)
  chunk.writeUInt32BE(chunk.length - 12, 0)
  chunk.write('tEXt', 4, 'ascii')
  chunk.write('Comment', 8, 'ascii')
  chunk[15] = 0
  chunk.writeUInt32BE(crc32(chunk.subarray(4, -4)), chunk.length - 4)
  const photo = Buffer.concat([icon.subarray(0, -12), chunk, icon.subarray(-12)])
  const names = ['large-1.png', 'large-2.png', 'large-3.png']
  const caption = 'Три больших фотографии'
  await thread(page, b).getByRole('button', { name: 'Прикрепить', exact: true }).click()
  await page.getByRole('button', { name: 'Фото', exact: true }).click()
  const dialog = page.getByRole('dialog', { name: 'Отправить медиа', exact: true })
  await expect(dialog.getByRole('button', { name: 'Добавить фото' })).toBeEnabled()
  await dialog.getByTestId('attachment-input').setInputFiles(
    names.map((name) => ({ name, mimeType: 'image/png', buffer: photo })),
  )
  await dialog.getByLabel('Добавить подпись').fill(caption)
  await dialog.getByRole('button', { name: 'Отправить вложения', exact: true }).click()

  for (const [client, user] of [[page, b], [peer, a]] as const) {
    const row = messageRow(client, user, caption)
    for (const name of names) {
      const preview = row.getByRole('button', { name: `Показать фото: ${name}`, exact: true })
      const download = row.getByRole('button', { name: `Скачать: ${name}`, exact: true })
      await expect(preview).toBeVisible()
      await expect(download).toBeVisible()
      const previewBox = await preview.boundingBox()
      const downloadBox = await download.boundingBox()
      expect(previewBox).not.toBeNull()
      expect(downloadBox).not.toBeNull()
      expect(previewBox!.y + previewBox!.height).toBeLessThanOrEqual(downloadBox!.y)
      expect(previewBox!.height).toBeGreaterThanOrEqual(44)
      expect(downloadBox!.height).toBeGreaterThanOrEqual(44)
    }

    const [download] = await Promise.all([
      client.waitForEvent('download'),
      row.getByRole('button', { name: 'Скачать: large-1.png', exact: true }).click({
        position: { x: 4, y: 4 },
      }),
    ])
    expect(download.suggestedFilename()).toBe('large-1.png')
    expect(await readFile(await download.path())).toEqual(photo)
    await expect(row.locator('.attachment-message-preview img')).toHaveCount(0)

    const requested: string[] = []
    const downloads: string[] = []
    client.on('request', (request) => {
      const url = new URL(request.url())
      if (request.method() === 'GET' && url.pathname.startsWith(`/chats/${chat}/attachments/`)) {
        requested.push(url.pathname)
      }
    })
    client.on('download', (event) => downloads.push(event.suggestedFilename()))

    await row.getByRole('button', { name: 'Показать фото: large-1.png', exact: true }).click()
    const viewer = client.getByRole('dialog', { name: 'Просмотр фото' })
    await expect(viewer.getByRole('img', { name: 'large-1.png', exact: true })).toBeVisible()
    await expect(viewer.getByText('1 из 3')).toBeVisible()
    expect(requested).toHaveLength(1)

    await client.keyboard.press('ArrowRight')
    await expect(viewer.getByRole('img', { name: 'large-2.png', exact: true })).toBeVisible()
    await expect(viewer.getByText('2 из 3')).toBeVisible()
    expect(requested).toHaveLength(2)
    expect(requested[1]).not.toBe(requested[0])
    expect(downloads).toEqual([])

    const [original] = await Promise.all([
      client.waitForEvent('download'),
      viewer.getByRole('button', { name: 'Скачать оригинал', exact: true }).click(),
    ])
    expect(original.suggestedFilename()).toBe('large-2.png')
    expect(await readFile(await original.path())).toEqual(photo)
    await viewer.getByRole('button', { name: 'Закрыть просмотр фото', exact: true }).click()
    await expect(viewer).toBeHidden()
  }
})
