import path from 'node:path'
import { expect, type Locator } from '@playwright/test'
import { history, login, openPersonalChat, register, test, thread } from './fixtures'

// 4096 code points. The emoji makes DOM selection offsets one UTF-16 unit longer.
const prefix = '🙂' + 'Ж'.repeat(2046)
const suffix = 'я'.repeat(2046) + 'Ω'
const full = prefix + 'AB' + suffix
const almostFull = prefix + 'A' + suffix
const caret = prefix.length + 1

async function placeCaret(field: Locator, text = full, position = caret) {
  await field.fill(text)
  await field.evaluate((input: HTMLInputElement, offset) => {
    input.setSelectionRange(offset, offset)
  }, position)
}

async function selection(field: Locator) {
  return field.evaluate((input: HTMLInputElement) => [input.selectionStart, input.selectionEnd])
}

async function paste(field: Locator, text: string) {
  await field.page().evaluate((value) => navigator.clipboard.writeText(value), text)
  await field.press('ControlOrMeta+v')
}

async function drop(field: Locator, text: string) {
  const page = field.page()
  await page.evaluate((dropped) => {
    document.getElementById('qa-drop-src')?.remove()
    const source = document.createElement('div')
    source.id = 'qa-drop-src'
    source.draggable = true
    source.textContent = dropped
    source.style.cssText = 'position:fixed;top:8px;right:8px;z-index:9999;background:#fff;padding:8px'
    source.addEventListener('dragstart', (event) => {
      event.dataTransfer?.setData('text/plain', dropped)
    })
    document.body.appendChild(source)
  }, text)
  await page.locator('#qa-drop-src').dragTo(field)
  await page.evaluate(() => document.getElementById('qa-drop-src')?.remove())
}

async function dragSelectedText(source: Locator, target: Locator, targetX = 40) {
  const page = source.page()
  const from = await source.boundingBox()
  const to = await target.boundingBox()
  if (!from || !to) throw new Error('missing drag box')
  await page.mouse.move(from.x + 16, from.y + from.height / 2)
  await page.mouse.down()
  await page.waitForTimeout(300)
  await page.mouse.move(to.x + targetX, to.y + to.height / 2, { steps: 15 })
  await page.mouse.up()
}

async function watchDrop(field: Locator) {
  await field.evaluate((input: HTMLInputElement) => {
    input.dataset.qaDrop = '0'
    input.addEventListener(
      'drop',
      () => {
        input.dataset.qaDrop = '1'
      },
      { once: true },
    )
  })
}

async function expectNativeDrop(field: Locator) {
  await expect(field).toHaveAttribute('data-qa-drop', '1')
}

async function cancelDragOver(field: Locator) {
  const page = field.page()
  await page.evaluate(() => {
    document.getElementById('qa-drop-src')?.remove()
    const source = document.createElement('div')
    source.id = 'qa-drop-src'
    source.draggable = true
    source.textContent = 'YZ'
    source.style.cssText = 'position:fixed;top:8px;right:8px;z-index:9999;background:#fff;padding:8px'
    source.addEventListener('dragstart', (event) => {
      event.dataTransfer?.setData('text/plain', 'YZ')
    })
    document.body.appendChild(source)
  })
  const box = await field.boundingBox()
  if (!box) throw new Error('missing field box')
  await page.locator('#qa-drop-src').hover()
  await page.mouse.down()
  await page.mouse.move(box.x + 20, box.y + box.height / 2, { steps: 8 })
  await page.mouse.move(8, 8, { steps: 8 })
  await page.mouse.up()
  await page.evaluate(() => document.getElementById('qa-drop-src')?.remove())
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

    // Drive Chromium's IME so that the browser performs real, non-cancelable edits.
    const cdp = await page.context().newCDPSession(page)
    const compose = (text: string) => cdp.send('Input.imeSetComposition', {
      text, selectionStart: text.length, selectionEnd: text.length,
    })

    await test.step('undo and redo a clipped initial IME commit as one native edit', async () => {
      for (const text of ['x'.repeat(4096), full, almostFull + '🚀']) {
        await expect(field).toHaveValue('')
        await field.click()
        await compose(text + '!')
        await page.keyboard.insertText(text + '!')
        await expect(field).toHaveValue(text)
        await expect(field).toHaveJSProperty('maxLength', -1)
        await field.press('ControlOrMeta+z')
        await expect(field).toHaveValue('')
        await field.press('ControlOrMeta+Shift+z')
        await expect(field).toHaveValue(text)
        // Leave the field empty through Undo so the next IME starts cleanly.
        await field.press('ControlOrMeta+z')
        await expect(field).toHaveValue('')
      }
    })

    await test.step('keep a fitting IME commit when the candidate changes after overflow', async () => {
      const emoji = '🙂'.repeat(4096)
      await expect(field).toHaveValue('')
      await field.click()
      await compose('x'.repeat(4097))
      await page.keyboard.insertText(emoji)
      await expect(field).toHaveValue(emoji)
      await field.press('ControlOrMeta+z')
      await expect(field).toHaveValue('')
    })

    await test.step('undo a clipped IME commit that started from a short preedit', async () => {
      await expect(field).toHaveValue('')
      await field.click()
      await compose('a')
      await page.keyboard.insertText('x'.repeat(4097))
      await expect(field).toHaveValue('x'.repeat(4096))
      await field.press('ControlOrMeta+z')
      await expect(field).toHaveValue('')
    })

    await test.step('keep a fitting IME commit after Chromium folds CRLF into one space', async () => {
      const committed = 'x'.repeat(4094) + ' 🚀'
      for (const candidate of ['x'.repeat(4094) + '\r\n🚀', 'x'.repeat(4094) + '\n🚀']) {
        await expect(field).toHaveValue('')
        await field.click()
        await compose('a')
        await page.keyboard.insertText(candidate)
        await expect(field).toHaveValue(committed)
        await field.press('ControlOrMeta+z')
        await expect(field).toHaveValue('')
        await field.press('ControlOrMeta+Shift+z')
        await expect(field).toHaveValue(committed)
        await field.press('ControlOrMeta+z')
        await expect(field).toHaveValue('')
      }
    })

    await placeCaret(field)
    await field.press('X')
    await expect(field).toHaveValue(full)
    expect(await selection(field)).toEqual([caret, caret])
    await field.press('Backspace')
    await expect(field).toHaveValue(prefix + 'B' + suffix)

    await page.context().grantPermissions(['clipboard-read', 'clipboard-write'])
    await test.step('undo and redo a clipped initial paste as one native edit', async () => {
      for (const text of ['x'.repeat(4096), full, almostFull + '🚀']) {
        await field.fill('')
        await paste(field, text + '!')
        await expect(field).toHaveValue(text)
        await expect(field).toHaveJSProperty('maxLength', -1)
        await field.press('ControlOrMeta+z')
        await expect(field).toHaveValue('')
        await field.press('ControlOrMeta+Shift+z')
        await expect(field).toHaveValue(text)
      }
    })

    await test.step('undo and redo a clipped initial drop as one native edit', async () => {
      for (const text of ['x'.repeat(4096), full, almostFull + '🚀']) {
        await field.fill('')
        await drop(field, text + '!')
        await expect(field).toHaveValue(text)
        await expect(field).toHaveJSProperty('maxLength', -1)
        await field.press('ControlOrMeta+z')
        await expect(field).toHaveValue('')
        await field.press('ControlOrMeta+Shift+z')
        await expect(field).toHaveValue(text)
      }
    })

    await test.step('a rejected drop keeps the source field text', async () => {
      const sourceText = 'hello world'
      let source = page.getByRole('textbox', { name: 'Поиск по сообщениям', exact: true })
      if (target === 'message') {
        await chat.getByRole('button', { name: 'Поиск по сообщениям', exact: true }).click()
      } else {
        await page.evaluate((value) => {
          document.getElementById('qa-drag-source')?.remove()
          const input = document.createElement('input')
          input.id = 'qa-drag-source'
          input.value = value
          input.style.cssText = 'position:fixed;top:8px;left:8px;z-index:9999;width:160px'
          document.body.appendChild(input)
        }, sourceText)
        source = page.locator('#qa-drag-source')
      }

      // Prepare the target before selecting the source. Focusing the target later
      // can cancel the native drag, and the checks then pass even without a drop.
      for (const targetSelection of [null, [10, 15]] as const) {
        await placeCaret(field)
        if (targetSelection) {
          await field.evaluate((input: HTMLInputElement, range) => {
            input.setSelectionRange(range[0], range[1])
          }, targetSelection)
        }
        await source.fill(sourceText)
        await source.click()
        await source.evaluate((input: HTMLInputElement) => input.setSelectionRange(0, 5))
        await watchDrop(field)
        await dragSelectedText(source, field)
        await expectNativeDrop(field)
        await expect(field).toHaveValue(full)
        await expect(source).toHaveValue(sourceText)
      }

      if (target === 'message') {
        await page.getByTestId('chat-search-panel').getByRole('button', { name: 'Закрыть поиск' }).click()
      } else {
        await page.evaluate(() => document.getElementById('qa-drag-source')?.remove())
      }
    })

    await test.step('a fitting drop moves text from the source field', async () => {
      const sourceText = 'hello world'
      const roomy = 'x'.repeat(4090)
      let source = page.getByRole('textbox', { name: 'Поиск по сообщениям', exact: true })
      if (target === 'message') {
        await chat.getByRole('button', { name: 'Поиск по сообщениям', exact: true }).click()
      } else {
        await page.evaluate((value) => {
          document.getElementById('qa-drag-source')?.remove()
          const input = document.createElement('input')
          input.id = 'qa-drag-source'
          input.value = value
          input.style.cssText = 'position:fixed;top:8px;left:8px;z-index:9999;width:160px'
          document.body.appendChild(input)
        }, sourceText)
        source = page.locator('#qa-drag-source')
      }
      await placeCaret(field, roomy, 0)
      await source.fill(sourceText)
      await source.click()
      await source.evaluate((input: HTMLInputElement) => input.setSelectionRange(0, 5))
      await watchDrop(field)
      await dragSelectedText(source, field)
      await expectNativeDrop(field)
      // macOS Chromium also removes the following space; Linux keeps it.
      await expect(source).toHaveValue(/^ ?world$/)
      await expect(field).toHaveValue(/hello/)
      expect([...(await field.inputValue())]).toHaveLength(4095)
      if (target === 'message') {
        await page.getByTestId('chat-search-panel').getByRole('button', { name: 'Закрыть поиск' }).click()
      } else {
        await page.evaluate(() => document.getElementById('qa-drag-source')?.remove())
      }
    })

    await test.step('a same-field text move still lands when the field has room', async () => {
      await field.fill('abcdefghij')
      await field.evaluate((input: HTMLInputElement) => input.setSelectionRange(0, 3))
      const box = await field.boundingBox()
      if (!box) throw new Error('missing field box')
      await watchDrop(field)
      await page.mouse.move(box.x + 18, box.y + box.height / 2)
      await page.mouse.down()
      await page.waitForTimeout(300)
      await page.mouse.move(box.x + box.width - 16, box.y + box.height / 2, { steps: 15 })
      await page.mouse.up()
      await expectNativeDrop(field)
      await expect(field).toHaveValue('defghijabc')
    })

    await test.step('a rejected drop keeps the preceding edit undoable', async () => {
      await placeCaret(field, almostFull)
      await field.press('x')
      await expect(field).toHaveValue(prefix + 'Ax' + suffix)
      const caretAfterType = await selection(field)
      await drop(field, 'YZ')
      await expect(field).toHaveValue(prefix + 'Ax' + suffix)
      expect(await selection(field)).toEqual(caretAfterType)
      await field.press('ControlOrMeta+z')
      await expect(field).toHaveValue(almostFull)
      await field.press('ControlOrMeta+Shift+z')
      await expect(field).toHaveValue(prefix + 'Ax' + suffix)
    })

    await test.step('a cancelled drag does not restore a stale selection', async () => {
      await placeCaret(field)
      await field.evaluate((input: HTMLInputElement) => input.setSelectionRange(10, 15))
      await cancelDragOver(field)
      await field.evaluate((input: HTMLInputElement) => {
        input.focus()
        input.setSelectionRange(30, 30)
      })
      await field.press('X')
      await expect(field).toHaveValue(full)
      expect(await selection(field)).toEqual([30, 30])
      await field.press('Backspace')
      await expect(field).toHaveValue(full.slice(0, 30) + full.slice(31))
    })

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
    })

    await test.step('a rejected multiline paste keeps the preceding edit undoable', async () => {
      // 4093 code points before typing. In a single-line input the internal break
      // becomes a space, so X Y needs three slots while only two remain.
      const original = prefix + 'A' + suffix.slice(2)
      const typed = prefix + 'Aa' + suffix.slice(2)
      await placeCaret(field, original)
      await field.press('a')
      await expect(field).toHaveValue(typed)
      await paste(field, 'X\nY')
      await expect(field).toHaveValue(typed)
      expect(await selection(field)).toEqual([caret + 1, caret + 1])
      await field.press('ControlOrMeta+z')
      await expect(field).toHaveValue(original)
      await field.press('ControlOrMeta+Shift+z')
      await expect(field).toHaveValue(typed)

      // After undo there are three slots again. CRLF consumes one of them.
      await field.press('ControlOrMeta+z')
      await paste(field, 'X\r\nY')
      await expect(field).toHaveValue(prefix + 'AX Y' + suffix.slice(2))
    })

    await test.step('a rejected keystroke leaves the last accepted edit undoable', async () => {
      await placeCaret(field, almostFull)
      await field.press('x')
      await field.press('y')
      await expect(field).toHaveValue(prefix + 'Ax' + suffix)
      await field.press('ControlOrMeta+z')
      await expect(field).toHaveValue(almostFull)
    })

    for (const { original, offset, replace, cancel } of [
      { original: almostFull, offset: caret, replace: false, cancel: false },
      { original: almostFull, offset: caret, replace: true, cancel: false },
      { original: almostFull, offset: caret, replace: false, cancel: true },
      { original: almostFull, offset: caret, replace: true, cancel: true },
      { original: '01234567890123456789', offset: 10, replace: true, cancel: true },
    ]) {
      const action = cancel ? 'cancelled' : 'oversized'
      const edit = replace ? 'replacement' : 'insertion'
      await test.step(`Undo/Redo after ${action} IME ${edit} at offset ${offset}`, async () => {
        const typed = original.slice(0, offset) + 'b' + original.slice(offset)
        await placeCaret(field, original, offset)
        await field.press('b')
        await expect(field).toHaveValue(typed)
        if (replace) await field.press('Shift+ArrowRight')
        await compose('かな')
        if (cancel) await compose('')
        else await page.keyboard.insertText('漢字')

        await expect(field).toHaveValue(typed)
        expect(await selection(field)).toEqual([offset + 1, offset + (replace ? 2 : 1)])
        // Chromium records the composition separately from the preceding keystroke.
        await field.press('ControlOrMeta+z')
        await expect(field).toHaveValue(typed)
        await field.press('ControlOrMeta+z')
        await expect(field).toHaveValue(original)
        await field.press('ControlOrMeta+Shift+z')
        await expect(field).toHaveValue(typed)
        await field.press('ControlOrMeta+Shift+z')
        await expect(field).toHaveValue(typed)
      })
    }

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
      await field.press('ControlOrMeta+z')
      await expect(field).toHaveValue(full)
      await field.press('ControlOrMeta+Shift+z')
      await expect(field).toHaveValue(committed)
    })
    await cdp.detach()

    await test.step('save the committed 4096 code points in History', async () => {
      await send.click()
      await expect.poll(async () => (await history(request, chatId, token))[0]?.body).toBe(committed)
    })
  })
}
