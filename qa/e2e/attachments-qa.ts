import { createHash } from 'node:crypto'
import { readFile, rm, writeFile } from 'node:fs/promises'
import { expect, test } from '@playwright/test'
import type { APIRequestContext, APIResponse, Browser, Page } from '@playwright/test'
import {
  login, messageRow, openPersonalChat, register, reloadAndReadHistory, sendMessage, thread,
} from './fixtures'
import type { Account, Message } from './fixtures'

const MiB = 1024 * 1024
const FILE_BYTES = 10 * MiB
const TOKEN_HEADER = (token: string) => ({ Authorization: `Bearer ${token}` })
const LARGE_FILENAMES = ['qa253-03.txt', 'qa253-01.txt', 'qa253-02.txt']
const TEXT_BEFORE = 'QA253: обычный текст до вложений'
const TEXT_AFTER = 'QA253: обычный текст после вложений'

interface Attachment {
  id: string
  file_name: string
  size_bytes: number
  media_type: string
}

type AttachmentMessage = Message & { attachments?: Attachment[] }

function checksum(input: Buffer | string) {
  return createHash('sha256').update(input).digest('hex')
}

async function readFrontend(request: APIRequestContext) {
  const cacheBypass = { maxRedirects: 0, headers: { 'cache-control': 'no-cache' } }
  const shell = await request.get('/app/', cacheBypass)
  expect(shell.status(), 'published application shell').toBe(200)
  const html = await shell.text()
  const src = html.match(/<script\b[^>]+\bsrc="(\/app\/assets\/index-[\w-]+\.js)"/)?.[1]
  if (!src) throw new Error('Could not identify the served application entry asset')
  const asset = await request.get(src, cacheBypass)
  expect(asset.status(), 'published application asset').toBe(200)
  const bytes = await asset.body()
  return { src, bytes, sha256: checksum(bytes) }
}

let initialFrontend: { src: string; sha256: string } | undefined

// Verify the actual served build before creating accounts, not just the presence of a repository commit.
test.beforeAll(async ({ request }) => {
  const { src, bytes, sha256 } = await readFrontend(request)
  console.log(`QA frontend: ${src}, sha256=${sha256}`)
  if (!bytes.includes('/attachments/limits') || !bytes.includes('Отправить вложения')) {
    throw new Error('Blocked: the served frontend does not contain message attachments. No accounts created.')
  }
  const expected = process.env.QA253_EXPECT_FRONTEND_SHA256
  if (expected && sha256 !== expected.toLowerCase()) {
    throw new Error('Blocked: frontend checksum does not match the requested release. No accounts created.')
  }
  initialFrontend = { src, sha256 }
})

test.afterAll(async ({ request }) => {
  if (!initialFrontend) return
  const { src, sha256 } = await readFrontend(request)
  expect({ src, sha256 }, 'frontend asset did not change during QA').toEqual(initialFrontend)
})

// Playwright request errors may include credentials from headers or bodies.
async function privateProbe(action: string, send: () => Promise<APIResponse>) {
  try {
    return await send()
  } catch (error) {
    const message = error instanceof Error ? error.message : ''
    const code = /\b(?:ECONNRESET|ETIMEDOUT|ECONNREFUSED|EPIPE|ENOTFOUND)\b/.exec(message)?.[0]
    throw new Error(`${action}: transport failed${code ? ` (${code})` : ''}`)
  }
}

async function loginThirdAccount(request: APIRequestContext, account: Account) {
  const response = await privateProbe('authenticate independent account', () => request.post('/auth/login', {
    data: { username: account.username, password: account.password },
    maxRedirects: 0,
  }))
  expect(response.status(), 'independent QA account authenticated').toBe(200)
  const { access_token: token } = await response.json()
  expect(typeof token === 'string' && token.length > 0, 'third QA account access token issued').toBe(true)
  return token as string
}

async function makePeer(browser: Browser, baseURL: string | undefined) {
  const context = await browser.newContext({ baseURL, serviceWorkers: 'block' })
  return { context, peer: await context.newPage() }
}

async function openFilePicker(page: Page, recipient: Account) {
  await thread(page, recipient).getByRole('button', { name: 'Прикрепить', exact: true }).click()
  await page.getByRole('button', { name: 'Файл', exact: true }).click()
  const dialog = page.getByRole('dialog', { name: 'Отправить файл', exact: true })
  await expect(dialog.getByRole('button', { name: 'Добавить файлы' })).toBeEnabled()
  return {
    dialog,
    input: dialog.getByTestId('attachment-input'),
    send: dialog.getByRole('button', { name: 'Отправить вложения', exact: true }),
  }
}

async function assertText(page: Page, otherPage: Page, own: Account, peer: Account, text: string) {
  await sendMessage(page, peer, text)
  const row = messageRow(otherPage, own, text)
  await expect(row).toHaveAttribute('data-seq', /^\d+$/)
  await expect(row).toHaveCount(1)
  return Number(await row.getAttribute('data-seq'))
}

test('published attachments: three exact-size files, validation, reload, downloads, and text', async ({
  page, browser, baseURL, request,
}, testInfo) => {
  console.log(`QA browser: ${browser.browserType().name()} ${browser.version()}`)
  const [a, b, c] = [
    await register(request, 'qa253_a_'),
    await register(request, 'qa253_b_'),
    await register(request, 'qa253_c_'),
  ]
  const { context, peer } = await makePeer(browser, baseURL)
  try {
    const senderToken = await login(page, a)
    await login(peer, b)
    const chatId = await openPersonalChat(page, a, b, 201)
    expect(await openPersonalChat(peer, b, a, 200)).toBe(chatId)
    const beforeSeq = await assertText(page, peer, a, b, TEXT_BEFORE)

    const limits = await privateProbe('read attachment limits', () => request.get('/attachments/limits', {
      headers: TOKEN_HEADER(senderToken), maxRedirects: 0, maxRetries: 2,
    }))
    expect(limits.status(), 'attachment limits are available on the target').toBe(200)
    expect(await limits.json()).toMatchObject({
      uploads_enabled: true,
      max_files_per_message: 3,
      max_file_bytes: FILE_BYTES,
      max_message_bytes: 3 * FILE_BYTES,
      allowed_media_types: expect.arrayContaining(['text/plain']),
    })

    const files = await Promise.all(LARGE_FILENAMES.map(async (name, index) => {
      const file = Buffer.alloc(FILE_BYTES, 0x41 + index)
      const path = testInfo.outputPath(name)
      await writeFile(path, file)
      return { name, path, sha256: checksum(file) }
    }))
    const oversize = testInfo.outputPath('qa253-over-limit.txt')
    const fourth = testInfo.outputPath('qa253-four.txt')
    await writeFile(oversize, Buffer.alloc(FILE_BYTES + 1, 0x58))
    await writeFile(fourth, '4')
    const uploadPath = `/chats/${chatId}/attachments`
    const statusCodes: number[] = []
    let posts = 0
    page.on('request', (req) => {
      if (req.method() === 'POST' && new URL(req.url()).pathname === uploadPath) posts++
    })
    page.on('response', (res) => {
      if (res.request().method() === 'POST' && new URL(res.url()).pathname === uploadPath) {
        statusCodes.push(res.status())
      }
    })

    await test.step('a file of 10 MiB + one byte is rejected by UI and History', async () => {
      const { dialog, input, send } = await openFilePicker(page, b)
      await input.setInputFiles(oversize)
      await expect(dialog.getByRole('alert')).toHaveText('Слишком большой файл.')
      await expect(send).toBeDisabled()
      expect(posts, 'invalid file produced no browser uploads').toBe(0)
      await dialog.getByRole('button', { name: 'Закрыть', exact: true }).click()
      const bytes = await readFile(oversize)
      const response = await privateProbe('check HTTP size limit', () => request.post(uploadPath, {
        headers: TOKEN_HEADER(senderToken), maxRedirects: 0,
        multipart: { file: {
          name: 'qa253-over-limit.txt',
          mimeType: 'text/plain',
          buffer: bytes,
        } },
      }))
      expect(response.status(), 'History rejected one file larger than 10 MiB').toBe(413)
      expect(response.headers()['content-type']).toContain('application/json')
      expect(await response.json()).toMatchObject({ code: 'attachment_too_large' })
    })

    await test.step('an over-limit addition keeps the existing selection, then three 10 MiB files send in order', async () => {
      const { dialog, input, send } = await openFilePicker(page, b)
      const [first, second, third] = files
      const selected = dialog.getByRole('list', { name: 'Выбранные вложения' })
      await input.setInputFiles([first.path, second.path])
      await expect(selected.getByRole('listitem')).toHaveCount(2)
      for (const { name } of [first, second]) {
        await expect(selected.getByText(name, { exact: true })).toBeVisible()
      }

      // One slot remains. Trying to add two files must not replace the two already selected.
      await input.setInputFiles([third.path, fourth])
      await expect(dialog.getByRole('alert')).toContainText('Лимит вложений: 3.')
      await expect(selected.getByRole('listitem')).toHaveCount(2)
      for (const { name } of [first, second]) {
        await expect(selected.getByText(name, { exact: true })).toBeVisible()
      }
      await expect(dialog.getByText(third.name, { exact: true })).toHaveCount(0)
      await expect(dialog.getByText('qa253-four.txt', { exact: true })).toHaveCount(0)
      expect(posts, 'selection validation did not perform uploads').toBe(0)

      await input.setInputFiles(third.path)
      await expect(dialog.getByRole('alert')).toHaveCount(0)
      await expect(selected.getByRole('listitem')).toHaveCount(3)
      for (const { name } of files) {
        await expect(selected.getByText(name, { exact: true })).toBeVisible()
      }
      await expect(dialog.getByRole('button', { name: 'Добавить файлы' })).toBeDisabled()

      await dialog.getByLabel('Добавить подпись').fill('QA253: три файла на границе лимита')
      await send.click()
      await expect(dialog).toHaveCount(0)
      const row = messageRow(peer, a, 'QA253: три файла на границе лимита')
      await expect(row.getByRole('button', { name: /^Скачать:/ })).toHaveCount(3)
      expect(posts).toBe(3)
      expect(statusCodes).toEqual([201, 201, 201])

      const stored = await reloadAndReadHistory(peer, chatId) as AttachmentMessage[]
      const matching = stored.filter((entry) => entry.body === 'QA253: три файла на границе лимита')
      expect(matching).toHaveLength(1)
      const attachments = matching[0].attachments ?? []
      expect(attachments).toEqual(files.map(({ name }) => ({
        id: expect.any(String), file_name: name, size_bytes: FILE_BYTES, media_type: 'text/plain',
      })))
      expect(new Set(attachments.map(({ id }) => id)).size).toBe(3)
      await expect(row.getByRole('button', { name: /^Скачать:/ })).toHaveCount(3)
      expect(await row.getByRole('button', { name: /^Скачать:/ }).evaluateAll((buttons) =>
        buttons.map((button) => button.getAttribute('aria-label')),
      )).toEqual(files.map(({ name }) => `Скачать: ${name}`))

      for (const [index, file] of files.entries()) {
        const [download, response] = await Promise.all([
          peer.waitForEvent('download'),
          peer.waitForResponse((response) =>
            response.request().method() === 'GET' &&
            new URL(response.url()).pathname === `${uploadPath}/${attachments[index].id}`,
          ),
          row.getByRole('button', { name: `Скачать: ${file.name}`, exact: true }).click(),
        ])
        expect(response.status()).toBe(200)
        expect(response.headers()['cache-control']).toContain('no-store')
        expect(download.suggestedFilename()).toBe(file.name)
        const data = await readFile(await download.path())
        expect(data.length).toBe(FILE_BYTES)
        expect(checksum(data)).toBe(file.sha256)
      }

      // Ordinary access regression: test-account C requests only an attachment generated by this run.
      const thirdToken = await loginThirdAccount(request, c)
      const denied = await privateProbe('check independent-account download denial', () => request.get(`${uploadPath}/${attachments[0].id}`, {
        headers: TOKEN_HEADER(thirdToken), maxRedirects: 0, maxRetries: 2,
      }))
      expect(denied.status(), 'independent account outside this QA chat cannot download').toBe(404)
      expect(await denied.json()).toMatchObject({ code: 'attachment_not_found' })
    })

    const afterSeq = await assertText(peer, page, b, a, TEXT_AFTER)
    await test.step('ordinary text from both sides survives a real history reload', async () => {
      const stored = await reloadAndReadHistory(page, chatId) as AttachmentMessage[]
      for (const [author, body, seq] of [[a, TEXT_BEFORE, beforeSeq], [b, TEXT_AFTER, afterSeq]] as const) {
        const matches = stored.filter((entry) => entry.body === body)
        expect(matches).toEqual([expect.objectContaining({ sender_id: author.id, body, seq })])
        expect(matches[0].attachments ?? []).toEqual([])
      }
      await expect(messageRow(page, b, TEXT_AFTER)).toHaveAttribute('data-seq', String(afterSeq))
    })
  } finally {
    await context.close()
    // Keep only test results, not bulk generated data.
    await Promise.all([...LARGE_FILENAMES, 'qa253-over-limit.txt', 'qa253-four.txt'].map((name) =>
      rm(testInfo.outputPath(name), { force: true }),
    ))
  }
})

test('one broken upload retries without duplicate upload or message', async ({
  page, browser, baseURL, request,
}) => {
  console.log(`QA browser: ${browser.browserType().name()} ${browser.version()}`)
  const [a, b] = [await register(request, 'qa253_a_'), await register(request, 'qa253_b_')]
  const { context, peer } = await makePeer(browser, baseURL)
  try {
    await login(page, a)
    await login(peer, b)
    const chatId = await openPersonalChat(page, a, b, 201)
    expect(await openPersonalChat(peer, b, a, 200)).toBe(chatId)
    const files = ['qa253-ready.txt', 'qa253-retry.txt', 'qa253-peer.txt'].map((name) => ({
      name, mimeType: 'text/plain', buffer: Buffer.from(name),
    }))
    const aborted = files[1].name
    const attempts = new Map<string, number>()
    const uploadPath = `/chats/${chatId}/attachments`
    // Fail only the intended browser request before it reaches the server. Other requests use the real QA backend.
    await page.route((url) => url.origin === baseURL && url.pathname === uploadPath, async (route) => {
      const req = route.request()
      if (req.method() !== 'POST') return route.continue()
      const post = req.postDataBuffer()
      const name = files.find((file) => post?.includes(Buffer.from(`filename="${file.name}"`)))?.name
      if (name) attempts.set(name, (attempts.get(name) ?? 0) + 1)
      if (name === aborted && attempts.get(name) === 1) return route.abort('connectionreset')
      return route.continue()
    })

    const { dialog, input, send } = await openFilePicker(page, b)
    await input.setInputFiles(files)
    await dialog.getByLabel('Добавить подпись').fill('QA253: подпись после повтора')
    await send.click()
    const retry = dialog.getByRole('button', { name: `Повторить загрузку: ${aborted}`, exact: true })
    await expect(retry).toBeEnabled()
    // Verify through the recipient's browser and its authenticated History request.
    expect(await reloadAndReadHistory(peer, chatId), 'no partial message reached the recipient').toEqual([])
    await expect(dialog.getByLabel('Добавить подпись')).toHaveValue('QA253: подпись после повтора')
    await retry.click()
    await expect(retry).toHaveCount(0)
    await expect(send).toBeEnabled()
    await send.click()
    await expect(dialog).toHaveCount(0)
    const row = messageRow(peer, a, 'QA253: подпись после повтора')
    await expect(row.getByRole('button', { name: /^Скачать:/ })).toHaveCount(3)
    expect([...attempts.entries()].sort()).toEqual(files.map(({ name }) => [
      name, name === aborted ? 2 : 1,
    ]).sort())
    const stored = await reloadAndReadHistory(peer, chatId) as AttachmentMessage[]
    expect(stored).toHaveLength(1)
    expect(stored[0].body).toBe('QA253: подпись после повтора')
    expect(stored[0].attachments?.map((file) => file.file_name)).toEqual(files.map((file) => file.name))
    await expect(row).toHaveCount(1)
    await assertText(peer, page, b, a, 'QA253: текст после восстановления')
  } finally {
    await context.close()
  }
})
