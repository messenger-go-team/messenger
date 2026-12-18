import { expect, test, type Page } from '@playwright/test'
import { login, register } from './fixtures'

const IOS_SAFARI =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1'
const IOS_HOME_SCREEN =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148'
const ANDROID =
  'Mozilla/5.0 (Linux; Android 15; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Mobile Safari/537.36'

function nav(page: Page) {
  return page.getByRole('navigation', { name: 'Основная навигация' })
}

function metrics(page: Page) {
  return nav(page).evaluate((element) => {
    const link = element.querySelector<HTMLElement>('[aria-label="Профиль"]')!
    const bar = element.getBoundingClientRect()
    const tile = link.getBoundingClientRect()
    const root = document.getElementById('root')!.getBoundingClientRect()
    return {
      barHeight: bar.height,
      tileWidth: tile.width,
      tileHeight: tile.height,
      gap: bar.bottom - tile.bottom,
      followsShell: Math.abs(bar.bottom - root.bottom) < 1,
      hit: link.contains(document.elementFromPoint(tile.x + tile.width / 2, tile.y + tile.height / 2)),
    }
  })
}

for (const { name, userAgent, width, height, gap } of [
  { name: 'iPhone Safari', userAgent: IOS_SAFARI, width: 375, height: 812, gap: 6 },
  { name: 'iPhone Home Screen UA', userAgent: IOS_HOME_SCREEN, width: 390, height: 844, gap: 6 },
  { name: 'Android Chrome', userAgent: ANDROID, width: 390, height: 844, gap: 0 },
]) {
  test.describe(name, () => {
    test.use({ userAgent, isMobile: true, hasTouch: true, viewport: { width, height } })

    test('reserves only the scoped space under the compact navigation tiles', async ({ page, request }) => {
      await login(page, await register(request))
      await expect.poll(() => metrics(page)).toEqual({
        barHeight: 60 + gap, tileWidth: 44, tileHeight: 44, gap, followsShell: true, hit: true,
      })
      // Safe area still belongs to the browser. The app adds six pixels, not the
      // physical status/gesture area (which cannot be measured in Chromium).
      await expect(page.locator('meta[name="viewport"]')).not.toHaveAttribute('content', /viewport-fit\s*=\s*cover/)
      if (userAgent !== IOS_SAFARI) return

      await page.setViewportSize({ width: 580, height: 812 })
      await expect(nav(page)).toHaveCSS('width', '68px')
      await page.setViewportSize({ width, height })
      await nav(page).getByRole('link', { name: 'Контакты', exact: true }).click()
      const search = page.getByRole('searchbox', { name: 'Поиск контактов и людей' })
      await search.focus()
      await page.evaluate(() => {
        const viewport = window.visualViewport!
        Object.defineProperties(viewport, {
          height: { configurable: true, value: 420 },
          offsetTop: { configurable: true, value: 20 },
        })
        viewport.dispatchEvent(new Event('resize'))
      })
      await expect.poll(async () => (await nav(page).boundingBox())!.y + 66).toBe(440)
      await expect.poll(() => metrics(page)).toMatchObject({
        barHeight: 66, gap: 6, followsShell: true, hit: true,
      })
      await expect(search).toBeFocused()

      await page.evaluate(() => {
        const viewport = window.visualViewport!
        Reflect.deleteProperty(viewport, 'height')
        Reflect.deleteProperty(viewport, 'offsetTop')
        viewport.dispatchEvent(new Event('resize'))
      })
      await expect.poll(async () => (await nav(page).boundingBox())!.y + 66).toBe(height)
    })
  })
}
