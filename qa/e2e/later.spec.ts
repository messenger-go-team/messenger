import { randomUUID } from 'node:crypto'
import { expect } from '@playwright/test'
import type { Page } from '@playwright/test'
import {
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
