import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'

// claude-p's router tees a self-hosted model's live thinking to thinking.log
// (Claude Code's TUI can't render self-hosted thinking inline; see the repo's
// CLAUDE.md). This mod tails that file into a pane beside the chat, so there is
// no separate console window to lose.

const PANE = 'thinking-pane'
const POLL_MS = 500
const KEEP_CHARS = 16000 // cap what we hold/redraw

// The tail text the pane draws. A tag so a reload declines an older shape.
// plugin/key are inline literals so the plugin validator's state scan can read them.
const body = atom({ plugin: 'thinking-pane', key: 'text' } as const, '', {
  shape: 'text-1',
})

// thinking.log sits two levels up from this mod folder
// (<claude-p>/mods/thinking-pane -> <claude-p>/thinking.log).
export function logPathFrom(root: string): string {
  const base = root.replace(/[\\/][^\\/]+[\\/][^\\/]+$/, '')
  return `${base}/thinking.log`
}

// Reopen and focus the pane. Closing it (the surface's close, e.g. ctrl+x on its
// tab) is enough; either command runs this to bring it back.
async function reopen($: EngineInterface) {
  await $.ui.open({ id: PANE, title: 'Thinking', focus: true })
  $.ui.toast('Thinking pane opened')
  return { text: 'Thinking pane opened.' }
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    const logPath = logPathFrom($.plugin.root)
    let seen = 0 // bytes of the log already pulled into the pane

    // Two names for the same thing: the one the user asked for, and a short alias.
    await $.command.register({
      name: 'thinkingwindow',
      description: 'Reopen the live thinking pane (claude-p self-hosted models)',
    })
    await $.command.register({
      name: 'thinking',
      description: 'Reopen the live thinking pane (alias of /thinkingwindow)',
    })
    void $.ui.open({ id: PANE, title: 'Thinking' })

    // Prime from the end so we don't dump the whole history, then follow.
    try {
      const { size } = await $.fs.stat(logPath)
      seen = size
    } catch {
      // no log yet (no self-hosted request has streamed) — start at 0
    }

    $.clock.every(POLL_MS, async () => {
      let size: number
      try {
        ;({ size } = await $.fs.stat(logPath))
      } catch {
        return // log not there yet
      }
      if (size === seen) return
      const offset = size < seen ? 0 : seen // truncated/rotated -> reread
      let added = ''
      try {
        added = await $.fs.read(logPath, { offset, length: size - offset })
      } catch {
        return
      }
      seen = size
      if (added === '') return
      await update($, body, prev => (prev + added).slice(-KEEP_CHARS))
    })

    return next(e)
  })

  // Either command brings the pane back and focuses it.
  on('command.run', { command: 'thinkingwindow' }, reopen)
  on('command.run', { command: 'thinking' }, reopen)

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const { Box, Text } = $.ui.resolve(e)
    const text = await read($, body)
    const room = Math.max(1, (e.viewport?.rows ?? 24) - 2)
    const lines = text.split('\n')
    const shown = lines.slice(-room)

    return (
      <Box flexDirection="column">
        {text === '' ? (
          <Text dimColor>Waiting for the model to think…</Text>
        ) : (
          shown.map((line, i) => <Text key={String(i)}>{line === '' ? ' ' : line}</Text>)
        )}
      </Box>
    )
  })
}
