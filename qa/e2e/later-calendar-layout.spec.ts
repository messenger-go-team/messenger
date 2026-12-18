import { randomUUID } from 'node:crypto'
import { expect, type Locator } from '@playwright/test'
import {
  login,
  messageRow,
  openPersonalChat,
  register,
  sendMessage,
  test,
  waitForResponse,
} from './fixtures'

async function dimensions(locator: Locator) {
  const box = await locator.boundingBox()
  return box ? [box.x, box.y, box.width, box.height].map(Math.round) : null
}

async function expectCompactDateTimeFields(dialog: Locator) {
  for (const name of ['Дата', 'Часы', 'Минуты']) {
    const field = dialog.getByLabel(name, { exact: true })
    await expect(field).toHaveCSS('font-size', '16px')
    await expect(field).toHaveCSS('line-height', '24px')
    await expect.poll(() => field.evaluate((input) => input.scrollWidth <= input.clientWidth)).toBe(true)
  }
}

test('reminder calendars fit a tablet and remain centered and scrollable on phones', async ({
  page,
  peer,
  request,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 })
  const a = await register(request)
  const b = await register(request)
  const body = 'Calendar ' + randomUUID()
  await login(page, a)
  await login(peer, b)
  const chatId = await openPersonalChat(page, a, b, 201)
  expect(await openPersonalChat(peer, b, a, 200)).toBe(chatId)
  await sendMessage(peer, a, body)

  await page.bringToFront()
  const message = messageRow(page, b, body)
  const actions = message.getByRole('button', {
    name: 'Действия с сообщением',
  })
  const reminder = page.getByRole('dialog', { name: 'Напомнить', exact: true })
  const calendar = page.getByRole('dialog', {
    name: 'Выбор даты',
    exact: true,
  })
  const date = reminder.getByLabel('Дата', { exact: true })

  async function openChatCalendar() {
    await actions.click()
    await page.getByRole('menuitem', { name: 'Выбрать время', exact: true }).click()
    await date.click()
  }

  await openChatCalendar()
  await expect(calendar).toHaveCSS('width', '274px')
  await page.keyboard.press('Escape')
  await expect(calendar).toHaveCount(0)
  await page.keyboard.press('Escape')
  await expect(reminder).toHaveCount(0)

  await page.setViewportSize({ width: 768, height: 1024 })
  await message.getByText(body, { exact: true }).click()
  await actions.click()
  await page.getByRole('menuitem', { name: 'Выбрать время', exact: true }).click()
  await expectCompactDateTimeFields(reminder)
  await date.click()
  await expect(calendar).toHaveCSS('width', '343px')
  await page.setViewportSize({ width: 375, height: 812 })
  await expect.poll(() => dimensions(calendar)).toEqual([16, 196, 343, 420])

  // The calendar portal must also follow the shell when a mobile browser pans
  // the visual viewport away from y=0 after opening the on-screen keyboard.
  await page.evaluate(() => {
    const viewport = window.visualViewport!
    Object.defineProperties(viewport, {
      height: { configurable: true, value: 310 },
      offsetTop: { configurable: true, value: 80 },
    })
    viewport.dispatchEvent(new Event('resize'))
  })
  try {
    await expect.poll(() => dimensions(calendar)).toEqual([16, 88, 343, 294])
  } finally {
    await page.evaluate(() => {
      const viewport = window.visualViewport!
      Reflect.deleteProperty(viewport, 'height')
      Reflect.deleteProperty(viewport, 'offsetTop')
      viewport.dispatchEvent(new Event('resize'))
    })
  }
  await expect.poll(() => dimensions(calendar)).toEqual([16, 196, 343, 420])

  // The calendar portal isn't nested in the message row or its action dialog.
  // Pointer interaction must not clear the selected message or close its picker.
  const initialDate = await date.inputValue()
  await calendar.getByRole('button', { name: 'Следующий месяц', exact: true }).click()
  await calendar.locator('button[aria-pressed]:not(:disabled)').last().click()
  await expect(calendar).toHaveCount(0)
  await expect(date).not.toHaveValue(initialDate)
  await date.click()

  // Simulate a very short visual viewport without moving the date input.
  await page.setViewportSize({ width: 375, height: 240 })
  await expect.poll(() => dimensions(calendar)).toEqual([16, 8, 343, 224])
  await expect
    .poll(() => calendar.evaluate((node) => node.scrollHeight > node.clientHeight))
    .toBe(true)
  await page.keyboard.press('Escape')
  await expect(calendar).toHaveCount(0)
  await expect(date).toBeFocused()

  await page.setViewportSize({ width: 1440, height: 900 })
  await page.keyboard.press('Escape')
  await expect(reminder).toHaveCount(0)
  await actions.click()
  const [save] = await Promise.all([
    waitForResponse(page, 'POST', '/later'),
    page.getByRole('menuitem', { name: 'Просто сохранить', exact: true }).click(),
  ])
  expect(save.status()).toBe(201)
  await page.getByRole('link', { name: 'Важно', exact: true }).click()
  await page.setViewportSize({ width: 768, height: 1024 })
  const unscheduled = page.getByRole('button', { name: 'Без срока', exact: true })
  await expect(unscheduled).toBeEnabled()
  if ((await unscheduled.getAttribute('aria-expanded')) === 'false') await unscheduled.click()
  const saved = page.getByRole('listitem').filter({ hasText: body })
  await expect(saved).toBeVisible()
  await saved.getByRole('button', { name: 'Перенести', exact: true }).click()
  const reschedule = page.getByRole('dialog', {
    name: 'Перенести напоминание',
    exact: true,
  })
  await expectCompactDateTimeFields(reschedule)
  await reschedule.getByLabel('Дата', { exact: true }).click()
  const dateSurface = calendar.getByRole('group', { name: 'Календарь', exact: true })
  const cancel = calendar.getByRole('button', { name: 'Отмена', exact: true })
  await expect(dateSurface).toHaveCSS('width', '343px')
  await expect(dateSurface).toHaveCSS('height', '420px')
  await page.setViewportSize({ width: 375, height: 812 })
  // The rendered date surface stays centered; the real reschedule actions are
  // a sibling after it, inside the same scrollable and focus-managed popover.
  await expect.poll(() => dimensions(dateSurface)).toEqual([16, 196, 343, 420])
  await expect(dateSurface.getByRole('button', { name: 'Отмена', exact: true })).toHaveCount(0)
  await expect.poll(async () => (await cancel.boundingBox())?.y ?? 0).toBeGreaterThan(616)
  await page.setViewportSize({ width: 375, height: 240 })
  await expect.poll(() => dimensions(calendar)).toEqual([16, 8, 343, 224])

  await cancel.scrollIntoViewIfNeeded()
  await expect.poll(() => calendar.evaluate((node) => node.scrollTop)).toBeGreaterThan(0)
  await cancel.click()
  await expect(calendar).toHaveCount(0)
  await expect(reschedule).toHaveCount(0)
  await expect(saved).toBeVisible()
})
