import { expect, test } from 'claude-code/testing'

import { logPathFrom } from './register'

const PANE = {
  plugin: 'thinking-pane',
  component: 'Pane',
  requestId: 'thinking-pane',
  props: {
    title: 'Thinking',
    isFocused: false,
    bodyColumns: 60,
    placement: 'dock',
    scroll: { offset: 0, bodyRows: 20 },
    view: {},
  },
} as const

test('logPathFrom points two levels up at thinking.log', () => {
  expect(logPathFrom('C:/Users/me/.claude-p/mods/thinking-pane')).toBe(
    'C:/Users/me/.claude-p/thinking.log',
  )
  expect(logPathFrom('C:\\Users\\me\\.claude-p\\mods\\thinking-pane')).toBe(
    'C:\\Users\\me\\.claude-p/thinking.log',
  )
})

test('empty log shows the waiting placeholder, on every surface', async ($, on) => {
  on('command.register', () => ({ value: { command: 'thinkingwindow' } }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('fs.stat', () => ({ value: { size: 0, kind: 'file', mtimeMs: 0, isLink: false } }))
  // Answer the timer but never fire it, so the atom stays empty.
  on('clock.every', () => ({ value: undefined }))

  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })

  for (const surface of ['terminal', 'desktop', 'vscode', 'mobile'] as const) {
    const ui = await $.ui.mount({ ...PANE, surface })
    expect((await ui.find({ type: 'Text' }))?.text).toMatch(/Waiting/)
    await ui.unmount()
  }
})
