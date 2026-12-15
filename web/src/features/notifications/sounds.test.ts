import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest'
import { createForegroundSounds, setSoundEnabled, soundEnabled } from './sounds'

describe('foreground sounds', () => {
  const started = vi.fn()
  const close = vi.fn().mockResolvedValue(undefined)
  const fetchSample = vi.fn(async (url: string) => ({ ok: true, arrayBuffer: async () => url }))
  const sounds = createForegroundSounds('alice')
  let stop: () => void

  beforeEach(() => {
    vi.clearAllMocks()
    localStorage.clear()
    vi.spyOn(document, 'hasFocus').mockReturnValue(true)
    vi.spyOn(document, 'hidden', 'get').mockReturnValue(false)
    vi.stubGlobal(
      'AudioContext',
      class {
        state = 'running'
        close = close
        createBufferSource() {
          return {
            buffer: '',
            connect: vi.fn(),
            start() {
              started(this.buffer)
            },
          }
        }
        async decodeAudioData(data: string) {
          return data
        }
      },
    )
    vi.stubGlobal('fetch', fetchSample)
    stop = sounds.listen()
  })
  afterEach(() => {
    stop()
    localStorage.clear()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })
  const activate = () => window.dispatchEvent(new Event('click'))
  it('waits for interaction, then plays the two actual bundled tracks', async () => {
    sounds.incoming('chat')
    expect(fetchSample).not.toHaveBeenCalled()
    activate()
    sounds.incoming('chat')
    sounds.due()
    await vi.waitFor(() => expect(started).toHaveBeenCalledTimes(2))
    expect(started).toHaveBeenCalledWith(expect.stringContaining('sms.mp3'))
    expect(started).toHaveBeenCalledWith(expect.stringContaining('napominanie.mp3'))
  })
  it('keeps preferences independent and ignores open chats and background tabs', async () => {
    activate()
    const leave = sounds.openChat('CHAT')
    sounds.incoming('chat')
    leave()
    setSoundEnabled('alice', 'message', false)
    expect(soundEnabled('alice', 'later')).toBe(true)
    expect(soundEnabled('bob', 'message')).toBe(true)
    sounds.incoming('another')
    vi.mocked(document.hasFocus).mockReturnValue(false)
    sounds.due()
    vi.mocked(document.hasFocus).mockReturnValue(true)
    sounds.due()
    await vi.waitFor(() => expect(started).toHaveBeenCalledTimes(1))
    expect(started).toHaveBeenCalledWith(expect.stringContaining('napominanie.mp3'))
  })
  it('drops asynchronous playback on logout and tolerates a rejected sample', async () => {
    fetchSample.mockRejectedValueOnce(new Error('offline'))
    activate()
    sounds.incoming('chat')
    sounds.due()
    stop()
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(started).not.toHaveBeenCalled()
    expect(close).toHaveBeenCalledOnce()
  })
})
