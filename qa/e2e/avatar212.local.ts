import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { expect, type Locator, type Page } from '@playwright/test'
import { login, loginFromForm, openPersonalChat, register, test, thread, waitForResponse } from './fixtures'

const origins = process.env.E2E_AVATAR_FIXTURES ?? '/fixtures'
const file = (name: string) => path.join(origins, name)
const avatars = 'img[src^="blob:"]'

async function expectColor(img: Locator, color: 'red' | 'blue') {
  await expect(img).toBeVisible()
  await expect.poll(() => img.evaluate((el: HTMLImageElement) => {
    if (!el.complete || !el.naturalWidth) return 'loading'
    const canvas = document.createElement('canvas')
    canvas.width = canvas.height = 1
    const ctx = canvas.getContext('2d')!
    ctx.drawImage(el, 0, 0, 1, 1)
    const [red, , blue] = Array.from(ctx.getImageData(0, 0, 1, 1).data)
    return red > blue + 80 ? 'red' : blue > red + 80 ? 'blue' : 'different'
  })).toBe(color)
}

async function upload(page: Page, name: string, replace = false) {
  const response = waitForResponse(page, 'PUT', '/me/avatar')
  if (replace) {
    await page.getByRole('button', { name: 'Фото профиля', exact: true }).click()
    const [chooser] = await Promise.all([
      page.waitForEvent('filechooser'),
      page.getByText('Заменить фото', { exact: true }).click(),
    ])
    await chooser.setFiles(file(name))
  } else {
    await page.locator('input[type=file]').setInputFiles(file(name))
  }
  const done = await response
  expect(done.status()).toBe(200)
  const { avatar_version } = await done.json()
  expect(avatar_version).toEqual(expect.any(String))
  return avatar_version as string
}

test('avatar A/B: initials, upload, replacement across screens, failures and account switch', async ({
  page, peer, request,
}, testInfo) => {
  await page.setViewportSize({ width: 1440, height: 810 })
  await peer.setViewportSize({ width: 360, height: 810 })
  const a = await register(request)
  const b = await register(request)
  const aToken = await login(page, a)
  const bToken = await login(peer, b)
  const headers = { Authorization: 'Bearer ' + aToken }
  const chatId = await openPersonalChat(page, a, b, 201)
  expect(await openPersonalChat(peer, b, a, 200)).toBe(chatId)
  for (const [member, token] of [[a, bToken], [b, aToken]] as const) {
    const added = await request.put('/contacts/' + member.id, { headers: { Authorization: 'Bearer ' + token } })
    expect(added.ok()).toBe(true)
  }
  const version = async () => {
    const me = await request.get('/me', { headers })
    expect(me.status()).toBe(200)
    return (await me.json()).avatar_version as string | null
  }
  const header = () => thread(peer, a).locator('header')
  const profileAvatar = page.locator(avatars)
  const visiblePeer = async (color: 'red' | 'blue', screenshots = false) => {
    await peer.goto('/app/chats/' + chatId)
    await peer.reload()
    await expectColor(header().locator(avatars), color)
    if (screenshots) await peer.screenshot({ path: testInfo.outputPath('B-chat-header.png') })
    await peer.goto('/app/')
    await expectColor(peer.getByRole('link').filter({ hasText: a.username }).locator(avatars), color)
    if (screenshots) await peer.screenshot({ path: testInfo.outputPath('B-chat-list.png') })
    await peer.goto('/app/contacts')
    await expectColor(peer.getByRole('listitem').filter({ hasText: a.username }).locator(avatars), color)
    if (screenshots) await peer.screenshot({ path: testInfo.outputPath('B-contacts.png') })
  }

  await test.step('initials before upload, red PNG visible to A and B', async () => {
    await expect(header().getByText(a.username[0].toUpperCase(), { exact: true })).toBeVisible()
    await expect(header().locator(avatars)).toHaveCount(0)
    await page.goto('/app/profile')
    await expect(page.getByRole('button', { name: 'Загрузить фото профиля' })).toBeAttached()
    await expect(profileAvatar).toHaveCount(0)
    expect(await version()).toBeNull()
    await upload(page, 'avatar-red.png')
    await page.reload()
    await expectColor(profileAvatar, 'red')
    await visiblePeer('red')
  })

  let blueVersion = ''
  await test.step('replace with blue JPEG; both browsers reload; verify three peer screens', async () => {
    const redVersion = await version()
    blueVersion = await upload(page, 'avatar-blue.jpg', true)
    expect(blueVersion).not.toBe(redVersion)
    await page.reload()
    await expectColor(profileAvatar, 'blue')
    await page.screenshot({ path: testInfo.outputPath('A-profile.png') })
    await visiblePeer('blue', true)
  })

  await test.step('unsupported GIF leaves the current photo intact', async () => {
    await page.locator('input[type=file]').setInputFiles(file('unsupported.gif'))
    await expect(page.getByRole('alert').getByText('Ошибка загрузки')).toBeVisible()
    expect(await version()).toBe(blueVersion)
    await page.reload()
    await expectColor(profileAvatar, 'blue')
  })

  await test.step('interrupted A upload leaves blue intact, retry replaces it', async () => {
    const route = '**/me/avatar'
    let intercepted = false
    await page.route(route, async (r) => {
      if (r.request().method() === 'PUT') {
        intercepted = true
        await r.abort('failed')
      } else {
        await r.continue()
      }
    })
    await page.locator('input[type=file]').setInputFiles(file('avatar-red.png'))
    await expect(page.getByRole('alert').getByText('Ошибка загрузки')).toBeVisible()
    expect(intercepted).toBe(true)
    expect(await version()).toBe(blueVersion)
    await page.unroute(route)
    await page.reload()
    await expectColor(profileAvatar, 'blue')
    await upload(page, 'avatar-red.png')
    await visiblePeer('red')
  })

  await test.step('switch A browser to B while the successful A upload response is held', async () => {
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    let notify!: (status: number) => void
    const observed = new Promise<number>((resolve) => { notify = resolve })
    let finished!: () => void
    const settled = new Promise<void>((resolve) => { finished = resolve })
    const pattern = '**/me/avatar'
    await page.route(pattern, async (r) => {
      if (r.request().method() !== 'PUT') return r.continue()
      try {
        const response = await r.fetch()
        notify(response.status())
        await gate
        // Navigation can discard a response from the previous page. If it is
        // still deliverable, let it reach the browser after the account switch.
        await r.fulfill({ response }).catch(() => {})
      } catch {
        notify(0)
      } finally {
        finished()
      }
    })
    try {
      await page.locator('input[type=file]').setInputFiles(file('avatar-blue.jpg'))
      expect(await observed).toBe(200)
      await page.getByRole('button', { name: 'Выйти', exact: true }).click()
      await page.getByRole('alertdialog').getByRole('button', { name: 'Выйти', exact: true }).click()
      const currentToken = await loginFromForm(page, b)
      await page.goto('/app/profile')
      release()
      await settled
      await expect(page.getByText(b.username, { exact: true })).toBeVisible()
      await expect(page.getByRole('button', { name: 'Загрузить фото профиля' })).toBeAttached()
      await expect(profileAvatar).toHaveCount(0)
      const current = await request.get('/me', { headers: { Authorization: 'Bearer ' + currentToken } })
      expect(current.status()).toBe(200)
      expect(await current.json()).toMatchObject({ id: b.id, avatar_version: null })
      await page.screenshot({ path: testInfo.outputPath('A-browser-now-B-profile.png') })
    } finally {
      release()
      await page.unroute(pattern)
    }
  })
})

test('raw request: exact byte/pixel limits and non-destructive errors', async ({ request, page }) => {
  const a = await register(request)
  const token = await login(page, a)
  const auth = { Authorization: 'Bearer ' + token }
  const version = async () => {
    const me = await request.get('/me', { headers: auth })
    expect(me.status()).toBe(200)
    return (await me.json()).avatar_version as string | null
  }
  for (const [name, type, status] of [
    ['bytes-2097152.png', 'image/png', 200],
    ['bytes-2097153.png', 'image/png', 413],
    ['unsupported.gif', 'image/gif', 415],
    ['side-2048.png', 'image/png', 200],
    ['side-2049.png', 'image/png', 422],
    ['area-1048576.png', 'image/png', 200],
    ['area-1049600.png', 'image/png', 422],
  ] as const) {
    await test.step(name + ' -> ' + status, async () => {
      const previous = await version()
      const response = await request.put('/me/avatar', {
        headers: { ...auth, 'Content-Type': type }, data: await readFile(file(name)),
      })
      expect(response.status()).toBe(status)
      const current = await version()
      if (status === 200) expect(current).toBe((await response.json()).avatar_version)
      else expect(current).toBe(previous)
    })
  }
})
