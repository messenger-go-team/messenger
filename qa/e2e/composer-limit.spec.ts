import path from 'node:path'
import { expect, type Locator } from '@playwright/test'
import { login, openPersonalChat, register, test, thread } from './fixtures'

// 4096 code points. The emoji makes DOM selection offsets one UTF-16 unit longer.
const prefix = '🙂' + 'Ж'.repeat(2046)
const suffix = 'я'.repeat(2046) + 'Ω'
const full = prefix + 'AB' + suffix
const caret = prefix.length + 1

async function placeCaret(field: Locator) {
  await field.fill(full)
  await field.evaluate((input: HTMLInputElement, offset) => {
    input.setSelectionRange(offset, offset)
  }, caret)
}

async function selection(field: Locator) {
  return field.evaluate((input: HTMLInputElement) => [input.selectionStart, input.selectionEnd])
}

for (const target of ['message', 'photo caption']) {
  test(`rejected edits preserve the caret, selection and Backspace target in the ${target}`, async ({
    page, request,
  }) => {
    const a = await register(request)
    const b = await register(request)
    await login(page, a)
    await openPersonalChat(page, a, b, 201)
    const chat = thread(page, b)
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
    await page.evaluate(() => navigator.clipboard.writeText('XY'))
    await field.press('ControlOrMeta+v')
    await expect(field).toHaveValue(full)
    expect(await selection(field)).toEqual([caret, caret + 1])
    await field.press('Backspace')
    await expect(field).toHaveValue(prefix + 'A' + suffix)

    // One astral character fits the remaining slot and proves paste is active.
    await page.evaluate(() => navigator.clipboard.writeText('🚀'))
    await field.press('ControlOrMeta+v')
    await expect(field).toHaveValue(prefix + 'A🚀' + suffix)
  })
}
