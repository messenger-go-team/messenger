import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { expect, type Locator, type Page } from '@playwright/test'
import { login, loginFromForm, openPersonalChat, register, test, thread, waitForResponse } from './fixtures'

const origins = process.env.E2E_AVATAR_FIXTURES ?? '/fixtures'
const file = (name: string) => path.join(origins, name)
const avatars = 'img[src^="blob:"]'
const profileAvatarInput = 'input[type=file][accept="image/jpeg,image/png"]'
const profileAvatarGroup = 'main div:has(> ' + profileAvatarInput + ')'

interface DeferredAvatarUpload {
  backend: { status: number; version: string | null } | null
  consumedVersion: string | null
  release: () => void
  restore: () => void
}

interface ProfileAvatarWatch {
  report: () => { groupsSeen: number; imagesSeen: number }
  stop: () => void
}

declare global {
  interface Window {
    avatar212DeferredUpload?: DeferredAvatarUpload
    avatar212ProfileWatch?: ProfileAvatarWatch
  }
}

async function deferAvatarSuccess(page: Page) {
  await page.evaluate(() => {
    const originalFetch = window.fetch
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    const state: DeferredAvatarUpload = {
      backend: null,
      consumedVersion: null,
      release,
      restore: () => {
        release()
        window.fetch = originalFetch
        delete window.avatar212DeferredUpload
      },
    }
    window.avatar212DeferredUpload = state
    let caught = false
    window.fetch = async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : input, location.href)
      const method = init?.method ?? (input instanceof Request ? input.method : 'GET')
      if (caught || method !== 'PUT' || url.origin !== location.origin || url.pathname !== '/me/avatar') {
        return originalFetch.call(window, input, init)
      }
      caught = true
      const response = await originalFetch.call(window, input, init)
      const backendJSON = response.ok ? await response.clone().json() : null
      state.backend = { status: response.status, version: backendJSON?.avatar_version ?? null }
      await gate

      const readJSON = response.json.bind(response)
      response.json = async () => {
        const payload = await readJSON()
        // Record the application's own read, not the clone above. Let the
        // promise continuations (API → upload handler) run before signaling.
        setTimeout(() => { state.consumedVersion = payload.avatar_version ?? null }, 0)
        return payload
      }
      return response
    }
  })
}

async function watchProfileAvatar(page: Page) {
  await page.evaluate((inputSelector) => {
    const groups = new Set<Element>()
    const images = new Set<HTMLImageElement>()

    const rememberGroup = (group: Element | null) => {
      if (!group || group.localName !== 'div') return
      const main = group.closest('main')
      // The exact file picker anchors the avatar group. The heading excludes
      // any connected picker in another view; removed groups can be detached.
      if ((group.isConnected || main) && main?.querySelector('h1')?.textContent?.trim() !== 'Профиль') return
      groups.add(group)
    }
    const rememberPickers = (root: Node) => {
      if (!(root instanceof Element)) return
      if (root.matches(inputSelector)) rememberGroup(root.parentElement)
      for (const input of root.querySelectorAll(inputSelector)) rememberGroup(input.parentElement)
    }
    const rememberImages = (root: Node) => {
      if (!(root instanceof Element)) return
      if (root instanceof HTMLImageElement) images.add(root)
      for (const img of root.querySelectorAll('img')) images.add(img)
    }

    const process = (records: MutationRecord[]) => {
      if (!/^\/app\/profile\/?$/.test(location.pathname)) return

      // Mutation records keep nodes that have already been removed. Recover
      // their parent links too, so image changes in a branch detached in the
      // very same delivery batch don't disappear from the observation.
      const previousParents = new Map<Node, Set<Node>>()
      for (const record of records) {
        for (const node of [...record.addedNodes, ...record.removedNodes]) {
          let parents = previousParents.get(node)
          if (!parents) previousParents.set(node, parents = new Set())
          parents.add(record.target)
          if (node instanceof Element && node.matches(inputSelector)) {
            rememberGroup(record.target instanceof Element ? record.target : null)
          }
          rememberPickers(node)
        }
      }
      const inAvatarGroup = (node: Node) => {
        const pending = [node]
        const visited = new Set<Node>()
        for (const part of pending) {
          if (part instanceof Element && groups.has(part)) return true
          if (visited.has(part)) continue
          visited.add(part)
          if (part.parentNode) pending.push(part.parentNode)
          pending.push(...(previousParents.get(part) ?? []))
        }
        return false
      }
      for (const group of groups) rememberImages(group)
      for (const record of records) {
        if (!inAvatarGroup(record.target)) continue
        if (record.target instanceof HTMLImageElement) images.add(record.target)
        for (const node of [...record.addedNodes, ...record.removedNodes]) rememberImages(node)
      }
    }

    const observer = new MutationObserver(process)
    observer.observe(document.body, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: ['src', 'srcset'],
    })
    window.avatar212ProfileWatch = {
      report: () => {
        process(observer.takeRecords())
        return { groupsSeen: groups.size, imagesSeen: images.size }
      },
      stop: () => {
        observer.disconnect()
        delete window.avatar212ProfileWatch
      },
    }
  }, profileAvatarInput)
}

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
  const a = await register(request, 'a212_')
  const b = await register(request, 'b212_')
  const aInitial = a.username[0].toUpperCase()
  const bInitial = b.username[0].toUpperCase()
  expect(aInitial).not.toBe(bInitial)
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
    await expect(header().getByText(aInitial, { exact: true })).toBeVisible()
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

  await test.step('aborted A browser request leaves blue intact, retry replaces it', async () => {
    const route = '**/me/avatar'
    await page.route(route, async (r) => {
      if (r.request().method() === 'PUT') {
        await r.abort('aborted')
      } else {
        await r.continue()
      }
    })
    try {
      const [aborted] = await Promise.all([
        page.waitForEvent('requestfailed', { predicate: (r) =>
          r.method() === 'PUT' && new URL(r.url()).pathname === '/me/avatar' }),
        page.locator('input[type=file]').setInputFiles(file('avatar-red.png')),
      ])
      expect(aborted.failure()?.errorText).toMatch(/ABORTED/i)
      await expect(page.getByRole('alert').getByText('Ошибка загрузки')).toBeVisible()
      expect(await version()).toBe(blueVersion)
    } finally {
      await page.unroute(route)
    }
    await page.reload()
    await expectColor(profileAvatar, 'blue')
    await upload(page, 'avatar-red.png')
    await visiblePeer('red')
  })

  await test.step('browser processes A’s late success after switching to B', async () => {
    await deferAvatarSuccess(page)
    try {
      await page.locator('input[type=file]').setInputFiles(file('avatar-blue.jpg'))
      const backend = () => page.evaluate(() => window.avatar212DeferredUpload?.backend)
      await expect.poll(backend, { message: 'A’s actual upload completed on the backend' })
        .toEqual({ status: 200, version: expect.any(String) })
      const uploaded = await backend()
      expect(await version()).toBe(uploaded?.version)

      await page.getByRole('button', { name: 'Выйти', exact: true }).click()
      await page.getByRole('alertdialog').getByRole('button', { name: 'Выйти', exact: true }).click()
      const currentToken = await loginFromForm(page, b)
      // Watch before the SPA mount; in B's chat list, A's photo is legitimate.
      // Avoid a full navigation so the old upload continuation stays alive.
      await watchProfileAvatar(page)
      await page.getByRole('link', { name: 'Профиль', exact: true }).click()
      const bAvatar = page.locator(profileAvatarGroup)
      const expectBInitial = async () => {
        await expect(page.getByText(b.username, { exact: true })).toBeVisible()
        await expect(bAvatar.getByText(bInitial, { exact: true })).toBeVisible()
        await expect(bAvatar.getByText(aInitial, { exact: true })).toHaveCount(0)
        await expect(bAvatar.getByRole('button', { name: 'Загрузить фото профиля' })).toBeVisible()
        await expect(bAvatar.locator('img')).toHaveCount(0)
      }
      await expectBInitial()
      const report = () => page.evaluate(() => window.avatar212ProfileWatch?.report())
      const mount = await report()
      expect(mount?.groupsSeen, 'the observer saw B’s profile mount').toBeGreaterThan(0)
      expect(mount?.imagesSeen, 'no image appeared while mounting B’s profile').toBe(0)

      await page.evaluate(() => window.avatar212DeferredUpload!.release())
      await expect.poll(
        () => page.evaluate(() => window.avatar212DeferredUpload?.consumedVersion),
        { message: 'the browser read A’s successful response after B logged in' },
      ).toBe(uploaded?.version)

      await expectBInitial()
      const current = await request.get('/me', { headers: { Authorization: 'Bearer ' + currentToken } })
      expect(current.status()).toBe(200)
      expect(await current.json()).toMatchObject({ id: b.id, avatar_version: null })
      await page.screenshot({ path: testInfo.outputPath('A-browser-now-B-profile.png') })
      const history = await report()
      expect(history?.groupsSeen, 'the observer saw B’s profile avatar group').toBeGreaterThan(0)
      expect(history?.imagesSeen, 'no image appeared even transiently in B’s avatar group').toBe(0)
    } finally {
      await page.evaluate(() => {
        window.avatar212ProfileWatch?.stop()
        window.avatar212DeferredUpload?.restore()
      })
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
