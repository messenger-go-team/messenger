import { randomUUID } from 'node:crypto'
import { expect } from '@playwright/test'
import {
  login,
  messageRow,
  openPersonalChat,
  register,
  sendMessage,
  test,
  waitForResponse,
} from './fixtures'

test('reminder actions paint the same footprint and retain their distinct behavior', async ({
  page,
  peer,
  request,
}) => {
  await page.setViewportSize({ width: 375, height: 812 })
  const a = await register(request)
  const b = await register(request)
  const token = await login(page, a)
  await login(peer, b)
  const chatId = await openPersonalChat(page, a, b, 201)
  expect(await openPersonalChat(peer, b, a, 200)).toBe(chatId)
  const body = `E2E reminder toast ${randomUUID()}`
  await sendMessage(peer, a, body)
  await page.bringToFront()

  const original = messageRow(page, b, body)
  await expect(original).toHaveAttribute('data-message-id', /.+/)
  const messageId = (await original.getAttribute('data-message-id'))!
  const auth = { Authorization: `Bearer ${token}` }
  const created = await request.post('/later', {
    headers: auth,
    data: {
      chat_id: chatId,
      message_id: messageId,
      due_at: '2024-01-01T12:00:00Z',
    },
  })
  expect(created.status()).toBe(201)
  const { entry } = await created.json()
  expect(entry).toMatchObject({ status: 'due', message: { id: messageId } })

  // Seeding via REST bypasses the browser store. Reload for an authentic fresh GET.
  await page.reload()
  const toast = page.getByRole('region', { name: 'Напоминание', exact: true })
  await expect(toast.getByText(body, { exact: true })).toBeVisible()
  const postpone = toast.getByRole('button', { name: 'Позже', exact: true })
  const open = toast.getByRole('button', { name: 'Открыть', exact: true })

  for (const [width, height, buttonWidth, buttonHeight, gap] of [
    [375, 812, 100, 44, 20],
    [768, 1024, 100, 44, 8],
    [1440, 900, 80, 32, 12],
  ]) {
    await page.setViewportSize({ width, height })
    // Responsive button sizes transition; measure when both painted targets settle.
    await expect
      .poll(async () => {
        const [left, right] = await Promise.all([postpone.boundingBox(), open.boundingBox()])
        return left && right
          ? [
              left.width,
              left.height,
              right.width,
              right.height,
              right.x - left.x - left.width,
              right.y - left.y,
            ]
          : null
      })
      .toEqual([buttonWidth, buttonHeight, buttonWidth, buttonHeight, gap, 0])
    const radius = await postpone.evaluate((button) => getComputedStyle(button).borderRadius)
    await expect(open).toHaveCSS('border-radius', radius)
    await expect(postpone).toHaveCSS('border-top-style', 'solid')
    // Equal DOM boxes alone are not enough: padding-box used to cut 1px off each filled edge.
    await expect(open).toHaveCSS('background-clip', 'border-box')
    await expect(open).toHaveCSS('background-origin', 'border-box')
    await expect(open).toHaveCSS('background-image', /linear-gradient/)
  }

  await postpone.focus()
  await page.keyboard.press('Enter')
  await expect(toast).toBeHidden()
  const saved = await request.get('/later', { headers: auth })
  expect(saved.status()).toBe(200)
  expect(await saved.json()).toMatchObject({
    entries: [{ id: entry.id, status: 'due' }],
  })

  await page.setViewportSize({ width: 375, height: 812 })
  await page.reload()
  await expect(toast.getByText(body, { exact: true })).toBeVisible()
  const [context] = await Promise.all([
    waitForResponse(page, 'GET', `/chats/${chatId}/messages/${messageId}/context`),
    open.click(),
  ])
  expect(context.status()).toBe(200)
  expect(await context.json()).toMatchObject({ target_message_id: messageId })
  await expect(page).toHaveURL(/\/app\/later$/)
  await expect(toast).toBeHidden()
})
