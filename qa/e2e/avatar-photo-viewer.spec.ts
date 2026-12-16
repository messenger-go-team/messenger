import { expect, test, type APIRequestContext, type Page } from '@playwright/test'
import { login, openPersonalChat, register, thread, type Account } from './fixtures'

async function uploadPhoto(request: APIRequestContext, page: Page, owner: Account) {
  const loggedIn = await request.post('/auth/login', {
    data: { username: owner.username, password: owner.password },
  })
  expect(loggedIn.status()).toBe(200)
  const { access_token: token } = await loggedIn.json()
  const photo = Buffer.from(await page.evaluate(() => {
    const canvas = document.createElement('canvas')
    canvas.width = 320
    canvas.height = 160
    const context = canvas.getContext('2d')!
    context.fillStyle = '#64d6db'
    context.fillRect(0, 0, canvas.width, canvas.height)
    return Array.from(atob(canvas.toDataURL('image/png').split(',')[1]), (value) => value.charCodeAt(0))
  }))
  const uploaded = await request.put('/me/avatar', {
    data: photo,
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'image/png' },
  })
  expect(uploaded.status()).toBe(200)
}

test('the chat header opens an uncropped avatar without another GET and restores focus', async ({
  page, request,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 })
  const a = await register(request)
  const b = await register(request)
  const noPhoto = await register(request)
  await login(page, a)
  await uploadPhoto(request, page, b)
  const avatarRequests: string[] = []
  page.on('request', (req) => {
    if (req.method() === 'GET' && new URL(req.url()).pathname === `/users/${b.id}/avatar`) {
      avatarRequests.push(req.url())
    }
  })
  await openPersonalChat(page, a, b, 201)
  const trigger = thread(page, b).getByRole('button', { name: `Открыть фото профиля: ${b.username}` })
  await expect(trigger).toBeVisible()
  expect(avatarRequests).toHaveLength(1)
  await trigger.focus()
  await page.keyboard.press('Enter')
  const viewer = page.getByRole('dialog', { name: `Фото профиля: ${b.username}` })
  const photo = viewer.getByRole('img', { name: `Аватар пользователя ${b.username}` })
  const close = viewer.getByRole('button', { name: 'Закрыть просмотр фото', exact: true })
  await expect(close).toBeFocused()
  await expect(photo).toBeVisible()
  await expect.poll(() => photo.evaluate((img: HTMLImageElement) => [img.naturalWidth, img.naturalHeight]))
    .toEqual([320, 160])
  await expect(photo).toHaveCSS('object-fit', 'contain')
  await expect(viewer.getByRole('button')).toHaveCount(1)
  await page.keyboard.press('Tab')
  await expect(close).toBeFocused()

  const backdrop = page.locator('.attachment-photo-backdrop-single')
  await page.setViewportSize({ width: 900, height: 768 })
  await expect(backdrop).toBeVisible()
  const compact = await viewer.boundingBox()
  expect(compact!.width).toBeLessThan(900)
  expect(compact!.height).toBeLessThan(768)
  expect(compact!.x + compact!.width / 2).toBeCloseTo(450, 0)
  expect(compact!.y + compact!.height / 2).toBeCloseTo(384, 0)
  await expect(close).toBeFocused()

  await page.setViewportSize({ width: 1194, height: 540 })
  expect(await page.evaluate(() => matchMedia('(hover: hover) and (pointer: fine)').matches))
    .toBe(true)
  await expect(backdrop).toBeVisible()
  const shortDesktop = await viewer.boundingBox()
  expect(shortDesktop!.width).toBeLessThan(1194)
  expect(shortDesktop!.height).toBeLessThan(540)
  expect(shortDesktop!.x + shortDesktop!.width / 2).toBeCloseTo(597, 0)
  expect(shortDesktop!.y + shortDesktop!.height / 2).toBeCloseTo(270, 0)
  await expect(photo).toHaveCSS('object-fit', 'contain')
  await expect(close).toBeFocused()
  await page.mouse.click(10, 10)
  await expect(viewer).toBeHidden()
  await expect(trigger).toBeFocused()

  await page.setViewportSize({ width: 900, height: 768 })
  await trigger.click()
  await expect(photo).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(viewer).toBeHidden()
  await expect(trigger).toBeFocused()

  // A hybrid browser may have primary pointer=fine and still emit touch events.
  await trigger.click()
  await expect(photo).toBeVisible()
  expect(await page.evaluate(() => matchMedia('(pointer: fine)').matches)).toBe(true)
  await photo.evaluate((target) => {
    const { x, y, width } = target.getBoundingClientRect()
    const touch = (offset: number) => new Touch({
      identifier: 1, target, clientX: x + width / 2, clientY: y + 20 + offset,
    })
    for (const [type, offset] of [['touchstart', 0], ['touchmove', 60], ['touchend', 120]] as const) {
      const point = touch(offset)
      target.dispatchEvent(new TouchEvent(type, {
        bubbles: true,
        changedTouches: [point],
        touches: type === 'touchend' ? [] : [point],
      }))
    }
  })
  await expect(viewer).toBeHidden()
  await expect(trigger).toBeFocused()
  expect(avatarRequests).toHaveLength(1)

  // Return to the side-by-side layout before searching for another user.
  await page.setViewportSize({ width: 1440, height: 900 })
  await openPersonalChat(page, a, noPhoto, 201)
  await expect(thread(page, noPhoto).getByRole('button', {
    name: `Открыть фото профиля: ${noPhoto.username}`,
  })).toHaveCount(0)
})

async function openChatWithAvatar(page: Page, request: APIRequestContext) {
  const a = await register(request)
  const b = await register(request)
  await login(page, a)
  await uploadPhoto(request, page, b)
  await openPersonalChat(page, a, b, 201)

  const trigger = thread(page, b).getByRole('button', { name: `Открыть фото профиля: ${b.username}` })
  const viewer = page.getByRole('dialog', { name: `Фото профиля: ${b.username}` })
  const photo = viewer.getByRole('img', { name: `Аватар пользователя ${b.username}` })
  const backdrop = page.locator('.attachment-photo-backdrop-single')
  const close = viewer.getByRole('button', { name: 'Закрыть просмотр фото', exact: true })
  return { trigger, viewer, photo, backdrop, close }
}

test.describe('avatar viewer on a touch phone', () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true })

  test('stays fullscreen in landscape and restores usable focus after a swipe', async ({ page, request }) => {
    const { trigger, viewer, photo, backdrop, close } = await openChatWithAvatar(page, request)
    await trigger.tap()
    await expect(photo).toBeVisible()
    await expect(backdrop).toBeHidden()
    const phone = await viewer.boundingBox()
    expect(phone!.width).toBe(390)
    expect(phone!.height).toBe(844)

    await close.tap()
    await expect(viewer).toBeHidden()
    await expect(trigger).toBeFocused()
    await trigger.tap()
    await expect(photo, 'a new phone tap reopens the avatar').toBeVisible()

    await page.setViewportSize({ width: 844, height: 390 })
    expect(await page.evaluate(() =>
      matchMedia('(orientation: landscape) and (hover: none) and (pointer: coarse)').matches))
      .toBe(true)
    await expect(backdrop).toBeHidden()
    const landscapePhone = await viewer.boundingBox()
    expect(landscapePhone!.width).toBe(844)
    expect(landscapePhone!.height).toBe(390)
    await expect(photo).toBeVisible()
    await expect(photo).toHaveCSS('object-fit', 'contain')
    await expect(close).toBeFocused()

    const stage = await viewer.locator('.attachment-photo-stage').boundingBox()
    const cdp = await page.context().newCDPSession(page)
    for (let step = 0; step <= 6; step++) {
      await cdp.send('Input.dispatchTouchEvent', {
        type: step === 0 ? 'touchStart' : 'touchMove',
        touchPoints: [{ x: stage!.x + stage!.width / 2, y: stage!.y + 80 + 20 * step, id: 1 }],
      })
    }
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
    await cdp.detach()
    await expect(viewer).toBeHidden()
    await expect(trigger).toBeFocused()

    // Chromium can suppress the click from a CDP tap sent immediately after
    // a synthetic swipe. Use the restored keyboard focus to test this reopen.
    await page.keyboard.press('Enter')
    await expect(photo, 'the focused avatar reopens after swipe dismissal').toBeVisible()
    await expect(close).toBeFocused()
    await page.keyboard.press('Escape')
    await expect(viewer).toBeHidden()
    await expect(trigger).toBeFocused()
  })
})

test.describe('avatar viewer on a touch tablet', () => {
  test.use({ viewport: { width: 834, height: 1194 }, hasTouch: true, isMobile: true })

  test('rotation keeps the open photo and switches layout at the tablet breakpoint', async ({ page, request }) => {
    const { trigger, viewer, photo, backdrop, close } = await openChatWithAvatar(page, request)
    await trigger.tap()
    await expect(photo, 'the avatar opens from a tablet tap').toBeVisible()
    const tabletPhoto = await photo.elementHandle()
    expect(tabletPhoto).not.toBeNull()

    async function expectTabletFrame(width: number, height: number) {
      await expect(backdrop).toBeVisible()
      await expect(photo).toBeVisible()
      await expect(photo).toHaveCSS('object-fit', 'contain')
      await expect(close).toBeFocused()
      expect(await photo.evaluate((image, original) => image === original, tabletPhoto!)).toBe(true)
      const box = await viewer.boundingBox()
      expect(box!.width).toBeLessThan(width)
      expect(box!.height).toBeLessThan(height)
    }

    try {
      await expectTabletFrame(834, 1194)
      for (const [width, height] of [[1194, 834], [580, 900], [900, 580]]) {
        await page.setViewportSize({ width, height })
        await expectTabletFrame(width, height)
      }

      // Below the app's tablet threshold on either side, keep a touch layout fullscreen.
      for (const [width, height] of [[579, 900], [900, 579]]) {
        await page.setViewportSize({ width, height })
        await expect(backdrop).toBeHidden()
        const box = await viewer.boundingBox()
        expect(box!.width).toBe(width)
        expect(box!.height).toBe(height)
        await expect(close).toBeFocused()
      }
      await page.setViewportSize({ width: 580, height: 900 })
      await expectTabletFrame(580, 900)
    } finally {
      await tabletPhoto?.dispose()
    }
    await page.touchscreen.tap(10, 10)
    await expect(viewer).toBeHidden()
    await expect(trigger).toBeFocused()
  })
})
