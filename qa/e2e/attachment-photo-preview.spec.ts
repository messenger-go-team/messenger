import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { crc32 } from 'node:zlib'
import { expect, type Locator, type Page } from '@playwright/test'
import { login, messageRow, openPersonalChat, register, reloadAndReadHistory, test, thread, waitForResponse, type Account } from './fixtures'

async function thumbnailSource() {
  // A real 700 KiB PNG with an ancillary chunk; the server can produce a smaller copy.
  const icon = await readFile(path.resolve(__dirname, '../../web/public/icons/icon-192.png'))
  const chunk = Buffer.alloc(700 * 1024 - icon.length, 0x78)
  chunk.writeUInt32BE(chunk.length - 12, 0)
  chunk.write('tEXt', 4, 'ascii')
  chunk.write('Comment', 8, 'ascii')
  chunk[15] = 0
  chunk.writeUInt32BE(crc32(chunk.subarray(4, -4)), chunk.length - 4)
  return Buffer.concat([icon.subarray(0, -12), chunk, icon.subarray(-12)])
}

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

  const originals: string[] = []
  const thumbnails: Record<string, string>[] = []
  for (const client of [page, peer]) {
    await client.route((url) => url.pathname.startsWith(`/chats/${chatId}/attachments/`), async (route) => {
      const req = route.request()
      const pathname = new URL(req.url()).pathname
      if (req.method() === 'GET') {
        if (pathname.endsWith('/thumbnail')) thumbnails.push(await req.allHeaders())
        else originals.push(pathname)
      }
      await route.continue()
    })
  }
  const photo = await thumbnailSource()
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

    const bubble = row.locator('[data-photo-bubble]')
    const download = row.getByRole('button', { name: 'Скачать: qa-photo.png', exact: true })
    const photoBox = (await image.boundingBox())!
    const bubbleBox = (await bubble.boundingBox())!
    const downloadBox = (await download.boundingBox())!
    const timeBox = (await row.locator('time').boundingBox())!
    expect(photoBox.x).toBeCloseTo(bubbleBox.x, 1)
    expect(photoBox.y).toBeCloseTo(bubbleBox.y, 1)
    expect(photoBox.width).toBeCloseTo(bubbleBox.width, 1)
    expect(timeBox.y).toBeGreaterThan(photoBox.y + photoBox.height)
    expect(downloadBox.y).toBeGreaterThanOrEqual(photoBox.y)
    expect(downloadBox.y + downloadBox.height).toBeLessThanOrEqual(photoBox.y + photoBox.height)
    await expect(row.getByText('qa-photo.png', { exact: true })).toHaveCount(0)
  }

  const stored = await reloadAndReadHistory(peer, chatId)
  expect(stored[0]).toMatchObject({ attachments: [{ has_thumbnail: true }] })
  await expect(recipient.locator('.attachment-message-preview img')).toBeVisible()
  expect(thumbnails.length).toBeGreaterThanOrEqual(3)
  for (const headers of thumbnails) expect(headers.authorization).toMatch(/^Bearer /)
  expect(originals).toEqual([])
  for (const [client, row] of [[page, sender], [peer, recipient]] as const) {
    const trigger = row.getByRole('button', { name: 'Открыть фото: qa-photo.png', exact: true })
    await trigger.click()
    const viewer = client.getByRole('dialog', { name: 'Просмотр фото' })
    await expect(client.locator('.attachment-photo-backdrop')).toBeHidden()
    const image = viewer.getByRole('img', { name: 'qa-photo.png', exact: true })
    await expect(image).toBeVisible()
    expect(await image.evaluate((img: HTMLImageElement) => img.naturalWidth)).toBe(192)
    const photoCaption = viewer.getByRole('region', { name: 'Подпись к фото' })
    await expect(photoCaption).toHaveText(caption)
    const captionBox = await photoCaption.boundingBox()
    const photoBox = await image.boundingBox()
    expect(captionBox!.y).toBeGreaterThanOrEqual(photoBox!.y + photoBox!.height)
    const textBox = await photoCaption.locator('p').boundingBox()
    expect(844 - textBox!.y - textBox!.height).toBeCloseTo(14, 0)
    await image.click()
    await expect(viewer).toBeVisible()
    if (client === page) {
      // The square image is letterboxed above/below in this portrait viewport.
      await viewer.locator('.attachment-photo-image').click({ position: { x: 8, y: 8 } })
    } else {
      await client.keyboard.press('Escape')
    }
    await expect(viewer).toBeHidden()
    await expect(trigger).toBeFocused()
  }
  expect(originals).toHaveLength(2)
  const [download] = await Promise.all([
    peer.waitForEvent('download'),
    recipient.getByRole('button', { name: 'Скачать: qa-photo.png', exact: true }).click(),
  ])
  expect(download.suggestedFilename()).toBe('qa-photo.png')
  expect(await readFile(await download.path())).toEqual(photo)

  // Same sent image, now in the desktop mouse layout.
  await page.setViewportSize({ width: 1440, height: 900 })
  const trigger = sender.getByRole('button', { name: 'Открыть фото: qa-photo.png', exact: true })
  await trigger.click()
  const viewer = page.getByRole('dialog', { name: 'Просмотр фото' })
  const backdrop = page.locator('.attachment-photo-backdrop')
  const image = viewer.getByRole('img', { name: 'qa-photo.png', exact: true })
  await expect(image).toBeVisible()
  await expect(backdrop).toBeVisible()
  const windowBox = await viewer.boundingBox()
  // The square image uses a narrower window than the maximum for landscape.
  expect(windowBox!.width).toBeGreaterThanOrEqual(360)
  expect(windowBox!.width / 1440).toBeLessThan(0.8)
  expect(windowBox!.height / 900).toBeGreaterThan(0.8)
  expect(windowBox!.x + windowBox!.width / 2).toBeCloseTo(720, 0)
  expect(windowBox!.y + windowBox!.height / 2).toBeCloseTo(450, 0)
  const desktopText = await viewer.getByRole('region', { name: 'Подпись к фото' }).locator('p').boundingBox()
  expect(windowBox!.y + windowBox!.height - desktopText!.y - desktopText!.height).toBeCloseTo(29, 0)
  expect(await backdrop.evaluate((element) => {
    const style = getComputedStyle(element)
    return style.backdropFilter.startsWith('blur(') &&
      style.backgroundColor.startsWith('rgba(') &&
      document.elementFromPoint(16, 200) === element
  })).toBe(true)
  await expect(page.getByTestId('chat-thread-scroll')).toBeVisible()
  for (let tab = 0; tab < 5; tab++) {
    await page.keyboard.press('Tab')
    await expect.poll(() => viewer.evaluate((dialog) => dialog.contains(document.activeElement))).toBe(true)
  }
  await image.click()
  await viewer.locator('.attachment-photo-image').click({ position: { x: 8, y: 8 } })
  await viewer.getByRole('region', { name: 'Подпись к фото' }).click()
  await expect(viewer).toBeVisible()
  await page.mouse.click(16, 200)
  await expect(viewer).toBeHidden()
  await expect(trigger).toBeFocused()
})

test('a super-wide desktop panorama uses a compact frame without cropping', async ({
  page, request,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 })
  const a = await register(request)
  const b = await register(request)
  await login(page, a)
  await openPersonalChat(page, a, b, 201)
  const panorama = Buffer.from(await page.evaluate(() => {
    const canvas = document.createElement('canvas')
    canvas.width = 1600
    canvas.height = 400
    const context = canvas.getContext('2d')!
    context.fillStyle = '#64d6db'
    context.fillRect(0, 0, canvas.width, canvas.height)
    return Array.from(atob(canvas.toDataURL('image/png').split(',')[1]), (value) => value.charCodeAt(0))
  }))
  const caption = 'Горизонтальный кадр'
  await thread(page, b).getByRole('button', { name: 'Прикрепить', exact: true }).click()
  await page.getByRole('button', { name: 'Фото', exact: true }).click()
  const compose = page.getByRole('dialog', { name: 'Отправить медиа' })
  await expect(compose.getByRole('button', { name: 'Добавить фото' })).toBeEnabled()
  await compose.getByTestId('attachment-input').setInputFiles({
    name: 'qa-panorama.png', mimeType: 'image/png', buffer: panorama,
  })
  await compose.getByLabel('Добавить подпись').fill(caption)
  await compose.getByRole('button', { name: 'Отправить вложения', exact: true }).click()
  await messageRow(page, b, caption).getByRole('button', {
    name: /^(Открыть|Показать) фото: qa-panorama\.png$/,
  }).click()

  const viewer = page.getByRole('dialog', { name: 'Просмотр фото' })
  const image = viewer.getByRole('img', { name: 'qa-panorama.png', exact: true })
  const text = viewer.getByRole('region', { name: 'Подпись к фото' }).locator('p')
  await expect(image).toBeVisible()
  await expect(text).toHaveText(caption)
  const windowBox = await viewer.boundingBox()
  expect(windowBox!.height).toBeLessThan(500)
  expect(windowBox!.width).toBeGreaterThan(1100)
  const renderedBottom = await image.evaluate((img: HTMLImageElement) => {
    const bounds = img.getBoundingClientRect()
    const scale = Math.min(bounds.width / img.naturalWidth, bounds.height / img.naturalHeight)
    return bounds.y + (bounds.height + img.naturalHeight * scale) / 2
  })
  expect(await image.evaluate((img) => getComputedStyle(img).objectFit)).toBe('contain')
  const captionTextBox = await text.boundingBox()
  expect(captionTextBox!.y - renderedBottom).toBeLessThan(32)
  expect(windowBox!.y + windowBox!.height - captionTextBox!.y - captionTextBox!.height).toBeCloseTo(29, 0)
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
  const originals: string[] = []
  await peer.route((url) => url.pathname.startsWith(`/chats/${chat}/attachments/`), async (route) => {
    if (route.request().method() === 'GET') {
      const pathname = new URL(route.request().url()).pathname
      if (!pathname.endsWith('/thumbnail')) {
        originals.push(pathname)
        return route.continue()
      }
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
  const photo = await thumbnailSource()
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
    expect(previews).toBe(1)
    const [freshResponse] = await Promise.all([
      peer.waitForResponse((response) =>
        response.request().method() === 'GET' &&
        new URL(response.url()).pathname.startsWith(`/chats/${chat}/attachments/`) &&
        new URL(response.url()).pathname.endsWith('/thumbnail'),
      ),
      area.scrollIntoViewIfNeeded(),
    ])
    expect(freshResponse.status()).toBe(404)
    expect(previews).toBe(2)
    expect(originals).toEqual([])
    await expect(row.getByRole('button', { name: 'Показать фото: qa-photo.png' })).toBeVisible()
    await expect(image).toHaveCount(0)
    expect(await measure()).toBeCloseTo(before, 0)
    await expect(row.getByRole('button', { name: 'Скачать: qa-photo.png' })).toBeVisible()
    await expect(row.getByRole('button', { name: 'Скачать: qa-document.pdf' })).toBeEnabled()
  } finally {
    release()
  }
})

test('no-thumbnail photo preview and download have separate targets at 320 and 360 px', async ({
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

  const automaticGets: string[] = []
  for (const client of [page, peer]) {
    client.on('request', (req) => {
      const pathname = new URL(req.url()).pathname
      if (req.method() === 'GET' && pathname.startsWith(`/chats/${chat}/attachments/`)) {
        automaticGets.push(pathname)
      }
    })
  }
  // The backend test fixture is already optimized, so no smaller copy is stored.
  const photo = Buffer.from(
    'UklGRkwAAABXRUJQVlA4IEAAAABQAwCdASooABQAPpFGnkslo6KhpWgAsBIJZwDO3oAAK/fDcAD+8KXX/+1of+rQ/9Wh/Ld/0fmXJzup7p/iAAAA',
    'base64',
  )
  const names = ['small-1.webp', 'small-2.webp', 'small-3.webp']
  await thread(page, b).getByRole('button', { name: 'Прикрепить', exact: true }).click()
  await page.getByRole('button', { name: 'Фото', exact: true }).click()
  const dialog = page.getByRole('dialog', { name: 'Отправить медиа', exact: true })
  await expect(dialog.getByRole('button', { name: 'Добавить фото' })).toBeEnabled()
  await dialog.getByTestId('attachment-input').setInputFiles(
    names.map((name) => ({ name, mimeType: 'image/webp', buffer: photo })),
  )
  await dialog.getByRole('button', { name: 'Отправить вложения', exact: true }).click()

  const photoRows = ([[page, b], [peer, a]] as const).map(([client, user]) => {
    const openPhoto = client.getByRole('button', { name: 'Показать фото: small-3.webp', exact: true })
    const row = thread(client, user).locator('li[data-message-id]').filter({ has: openPhoto })
    return { client, row, openPhoto }
  })
  for (const { openPhoto } of photoRows) {
    await expect(openPhoto).toBeVisible()
  }
  expect(automaticGets).toEqual([])

  for (const { client, row } of photoRows) {
    const bubble = row.locator('[data-photo-bubble]')
    const gallery = row.getByRole('list', { name: 'Вложения к сообщению' })
    const bubbleBox = (await bubble.boundingBox())!
    const galleryBox = (await gallery.boundingBox())!
    const timeBox = (await row.locator('time').boundingBox())!
    expect(galleryBox.y + galleryBox.height).toBeCloseTo(bubbleBox.y + bubbleBox.height, 1)
    expect(timeBox.y).toBeGreaterThan(galleryBox.y)
    expect(timeBox.y + timeBox.height).toBeLessThan(galleryBox.y + galleryBox.height)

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
      row.getByRole('button', { name: 'Скачать: small-1.webp', exact: true }).click({
        position: { x: 4, y: 4 },
      }),
    ])
    expect(download.suggestedFilename()).toBe('small-1.webp')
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

    await row.getByRole('button', { name: 'Показать фото: small-1.webp', exact: true }).click()
    const viewer = client.getByRole('dialog', { name: 'Просмотр фото' })
    await expect(viewer.getByRole('img', { name: 'small-1.webp', exact: true })).toBeVisible()
    await expect(viewer.getByText('1 из 3')).toBeVisible()
    expect(requested).toHaveLength(1)

    await client.keyboard.press('ArrowRight')
    await expect(viewer.getByRole('img', { name: 'small-2.webp', exact: true })).toBeVisible()
    await expect(viewer.getByText('2 из 3')).toBeVisible()
    expect(requested).toHaveLength(2)
    expect(requested[1]).not.toBe(requested[0])
    expect(downloads).toEqual([])

    // Revisiting decoded photos uses the open viewer's memory, not new GETs.
    await client.keyboard.press('ArrowLeft')
    await expect(viewer.getByRole('img', { name: 'small-1.webp', exact: true })).toBeVisible()
    await client.keyboard.press('ArrowRight')
    await expect(viewer.getByRole('img', { name: 'small-2.webp', exact: true })).toBeVisible()
    expect(requested).toHaveLength(2)

    const [original] = await Promise.all([
      client.waitForEvent('download'),
      viewer.getByRole('button', { name: 'Скачать оригинал', exact: true }).click(),
    ])
    expect(original.suggestedFilename()).toBe('small-2.webp')
    expect(await readFile(await original.path())).toEqual(photo)
    await viewer.getByRole('button', { name: 'Закрыть просмотр фото', exact: true }).click()
    await expect(viewer).toBeHidden()
  }

  // The web composer sends at most three photos. Simulate a larger History response
  // on the 320 px recipient, keeping the real last photo and its controls.
  await peer.route((url) => url.pathname === `/chats/${chat}/messages`, async (route) => {
    const response = await route.fetch()
    const history = await response.json()
    const photos = history.messages[0]?.attachments
    if (photos?.length === 3) {
      photos.unshift(...[4, 5].map((n) => ({ ...photos[0], id: randomUUID(), file_name: `extra-${n}.webp` })))
    }
    await route.fulfill({ response, json: history })
  })
  await reloadAndReadHistory(peer, chat)
  const bubble = thread(peer, a).locator('[data-photo-bubble]')
  const tiles = bubble.locator('.attachment-message-item')
  await expect(tiles).toHaveCount(5)
  const last = (await tiles.last().boundingBox())!
  const overlay = bubble.locator('time').locator('..')
  await expect(overlay).toHaveCSS('pointer-events', 'none')
  const stamp = (await overlay.boundingBox())!
  expect(stamp.x).toBeGreaterThanOrEqual(last.x)
  expect(stamp.x + stamp.width).toBeLessThanOrEqual(last.x + last.width)
  expect(stamp.y).toBeGreaterThanOrEqual(last.y)
  expect(stamp.y + stamp.height).toBeLessThanOrEqual(last.y + last.height)
})


test.describe('photo viewer on touch devices', () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true })

  test('edge taps, horizontal swipe and downward dismissal have different effects', async ({
    page, request,
  }) => {
    const a = await register(request)
    const b = await register(request)
    await login(page, a)
    await openPersonalChat(page, a, b, 201)
    const photo = await thumbnailSource()
    const caption = `Галерея для сенсорных жестов. ${'Длинная подпись для проверки прокрутки. '.repeat(24)}${'ОченьДлинноеСлово'.repeat(12)}`
    await thread(page, b).getByRole('button', { name: 'Прикрепить', exact: true }).tap()
    await page.getByRole('button', { name: 'Фото', exact: true }).tap()
    const compose = page.getByRole('dialog', { name: 'Отправить медиа', exact: true })
    await expect(compose.getByRole('button', { name: 'Добавить фото' })).toBeEnabled()
    await compose.getByTestId('attachment-input').setInputFiles(
      ['touch-1.png', 'touch-2.png', 'touch-3.png'].map((name) => ({
        name, buffer: photo, mimeType: 'image/png',
      })),
    )
    await compose.getByLabel('Добавить подпись').fill(caption)
    await compose.getByRole('button', { name: 'Отправить вложения', exact: true }).tap()

    const gallery = messageRow(page, b, caption)
    // The long caption can push the thumbnails out of the initial chat viewport.
    await gallery.getByRole('button', { name: 'Скачать: touch-1.png', exact: true }).scrollIntoViewIfNeeded()
    const trigger = gallery.getByRole('button', { name: 'Открыть фото: touch-1.png', exact: true })
    await trigger.tap()
    const viewer = page.getByRole('dialog', { name: 'Просмотр фото' })
    await expect(page.locator('.attachment-photo-backdrop')).toBeHidden()
    const photoFrame = viewer.locator('.attachment-photo-image')
    const next = viewer.getByRole('button', { name: 'Следующее фото' })
    const previous = viewer.getByRole('button', { name: 'Предыдущее фото' })
    const captionArea = viewer.getByRole('region', { name: 'Подпись к фото' })
    await expect(captionArea).toHaveText(caption)
    expect(await captionArea.evaluate((element) => element.scrollWidth - element.clientWidth)).toBeLessThanOrEqual(1)
    await expect(next.locator('svg')).toBeHidden()
    const frame = await photoFrame.boundingBox()
    expect(frame!.width).toBeGreaterThan(365)
    await photoFrame.tap()
    await expect(viewer.getByText('1 из 3')).toBeVisible()
    await next.tap()
    await expect(viewer.getByText('2 из 3')).toBeVisible()
    await expect(captionArea).toHaveText(caption)
    // A real tap can leave Chromium's :hover on the invisible edge zone.
    expect(await next.evaluate((button) => getComputedStyle(button).backgroundColor))
      .toBe('rgba(0, 0, 0, 0)')
    await previous.tap()
    await expect(viewer.getByText('1 из 3')).toBeVisible()

    const cdp = await page.context().newCDPSession(page)
    async function swipe(x: number, y: number, dx: number, dy: number) {
      for (let step = 0; step <= 6; step++) {
        await cdp.send('Input.dispatchTouchEvent', {
          type: step === 0 ? 'touchStart' : 'touchMove',
          touchPoints: [{ x: x + (dx * step) / 6, y: y + (dy * step) / 6, id: 1 }],
        })
      }
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
    }
    const initialScroll = await captionArea.evaluate((element) => {
      element.scrollTop = element.scrollHeight
      return element.scrollTop
    })
    expect(initialScroll).toBeGreaterThan(100)
    const captionBox = await captionArea.boundingBox()
    await swipe(captionBox!.x + captionBox!.width / 2, captionBox!.y + 22, 3, 100)
    await expect.poll(() => captionArea.evaluate((element) => element.scrollTop)).toBeLessThan(initialScroll)
    await expect(viewer.getByText('1 из 3')).toBeVisible()

    // Begin on the invisible right button; the same swipe must not also tap it.
    await swipe(frame!.x + frame!.width - 18, frame!.y + 230, -125, 6)
    await expect(viewer.getByText('2 из 3')).toBeVisible()
    await swipe(frame!.x + frame!.width / 2, frame!.y + 230, 2, -105)
    await expect(viewer.getByText('2 из 3')).toBeVisible()
    await swipe(frame!.x + frame!.width / 2, frame!.y + 230, 3, 125)
    await expect(viewer).toBeHidden()
    await expect(trigger).toBeFocused()
    await cdp.detach()
  })

  test('a touch tablet uses the framed viewer and dismisses on the real backdrop', async ({
    page, request,
  }) => {
    await page.setViewportSize({ width: 834, height: 1194 })
    const a = await register(request)
    const b = await register(request)
    await login(page, a)
    await openPersonalChat(page, a, b, 201)
    const photo = await thumbnailSource()
    const caption = 'Галерея на планшете'
    await thread(page, b).getByRole('button', { name: 'Прикрепить', exact: true }).tap()
    await page.getByRole('button', { name: 'Фото', exact: true }).tap()
    const compose = page.getByRole('dialog', { name: 'Отправить медиа', exact: true })
    await expect(compose.getByRole('button', { name: 'Добавить фото' })).toBeEnabled()
    await compose.getByTestId('attachment-input').setInputFiles(
      ['tablet-one.png', 'tablet-two.png'].map((name) => ({
        name, buffer: photo, mimeType: 'image/png',
      })),
    )
    await compose.getByLabel('Добавить подпись').fill(caption)
    await compose.getByRole('button', { name: 'Отправить вложения', exact: true }).tap()
    const trigger = messageRow(page, b, caption).getByRole('button', {
      name: 'Открыть фото: tablet-one.png', exact: true,
    })
    await trigger.tap()

    const viewer = page.getByRole('dialog', { name: 'Просмотр фото' })
    const backdrop = page.locator('.attachment-photo-backdrop')
    const next = viewer.getByRole('button', { name: 'Следующее фото' })
    await expect(viewer.getByRole('img', { name: 'tablet-one.png', exact: true })).toBeVisible()
    await expect(backdrop).toBeVisible()
    await expect(next.locator('svg')).toBeHidden()
    const windowBox = await viewer.boundingBox()
    expect(windowBox!.x).toBeGreaterThan(32)
    expect(windowBox!.y).toBeGreaterThan(32)
    expect(windowBox!.height).toBeLessThan(1194 * 0.8)
    expect(windowBox!.x + windowBox!.width / 2).toBeCloseTo(417, 0)
    const captionText = viewer.getByRole('region', { name: 'Подпись к фото' }).locator('p')
    await expect(captionText).toHaveText(caption)
    const text = await captionText.boundingBox()
    expect(windowBox!.y + windowBox!.height - text!.y - text!.height).toBeCloseTo(29, 0)

    await next.tap()
    await expect(viewer.getByRole('img', { name: 'tablet-two.png', exact: true })).toBeVisible()
    await captionText.tap()
    await expect(viewer).toBeVisible()
    await page.touchscreen.tap(16, 200)
    await expect(viewer).toBeHidden()
    await expect(trigger).toBeFocused()
  })
})


test.describe('captionless photo actions on touch', () => {
  test.use({ hasTouch: true })

  for (const viewport of [{ width: 375, height: 812 }, { width: 768, height: 1024 }]) {
    test(`open the separate action on loaded sent and received photos at ${viewport.width}px`, async ({
      page, peer, request,
    }) => {
      await page.setViewportSize(viewport)
      const a = await register(request)
      const b = await register(request)
      await login(page, a)
      await login(peer, b)
      const chatId = await openPersonalChat(page, a, b, 201)
      expect(await openPersonalChat(peer, b, a, 200)).toBe(chatId)
      const png = await thumbnailSource()

      async function upload(sender: Page, recipient: Account, name: string) {
        await thread(sender, recipient).getByRole('button', { name: 'Прикрепить', exact: true }).click()
        await sender.getByRole('button', { name: 'Фото', exact: true }).click()
        const composer = sender.getByRole('dialog', { name: 'Отправить медиа', exact: true })
        await expect(composer.getByRole('button', { name: 'Добавить фото' })).toBeEnabled()
        await composer.getByTestId('attachment-input').setInputFiles({
          name, mimeType: 'image/png', buffer: png,
        })
        await composer.getByRole('button', { name: 'Отправить вложения', exact: true }).click()
      }

      async function box(locator: Locator) {
        const rect = await locator.boundingBox()
        expect(rect).not.toBeNull()
        return rect!
      }

      for (const mine of [true, false]) {
        const name = mine ? 'captionless-sent.png' : 'captionless-received.png'
        let allowThumbnail!: () => void
        const held = new Promise<void>((resolve) => { allowThumbnail = resolve })
        await page.route(
          (url) => url.pathname.startsWith(`/chats/${chatId}/attachments/`) && url.pathname.endsWith('/thumbnail'),
          async (route) => { await held; await route.continue() },
          { times: 1 },
        )
        const row = thread(page, b).locator('[data-message-id]').filter({
          has: page.getByRole('button', { name: `Скачать: ${name}`, exact: true }),
        })
        const actions = row.getByRole('button', { name: 'Действия с сообщением', exact: true })
        const bubble = row.locator('[data-photo-bubble]')
        let mediaBefore = { x: 0, width: 0 }
        try {
          await upload(mine ? page : peer, mine ? b : a, name)
          await page.bringToFront()
          await expect(row.getByRole('button', { name: `Показать фото: ${name}`, exact: true })).toBeVisible()
          await expect(actions).toBeVisible()
          mediaBefore = await box(bubble)
        } finally {
          allowThumbnail()
        }

        const photo = row.getByRole('button', { name: `Открыть фото: ${name}`, exact: true })
        const image = photo.locator('img[data-ready]')
        await expect(image).toBeVisible()
        expect(await image.evaluate((img: HTMLImageElement) => img.naturalWidth)).toBe(192)
        await expect(row.getByRole('button', { name: `Скачать: ${name}`, exact: true })).toBeVisible()
        const mediaAfter = await box(bubble)
        expect(mediaAfter.x).toBeCloseTo(mediaBefore.x, 0)
        expect(mediaAfter.width).toBeCloseTo(mediaBefore.width, 0)

        // The touch target must stay outside the photo and open its own menu
        // without first focusing/activating the row with a mouse or keyboard.
        await actions.scrollIntoViewIfNeeded()
        const [actionBox, photoBox] = await Promise.all([box(actions), box(photo)])
        expect(actionBox.width).toBeGreaterThanOrEqual(44)
        expect(actionBox.height).toBeGreaterThanOrEqual(44)
        expect(actionBox.x).toBeGreaterThanOrEqual(0)
        expect(actionBox.x + actionBox.width).toBeLessThanOrEqual(viewport.width)
        if (mine) expect(actionBox.x + actionBox.width).toBeLessThanOrEqual(photoBox.x)
        else expect(actionBox.x).toBeGreaterThanOrEqual(photoBox.x + photoBox.width)
        await page.touchscreen.tap(actionBox.x + actionBox.width / 2, actionBox.y + actionBox.height / 2)
        const menu = page.getByRole('menu', { name: 'Вернуться позже', exact: true })
        await expect(menu).toBeVisible()
        const [save] = await Promise.all([
          waitForResponse(page, 'POST', '/later'),
          menu.getByRole('menuitem', { name: 'Просто сохранить', exact: true }).tap(),
        ])
        expect(save.status()).toBe(201)
        expect(save.request().postDataJSON()).toEqual({
          chat_id: chatId, message_id: await row.getAttribute('data-message-id'), due_at: null,
        })
        await expect(menu).toBeHidden()

        const viewer = page.getByRole('dialog', { name: 'Просмотр фото', exact: true })
        await photo.tap()
        await expect(viewer.getByRole('img', { name, exact: true })).toBeVisible()
        await expect(viewer.getByRole('region', { name: 'Подпись к фото' })).toHaveCount(0)
        await viewer.getByRole('button', { name: 'Закрыть просмотр фото', exact: true }).tap()
        await expect(viewer).toBeHidden()
      }
    })
  }
})
