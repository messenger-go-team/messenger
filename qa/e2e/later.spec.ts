import { randomUUID } from 'node:crypto'
import { expect } from '@playwright/test'
import type { Page } from '@playwright/test'
import {
  history,
  incomingFrames,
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

for (const [width, height] of [[375, 812], [768, 1024]]) {
  test(`compact Later opens a writable conversation and reads only visible messages at ${width}px`, async ({
    page, peer, request, baseURL,
  }) => {
    const senderFrames = incomingFrames(peer, baseURL!)
    await page.setViewportSize({ width, height })
    const a = await register(request)
    const b = await register(request)
    const token = await login(page, a)
    await login(peer, b)

    const chatId = await openPersonalChat(page, a, b, 201)
    await page.getByRole('link', { name: 'К списку чатов' }).click()
    expect(await openPersonalChat(peer, b, a, 200)).toBe(chatId)
    const body = `E2E compact Later ${randomUUID()}`
    // The composer normalizes newlines. A wide, wrapped body keeps the last row
    // below both compact viewports without injecting scroll/layout test hooks.
    const visibleContinuation = Array(70).fill('W'.repeat(32)).join(' ')
    const offscreenBody = `E2E offscreen ${randomUUID()}`
    await sendMessage(peer, a, body)
    await sendMessage(peer, a, visibleContinuation)
    await sendMessage(peer, a, offscreenBody)
    const seeds = async () => history(request, chatId, token)
    await expect.poll(async () => (await seeds()).map((item) => item.body))
      .toEqual([body, visibleContinuation, offscreenBody])
    const [target, continuation, offscreen] = await seeds()
    const messageId = target.id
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
    await expect.poll(unreadCount).toBe(3)

    await openLater(page)
    const group = page.getByRole('region', { name: 'Без срока', exact: true })
    const heading = group.getByRole('heading', { name: 'Без срока', exact: true })
    const button = group.getByRole('button', { name: 'Без срока', exact: true })
    await expect(button).toHaveAttribute('aria-description', 'Напоминаний: 1')
    await expect(button).toHaveCSS('width', '52px')
    await expect(button).toHaveCSS('height', '44px')
    await expect(button).toHaveAttribute('aria-expanded', 'false')
    await heading.getByText('Без срока', { exact: true }).click()
    await expect(button).toHaveAttribute('aria-expanded', 'false')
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
    if (width === 768) {
      await expect.poll(async () => {
        const [anchor, popup] = await Promise.all([clock.boundingBox(), reschedule.boundingBox()])
        return anchor && popup
          ? [Math.round(popup.y - (anchor.y + anchor.height)), Math.round(popup.x + popup.width - (anchor.x + anchor.width))]
          : null
      }).toEqual([0, 0])
    }
    await page.keyboard.press('Escape')

    const readPath = `/chats/${chatId}/read`
    const requestedReads: number[] = []
    const readResponses: { seq: number; status: number }[] = []
    page.on('request', (req) => {
      if (req.method() === 'POST' && new URL(req.url()).pathname === readPath) {
        requestedReads.push((req.postDataJSON() as { seq: number }).seq)
      }
    })
    page.on('response', (res) => {
      const req = res.request()
      if (req.method() === 'POST' && new URL(req.url()).pathname === readPath) {
        readResponses.push({ seq: (req.postDataJSON() as { seq: number }).seq, status: res.status() })
      }
    })
    const [context] = await Promise.all([
      waitForResponse(page, 'GET', `/chats/${chatId}/messages/${messageId}/context`),
      readLink.click(),
    ])
    expect(context.status()).toBe(200)
    expect(await context.json()).toMatchObject({ target_message_id: messageId })
    await expect(page).toHaveURL(/\/app\/later$/)

    const original = messageRow(page, b, body)
    const hidden = messageRow(page, b, offscreenBody)
    await expect(original).toBeInViewport()
    await expect(messageRow(page, b, visibleContinuation)).toBeInViewport()
    await expect(hidden).toHaveCount(1)
    await expect(hidden).not.toBeInViewport()
    await expect(page.getByRole('textbox', { name: 'Сообщение', exact: true })).toBeVisible()
    await expect.poll(() => readResponses).toContainEqual({ seq: continuation.seq, status: 204 })
    await expect.poll(unreadCount).toBe(1)
    const publicReads = () => senderFrames
      .filter((frame) => frame.type === 'message.read' && frame.payload.user_id === a.id && frame.payload.chat_id === chatId)
      .map((frame) => frame.payload.seq)
    await expect.poll(publicReads).toContain(continuation.seq)
    expect(Math.max(...requestedReads)).toBeLessThan(offscreen.seq)
    expect(Math.max(...publicReads().filter((seq): seq is number => seq !== undefined))).toBeLessThan(offscreen.seq)

    await original.getByText(body, { exact: true }).click()
    await original.getByRole('button', { name: 'Действия с сообщением' }).click()
    await expect(page.getByRole('menuitem', { name: 'Выбрать время', exact: true })).toBeVisible()
    await page.keyboard.press('Escape')

    const reply = `E2E send from Later ${randomUUID()}`
    await sendMessage(page, b, reply)
    await expect(messageRow(peer, a, reply)).toBeVisible()
    await expect.poll(async () => (await history(request, chatId, token)).some((item) =>
      item.sender_id === a.id && item.body === reply,
    )).toBe(true)
  })
}
