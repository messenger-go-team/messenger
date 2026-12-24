import { describe, expect, it } from 'vitest'
import {
  clipToCodePoints,
  codePointLength,
  limitTextEdit,
  singleLineInsertion,
} from '@/lib/codePoints'

const qa4096 = `🙂${'Ж'.repeat(4094)}Ω`

describe('codePoints', () => {
  it('counts an astral emoji as one code point', () => {
    expect(codePointLength('🙂')).toBe(1)
    expect('🙂'.length).toBe(2)
  })

  it('keeps a 4096 code-point string that ends with Ω', () => {
    expect(codePointLength(qa4096)).toBe(4096)
    expect(clipToCodePoints(qa4096, 4096)).toBe(qa4096)
    expect(clipToCodePoints(qa4096, 4096).endsWith('Ω')).toBe(true)
  })

  it('distinguishes rejection from clearing a draft or clipping an initial paste', () => {
    expect(limitTextEdit(qa4096, 'X' + qa4096, 4096)).toBeNull()
    expect(limitTextEdit(qa4096, '', 4096)).toBe('')
    expect(limitTextEdit('', qa4096 + 'X', 4096)).toBe(qa4096)
  })

  it('counts emoji at the clipping boundary without leaving half a surrogate pair', () => {
    expect(clipToCodePoints('🙂🚀Ω', 2)).toBe('🙂🚀')
    expect(clipToCodePoints('🙂🚀', 2)).toBe('🙂🚀')
  })

  it('counts internal line breaks as spaces and drops only trailing line breaks', () => {
    expect(singleLineInsertion('X\nY')).toBe('X Y')
    expect(singleLineInsertion('X\r\nY\rZ\n\n')).toBe('X Y Z')
    expect(singleLineInsertion('\nX\n\nY \r\n')).toBe(' X  Y ')
    expect(singleLineInsertion('\r\n')).toBe('')
  })

  it('clips 4097 code points to 4096 without splitting the emoji', () => {
    const over = `🙂${'Ж'.repeat(4095)}Ω`
    const clipped = clipToCodePoints(over, 4096)
    expect(codePointLength(over)).toBe(4097)
    expect(codePointLength(clipped)).toBe(4096)
    expect(clipped.startsWith('🙂')).toBe(true)
    expect(clipped.endsWith('Ω')).toBe(false)
    expect(clipped.endsWith('Ж')).toBe(true)
  })
})
