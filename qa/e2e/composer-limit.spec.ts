import path from 'node:path'
import { expect, type Locator } from '@playwright/test'
import { history, login, openPersonalChat, register, test, thread } from './fixtures'

// 4096 code points. The emoji makes DOM selection offsets one UTF-16 unit longer.
const prefix = '🙂' + 'Ж'.repeat(2046)
const suffix = 'я'.repeat(2046) + 'Ω'
const full = prefix + 'AB' + suffix
const almostFull = prefix + 'A' + suffix
const caret = prefix.length + 1

async function placeCaret(field: Locator, text = full) {
  await field.fill(text)
  await field.evaluate((input: HTMLInputElement, offset) => {
    input.setSelectionRange(offset, offset)
  }, caret)
}

async function selection(field: Locator) {
  return field.evaluate((input: HTMLInputElement) => [input.selectionStart, input.selectionEnd])
}

async function paste(field: Locator, text: string) {
  await field.page().evaluate((value) => navigator.clipboard.writeText(value), text)
  await field.press('ControlOrMeta+v')
}

for (const target of ['message', 'photo caption']) {
  test(`code point limit preserves text and selection in the ${target}`, async ({
    page, request,
  }) => {
    const a = await register(request)
    const b = await register(request)
    const token = await login(page, a)
    const chatId = await openPersonalChat(page, a, b, 201)
    const chat = thread(page, b)
    let send = chat.getByRole('button', { name: 'Отправить', exact: true })
    let field = chat.getByRole('textbox', { name: 'Сообщение', exact: true })
    if (target === 'photo caption') {
      await chat.getByRole('button', { name: 'Прикрепить', exact: true }).click()
      await page.getByRole('button', { name: 'Фото', exact: true }).click()
      const dialog = page.getByRole('dialog', { name: 'Отправить медиа' })
      await expect(dialog.getByRole('button', { name: 'Добавить фото' })).toBeEnabled()
      await dialog.getByTestId('attachment-input').setInputFiles(
        path.resolve(__dirname, '../../web/public/icons/icon-192.png'),
      )
      field = dialog.getByLabel('Добавить подпись')
      send = dialog.getByRole('button', { name: 'Отправить вложения', exact: true })
    }

    await placeCaret(field)
    await field.press('X')
    await expect(field).toHaveValue(full)
    expect(await selection(field)).toEqual([caret, caret])
    await field.press('Backspace')
    await expect(field).toHaveValue(prefix + 'B' + suffix)

    await page.context().grantPermissions(['clipboard-read', 'clipboard-write'])
    await placeCaret(field)
    await field.press('Shift+ArrowRight')
    await paste(field, 'XY')
    await expect(field).toHaveValue(full)
    expect(await selection(field)).toEqual([caret, caret + 1])
    await field.press('Backspace')
    await expect(field).toHaveValue(prefix + 'A' + suffix)

    // One astral character fits the remaining slot and proves paste is active.
    await paste(field, '🚀')
    await expect(field).toHaveValue(prefix + 'A🚀' + suffix)

    await test.step('limit the single-line result of a paste', async () => {
      for (const text of ['X\n', 'X\r\n']) {
        await placeCaret(field, almostFull)
        await paste(field, text)
        await expect(field).toHaveValue(prefix + 'AX' + suffix)
        expect(await selection(field)).toEqual([caret + 1, caret + 1])
      }

      await placeCaret(field, almostFull)
      await paste(field, 'XY\n')
      await expect(field).toHaveValue(almostFull)
      expect(await selection(field)).toEqual([caret, caret])

      // Chromium turns an internal line break into a space, consuming one more slot.
      await placeCaret(field, prefix + suffix)
      await field.press('ArrowLeft')
      await paste(field, 'X\nY')
      await expect(field).toHaveValue(prefix + suffix)
      expect(await selection(field)).toEqual([caret - 1, caret - 1])
    })

    await test.step('a rejected keystroke leaves the last accepted edit undoable', async () => {
      await placeCaret(field, almostFull)
      await field.press('x')
      await field.press('y')
      await expect(field).toHaveValue(prefix + 'Ax' + suffix)
      await field.press('ControlOrMeta+z')
      await expect(field).toHaveValue(almostFull)
    })

    // Drive Chromium's IME so that the browser performs real, non-cancelable edits.
    const cdp = await page.context().newCDPSession(page)
    const compose = (text: string) => cdp.send('Input.imeSetComposition', {
      text, selectionStart: text.length, selectionEnd: text.length,
    })

    await test.step('cancel IME input at the limit and press Backspace', async () => {
      await placeCaret(field)
      await compose('あ')
      await compose('')
      await expect(field).toHaveValue(full)
      expect(await selection(field)).toEqual([caret, caret])
      await field.press('Backspace')
      await expect(field).toHaveValue(prefix + 'B' + suffix)
    })

    const committed = prefix + 'A漢' + suffix
    await test.step('restore cancelled and oversized replacements, then commit a fitting one', async () => {
      await placeCaret(field)
      await field.press('Shift+ArrowRight')
      await compose('か')
      await compose('')
      await expect(field).toHaveValue(full)
      expect(await selection(field)).toEqual([caret, caret + 1])

      await compose('かんじ')
      await page.keyboard.insertText('漢字')
      await expect(field).toHaveValue(full)
      expect(await selection(field)).toEqual([caret, caret + 1])

      await compose('かん')
      await page.keyboard.insertText('漢')
      await expect(field).toHaveValue(committed)
      expect(await selection(field)).toEqual([caret + 1, caret + 1])
    })
    await cdp.detach()

    await test.step('save the committed 4096 code points in History', async () => {
      await send.click()
      await expect.poll(async () => (await history(request, chatId, token))[0]?.body).toBe(committed)
    })
  })
}
