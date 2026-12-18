import { expect, test } from '@playwright/test'
import { login, register } from './fixtures'

test('only the phone web Chats list moves browser-offline status beneath its title', async ({
  page,
  context,
  request,
}) => {
  await page.setViewportSize({ width: 375, height: 812 })
  const account = await register(request)
  await login(page, account)

  const title = page.getByRole('heading', { name: 'Чаты', exact: true })
  const inlineStatus = page.locator('header').getByRole('status', { includeHidden: true })
  const banner = page.getByTestId('network-status-banner')
  const visibleStatuses = page.getByRole('status').filter({ hasText: /Нет соединения/ })
  const search = page.getByRole('searchbox', { name: 'Поиск по логину', exact: true })
  const newChat = page.getByRole('button', { name: 'Новый чат', exact: true })
  const findPerson = page.getByRole('button', { name: 'Найти человека', exact: true })
  await expect(search).toBeVisible()
  await expect(newChat).toBeVisible()
  await expect(findPerson).toBeVisible()

  try {
    await context.setOffline(true)
    await expect(inlineStatus).toHaveText('Нет соединения')
    await expect(inlineStatus).toHaveCSS('color', 'rgb(239, 68, 68)')
    await expect(banner).toBeHidden()
    await expect(visibleStatuses).toHaveCount(1)
    await expect(search).toBeHidden()
    await expect(newChat).toBeHidden()
    await expect(findPerson).toBeHidden()
    const headingBox = await title.boundingBox()
    const statusBox = await inlineStatus.boundingBox()
    expect(headingBox).not.toBeNull()
    expect(statusBox).not.toBeNull()
    expect(statusBox!.x).toBe(headingBox!.x)
    expect(statusBox!.y).toBeGreaterThanOrEqual(headingBox!.y + headingBox!.height)

    await page.setViewportSize({ width: 580, height: 812 })
    await expect(inlineStatus).toBeHidden()
    await expect(banner).toHaveText('Нет соединения. Проверьте сеть.')
    await expect(visibleStatuses).toHaveCount(1)
    await expect(search).toBeVisible()
    await expect(newChat).toBeVisible()

    await page.setViewportSize({ width: 375, height: 812 })
    await page.getByRole('link', { name: 'Контакты', exact: true }).click()
    await expect(banner).toBeVisible()
    await expect(visibleStatuses).toHaveCount(1)

    await page.getByRole('link', { name: 'Чаты', exact: true }).click()
    await expect(inlineStatus).toBeVisible()
    await expect(banner).toBeHidden()
  } finally {
    await context.setOffline(false)
  }
  await expect(inlineStatus).toHaveCount(0)
  await expect(search).toBeVisible()
  await expect(newChat).toBeVisible()
})
