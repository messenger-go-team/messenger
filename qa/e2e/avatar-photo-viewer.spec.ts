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
  await expect(backdrop).toBeHidden()
  const landscapePhone = await viewer.boundingBox()
  expect(landscapePhone!.width).toBe(1194)
  expect(landscapePhone!.height).toBe(540)
  await expect(photo).toHaveCSS('object-fit', 'contain')
  await expect(close).toBeFocused()

  await page.setViewportSize({ width: 900, height: 768 })
  await page.keyboard.press('Escape')
  await expect(viewer).toBeHidden()
  await expect(trigger).toBeFocused()

  await trigger.click()
  await expect(photo).toBeVisible()
  await page.mouse.click(10, 10)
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

test.describe('avatar viewer on touch', () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true })

  test('swipe down closes on phone and the tablet frame adapts on rotation', async ({ page, request }) => {
    const a = await register(request)
    const b = await register(request)
    await login(page, a)
    await uploadPhoto(request, page, b)
    await openPersonalChat(page, a, b, 201)
    const trigger = thread(page, b).getByRole('button', { name: `Открыть фото профиля: ${b.username}` })
    await trigger.tap()
    const viewer = page.getByRole('dialog', { name: `Фото профиля: ${b.username}` })
    const backdrop = page.locator('.attachment-photo-backdrop')
    const photo = viewer.getByRole('img')
    await expect(photo).toBeVisible()
    await expect(backdrop).toBeHidden()
    const phone = await viewer.boundingBox()
    expect(phone!.width).toBe(390)
    expect(phone!.height).toBe(844)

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

    const close = viewer.getByRole('button', { name: 'Закрыть просмотр фото', exact: true })
    await page.setViewportSize({ width: 834, height: 1194 })
    await trigger.tap()
    const tabletPhoto = await photo.elementHandle()
    expect(tabletPhoto).not.toBeNull()
    for (const [width, height] of [[834, 1194], [1194, 834]]) {
      await page.setViewportSize({ width, height })
      await expect(backdrop).toBeVisible()
      await expect(photo).toBeVisible()
      await expect(photo).toHaveCSS('object-fit', 'contain')
      await expect(close).toBeFocused()
      expect(await photo.evaluate((image, original) => image === original, tabletPhoto!)).toBe(true)
      const box = await viewer.boundingBox()
      expect(box!.width).toBeLessThan(width)
      expect(box!.height).toBeLessThan(height)
    }
    await page.touchscreen.tap(10, 10)
    await expect(viewer).toBeHidden()
    await expect(trigger).toBeFocused()
  })
})
