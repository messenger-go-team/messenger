import { randomUUID } from 'node:crypto'
import { expect } from '@playwright/test'
import type { Page } from '@playwright/test'
import {
  history,
  login,
  loginFromForm,
  messageRow,
  openPersonalChat,
  register,
  sendMessage,
  test,
  waitForResponse,
} from './fixtures'

function navigation(page: Page) {
  return page.getByRole('navigation', { name: 'Основная навигация' })
}

async function openLater(page: Page) {
  await navigation(page).getByRole('link', { name: 'Важно', exact: true }).click()
  await expect(page.getByRole('heading', { name: 'Требует внимания', exact: true })).toBeVisible()
}

async function logout(page: Page) {
  await navigation(page).getByRole('link', { name: 'Профиль', exact: true }).click()
  await page.getByRole('button', { name: 'Выйти', exact: true }).click()
  const confirmation = page.getByRole('alertdialog', { name: 'Выйти из аккаунта' })
  const [response] = await Promise.all([
    waitForResponse(page, 'POST', '/auth/logout'),
    confirmation.getByRole('button', { name: 'Выйти', exact: true }).click(),
  ])
  expect(response.status()).toBe(204)
  await expect(page).toHaveURL(/\/app\/login$/)
}

async function requestLaterOnFocus(page: Page) {
  await page.bringToFront()
  // Wake the real polling store without waiting for the periodic timer.
  await page.evaluate(() => window.dispatchEvent(new Event('focus')))
}

async function holdNextLaterResponse(page: Page) {
  return page.evaluateHandle(() => {
    const fetch = window.fetch
    const release = Promise.withResolvers<void>()
    const delivered = Promise.withResolvers<void>()
    let snapshot: { status: number; body: unknown } | undefined

    window.fetch = async (input, init) => {
      if (input !== '/later' || init?.method !== 'GET') return fetch(input, init)
      window.fetch = fetch
      const response = await fetch(input, init)
      const body: unknown = await response.json()
      // Delay consumption after the authentic body is buffered, so a logout
      // that cancels in-flight I/O cannot make the stale-result check pass by itself.
      response.json = async () => {
        snapshot = { status: response.status, body }
        await release.promise
        delivered.resolve()
        return body
      }
      return response
    }

    return {
      snapshot: () => snapshot ?? null,
      async deliver() {
        release.resolve()
        await delivered.promise
        // Let the app consume the body and render before checking the new session.
        await new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))
      },
    }
  })
}

test('Later opens the saved message, stays private after an account switch and can be completed', async ({
  page, peer, request,
}) => {
  const a = await register(request)
  const b = await register(request)
  const body = `E2E Later ${randomUUID()}`
  await login(page, a)
  await login(peer, b)
  const chatId = await openPersonalChat(page, a, b, 201)
  expect(await openPersonalChat(peer, b, a, 200)).toBe(chatId)
  await sendMessage(peer, a, body)

  await page.bringToFront()
  const original = messageRow(page, b, body)
  await expect(original).toHaveAttribute('data-message-id', /.+/)
  const messageId = (await original.getAttribute('data-message-id'))!
  await original.getByRole('button', { name: 'Действия с сообщением' }).click()
  const [save] = await Promise.all([
    waitForResponse(page, 'POST', '/later'),
    page.getByRole('menuitem', { name: 'Просто сохранить', exact: true }).click(),
  ])
  expect(save.status()).toBe(201)
  const { entry } = await save.json()
  expect(entry).toMatchObject({
    id: expect.any(String),
    due_at: null,
    message: { id: messageId, chat_id: chatId, sender_id: b.id, body },
  })
  await openLater(page)
  const openSavedMessage = page.getByRole('link', { name: 'Открыть', exact: true })
  const card = page.getByRole('listitem').filter({ hasText: body, has: openSavedMessage })
  await expect(card).toHaveCount(1)
  await expect(card).toBeVisible()

  const laterUrl = new URL('/later', peer.url()).href
  const [peerRequest] = await Promise.all([
    peer.waitForRequest((request) => request.method() === 'GET' && request.url() === laterUrl),
    requestLaterOnFocus(peer),
  ])
  const peerList = await peerRequest.response()
  if (!peerList) throw new Error('B did not receive a response to GET /later')
  expect(peerList.status()).toBe(200)
  expect(await peerList.json()).toMatchObject({ entries: [] })
  await openLater(peer)
  await expect(peer.getByText('Пока ничего не отложено', { exact: true })).toBeVisible()
  await expect(peer.getByText(body, { exact: true })).toHaveCount(0)

  await page.bringToFront()
  const [context] = await Promise.all([
    waitForResponse(page, 'GET', `/chats/${chatId}/messages/${messageId}/context`),
    card.getByRole('link', { name: 'Открыть', exact: true }).click(),
  ])
  expect(context.status()).toBe(200)
  expect(await context.json()).toMatchObject({ target_message_id: messageId })
  await expect(original).toHaveAttribute('data-message-id', messageId)
  await expect(original).toBeInViewport()
  await page.getByRole('link', { name: 'К списку напоминаний' }).click()
  await expect(original).toHaveCount(0)
  await expect(card).toBeVisible()

  const delayed = await holdNextLaterResponse(page)
  await expect.poll(async () => {
    await requestLaterOnFocus(page)
    return delayed.evaluate((state) => state.snapshot())
  },
    { message: 'A has a real successful GET /later with the active entry held before delivery' },
  ).toMatchObject({ status: 200, body: { entries: [{ id: entry.id, message: { id: messageId, body } }] } })

  // Keep the original document alive when switching accounts.
  await logout(page)
  await loginFromForm(page, b)
  await openLater(page)
  const empty = page.getByText('Пока ничего не отложено', { exact: true })
  await expect(empty).toBeVisible()
  await expect(card).toHaveCount(0)
  await delayed.evaluate((state) => state.deliver())
  await delayed.dispose()
  await expect(empty).toBeVisible()
  await expect(page.getByText(body, { exact: true })).toHaveCount(0)

  await logout(page)
  const token = await loginFromForm(page, a)
  await openLater(page)
  await expect(card).toBeVisible()
  await card.getByRole('button', { name: 'Готово', exact: true }).click()
  const [done] = await Promise.all([
    waitForResponse(page, 'POST', `/later/${entry.id}/done`),
    page.getByRole('alertdialog').getByRole('button', { name: 'Готово', exact: true }).click(),
  ])
  expect(done.status()).toBe(204)
  await expect(card).toHaveCount(0)
  const completedList = await request.get('/later', { headers: { Authorization: `Bearer ${token}` } })
  expect(completedList.status()).toBe(200)
  expect(await completedList.json()).toMatchObject({ entries: [] })
})

test('compact Later uses the counter and arrow hit target and opens a read-only context', async ({
  page, peer, request,
}) => {
  await page.setViewportSize({ width: 768, height: 1024 })
  const a = await register(request)
  const b = await register(request)
  const token = await login(page, a)
  await login(peer, b)

  const chatId = await openPersonalChat(page, a, b, 201)
  await page.getByRole('link', { name: 'К списку чатов' }).click()
  expect(await openPersonalChat(peer, b, a, 200)).toBe(chatId)
  const body = `E2E compact Later ${randomUUID()}`
  await sendMessage(peer, a, body)
  let messageId = ''
  await expect.poll(async () => {
    messageId = (await history(request, chatId, token)).find((item) => item.body === body)?.id ?? ''
    return messageId
  }).not.toBe('')
  const saved = await request.post('/later', {
    headers: { Authorization: `Bearer ${token}` },
    data: { chat_id: chatId, message_id: messageId, due_at: null },
  })
  expect(saved.status()).toBe(201)
  const { entry } = await saved.json()
  expect(entry).toMatchObject({ message: { id: messageId, chat_id: chatId } })

  await page.bringToFront()
  // The direct API write bypasses the browser's reminder store. Reload the
  // chat list and observe the fresh browser response rather than racing polling.
  const refreshed = waitForResponse(page, 'GET', '/later')
  await page.reload()
  const snapshot = await refreshed
  expect(snapshot.status()).toBe(200)
  expect(await snapshot.json()).toMatchObject({
    entries: [{ id: entry.id, message: { id: messageId, chat_id: chatId } }],
  })
  expect(await page.evaluate(() => document.hidden)).toBe(false)
  const unreadCount = async () => {
    const response = await request.get('/chats', { headers: { Authorization: `Bearer ${token}` } })
    expect(response.status()).toBe(200)
    const { chats } = await response.json() as { chats: { id: string; unread_count: number }[] }
    return chats.find((item) => item.id === chatId)?.unread_count
  }
  await expect.poll(unreadCount).toBe(1)

  await openLater(page)
  const group = page.getByRole('region', { name: 'Без срока', exact: true })
  const heading = group.getByRole('heading', { name: 'Без срока', exact: true })
  const button = group.getByRole('button', { name: 'Без срока', exact: true })
  await expect(button).toHaveAttribute('aria-description', 'Напоминаний: 1')
  for (const [width, height] of [[375, 812], [768, 1024]]) {
    await page.setViewportSize({ width, height })
    const bounds = await button.boundingBox()
    expect([bounds?.width, bounds?.height]).toEqual([52, 44])
    await expect(button).toHaveAttribute('aria-expanded', 'false')
    await heading.getByText('Без срока', { exact: true }).click()
    await expect(button).toHaveAttribute('aria-expanded', 'false')
  }
  await button.focus()
  await page.keyboard.press('Enter')
  await expect(button).toHaveAttribute('aria-expanded', 'true')

  const card = group.getByRole('listitem').filter({ hasText: body })
  const avatar = card.locator(':scope > span[aria-hidden]')
  await expect(avatar).toHaveCSS('width', '32px')
  await expect(avatar).toHaveCSS('height', '32px')
  const preview = card.getByText(body, { exact: true })
  const readLink = card.getByRole('link', { name: 'Открыть', exact: true })
  await expect.poll(async () => (await preview.boundingBox())!.x - (await readLink.boundingBox())!.x)
    .toBe(8)

  const clock = page.locator('button[aria-label="Перенести"]')
  await expect(clock).toHaveAttribute('aria-expanded', 'false')
  await clock.click()
  const reschedule = page.getByRole('dialog', { name: 'Перенести напоминание' })
  await expect(reschedule).toBeVisible()
  await expect(clock).toHaveAttribute('aria-expanded', 'true')
  await expect(clock).toHaveCSS('background-color', 'rgb(226, 232, 240)')
  await expect(clock).toHaveCSS('border-top-color', 'rgb(100, 116, 139)')
  await expect(reschedule.getByText('Напомнить', { exact: true })).toBeVisible()
  await expect(reschedule).toHaveCSS('width', '282px')
  const selectDate = reschedule.getByRole('button', { name: 'Выбрать', exact: true })
  await expect(selectDate).toHaveCSS('width', '100px')
  await expect(selectDate).toHaveCSS('height', '44px')
  await expect.poll(async () => {
    const [anchor, popup] = await Promise.all([clock.boundingBox(), reschedule.boundingBox()])
    return anchor && popup
      ? [Math.round(popup.y - (anchor.y + anchor.height)), Math.round(popup.x + popup.width - (anchor.x + anchor.width))]
      : null
  }).toEqual([0, 0])
  await page.keyboard.press('Escape')

  const reads: string[] = []
  page.on('request', (req) => {
    if (req.method() === 'POST' && new URL(req.url()).pathname === `/chats/${chatId}/read`) reads.push(req.url())
  })
  const [context] = await Promise.all([
    waitForResponse(page, 'GET', `/chats/${chatId}/messages/${messageId}/context`),
    page.getByRole('link', { name: 'Открыть', exact: true }).click(),
  ])
  expect(context.status()).toBe(200)
  await expect(page).toHaveURL(/\/app\/later$/)
  const original = messageRow(page, b, body)
  await expect(original).toBeInViewport()
  const openChat = page.getByRole('link', { name: 'Открыть чат', exact: true })
  await expect(page.getByRole('textbox', { name: 'Сообщение', exact: true })).toBeHidden()
  const cta = await openChat.boundingBox()
  expect([cta?.width, cta?.height]).toEqual([132, 44])
  expect(await unreadCount()).toBe(1)
  expect(reads).toHaveLength(0)
  await openChat.click()
  await expect(page).toHaveURL(new URL(`/app/chats/${chatId}`, page.url()).href)
  await expect(original).toBeInViewport()
  await expect(page.getByRole('textbox', { name: 'Сообщение', exact: true })).toBeVisible()
})
