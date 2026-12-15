import { act, render } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { useTwaBack } from './useTwaBack'

const watchers: TestWatcher[] = []
class TestWatcher extends EventTarget {
  destroy = vi.fn()
  constructor() {
    super()
    watchers.push(this)
  }
}
function Overlay({
  level,
  active = true,
  close,
}: {
  level: number
  active?: boolean
  close: () => void
}) {
  useTwaBack(active, level, close)
  return null
}

afterEach(() => {
  watchers.length = 0
  document.documentElement.removeAttribute('data-android-pilot')
  vi.unstubAllGlobals()
})

it('only installs a close watcher for an open TWA overlay, not regular browser history', () => {
  vi.stubGlobal('CloseWatcher', TestWatcher)
  const close = vi.fn()
  const startingLength = history.length
  const view = render(<Overlay level={1} close={close} />)
  expect(watchers).toHaveLength(0)
  document.documentElement.setAttribute('data-android-pilot', '')
  view.rerender(<Overlay level={1} active={false} close={close} />)
  expect(watchers).toHaveLength(0)
  view.rerender(<Overlay level={1} close={close} />)
  expect(watchers).toHaveLength(1)
  view.unmount()
  expect(watchers[0].destroy).toHaveBeenCalledOnce()
  expect(history.length).toBe(startingLength)
  expect(close).not.toHaveBeenCalled()
})

it('dispatches browser Back to one top overlay at a time', async () => {
  vi.stubGlobal('CloseWatcher', TestWatcher)
  document.documentElement.setAttribute('data-android-pilot', '')
  const lower = vi.fn()
  const top = vi.fn()
  const ui = (showTop: boolean) => (
    <>
      <Overlay level={60} close={lower} />
      {showTop && <Overlay level={80} close={top} />}
    </>
  )
  const view = render(ui(true))
  expect(watchers).toHaveLength(1)
  await act(async () => {
    watchers[0].dispatchEvent(new Event('close'))
  })
  expect(top).toHaveBeenCalledOnce()
  expect(lower).not.toHaveBeenCalled()
  view.rerender(ui(false))
  await act(async () => {
    watchers.at(-1)?.dispatchEvent(new Event('close'))
  })
  expect(lower).toHaveBeenCalledOnce()
  expect(top).toHaveBeenCalledOnce()
  view.unmount()
})
