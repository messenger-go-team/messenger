import { expect, test, type Locator } from '@playwright/test'
import { login, register } from './fixtures'

async function hitsCenter(locator: Locator): Promise<boolean> {
  return locator.evaluate((element) => {
    const { x, y, width, height } = element.getBoundingClientRect()
    return element.contains(document.elementFromPoint(x + width / 2, y + height / 2))
  })
}

test('tablet navigation remains accessible in short landscape with the network banner', async ({
  page, request,
}) => {
  await page.setViewportSize({ width: 667, height: 240 })
  await login(page, await register(request))

  // Exercise the real network banner without failing requests from the test backend.
  const banner = page.getByTestId('network-status-banner')
  await page.evaluate(() => {
    Object.defineProperty(navigator, 'onLine', { configurable: true, get: () => false })
    window.dispatchEvent(new Event('offline'))
  })
  await expect(banner).toBeVisible()

  const rail = page.getByRole('navigation', { name: 'Основная навигация' })
  const profile = rail.getByRole('link', { name: 'Профиль', exact: true })
  for (const [width, height] of [[667, 240], [667, 290], [667, 300], [844, 390]]) {
    await test.step(`${width}×${height}`, async () => {
      await page.setViewportSize({ width, height })
      await expect.poll(() => hitsCenter(profile)).toBe(true)
      const box = await profile.boundingBox()
      expect(box?.width).toBe(44)
      expect(box?.height).toBe(44)
      expect(box!.y + box!.height).toBeLessThanOrEqual(height)
      await expect(rail.getByRole('button', { name: 'Выйти' })).toBeHidden()
    })
  }

  await page.setViewportSize({ width: 768, height: 1024 })
  await expect.poll(async () => {
    const box = (await profile.boundingBox())!
    return 1024 - box.y - box.height
  }).toBeCloseTo(24, 0)
  await page.setViewportSize({ width: 1440, height: 900 })
  await expect(rail.getByRole('button', { name: 'Выйти' })).toBeVisible()

  // At even shorter heights full hit targets no longer fit, but the rail scrolls
  // and native keyboard navigation must bring the bottom control into reach.
  await page.setViewportSize({ width: 667, height: 175 })
  await expect(rail).toHaveCSS('overflow-y', 'auto')
  await expect.poll(() => rail.evaluate((node) => node.scrollHeight > node.clientHeight)).toBe(true)
  await rail.getByRole('link', { name: 'Контакты' }).focus()
  await page.keyboard.press('Tab')
  await expect(profile).toBeFocused()
  await expect.poll(() => hitsCenter(profile)).toBe(true)
  await expect.poll(() => rail.evaluate((node) => node.scrollTop)).toBeGreaterThan(0)
  await page.keyboard.press('Enter')
  await expect(page.getByRole('heading', { name: 'Профиль', exact: true })).toBeVisible()
  await expect(page.getByRole('button', { name: 'Выйти', exact: true })).toBeVisible()
})

test('the Later privacy caption and header rule match compact web without moving Android Pilot', async ({
  page, request,
}) => {
  await page.setViewportSize({ width: 375, height: 812 })
  await login(page, await register(request))
  await page.getByRole('link', { name: 'Важно' }).click()
  const header = page.locator('[data-slot="android-later-header"]')
  const caption = header.getByText('Видно только вам', { exact: true })
  const title = header.getByRole('heading', { name: 'Требует внимания', exact: true })
  await expect(title).toBeVisible()
  const geometry = () => Promise.all([header.boundingBox(), title.boundingBox(), caption.boundingBox()])
    .then(([frame, heading, label]) => frame && heading && label
      ? [frame.height, heading.y - frame.y, label.y - heading.y - heading.height, label.height, label.x]
      : null)
  const headingTextTop = (heading: Locator) => heading.evaluate((element) => {
    const range = document.createRange()
    range.selectNodeContents(element)
    return range.getBoundingClientRect().y - element.closest('header')!.getBoundingClientRect().y
  })
  for (const [width, height, inset, titleTop] of [[375, 812, 16, 16], [768, 1024, 92, 40]]) {
    await page.setViewportSize({ width, height })
    await expect(caption).toBeVisible()
    await expect(caption).toHaveCSS('color', 'rgb(148, 163, 184)')
    await expect(header).toHaveCSS('border-bottom-width', '2px')
    await expect(header).toHaveCSS('border-bottom-color', 'rgb(240, 243, 247)')
    await expect.poll(geometry).toEqual([133, titleTop, 15, 20, inset])
    await page.evaluate(() => document.fonts.ready)
    const baseline = await headingTextTop(title)
    const tabs = page.getByRole('navigation', { name: 'Основная навигация' })
    const peers = width === 375 ? ['Чаты', 'Контакты', 'Профиль'] : ['Чаты', 'Профиль']
    for (const peer of peers) {
      await tabs.getByRole('link', { name: peer, exact: true }).click()
      const other = page.getByRole('heading', { name: peer, exact: true })
      await expect(other).toBeVisible()
      await expect.poll(() => headingTextTop(other)).toBeCloseTo(baseline, 0)
    }
    await tabs.getByRole('link', { name: 'Важно', exact: true }).click()
    await expect(title).toBeVisible()
  }

  // CI uses the production bundle. Toggle the presentation marker that
  // staging launch sets, and check its actual rendered CSS.
  await page.setViewportSize({ width: 360, height: 800 })
  await page.locator('html').evaluate((node) => node.setAttribute('data-android-pilot', ''))
  await expect(caption).toBeVisible()
  await expect.poll(geometry).toEqual([129, 37, 15, 20, 16])

  await page.locator('html').evaluate((node) => node.removeAttribute('data-android-pilot'))
  await page.setViewportSize({ width: 1440, height: 900 })
  await expect(caption).toBeVisible()
  await expect(header).toHaveCSS('border-bottom-width', '1px')
  await expect.poll(async () => (await header.boundingBox())?.height).toBe(108)
})
