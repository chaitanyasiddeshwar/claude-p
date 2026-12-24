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
// (<claude-p>/mods/thinking-pane -> <claude-p>/thinking.log). Normalize to forward
// slashes first: a mixed-separator path (backslash root + appended "/…") can make
// $.fs reject the read, which would leave the pane stuck on "Waiting".
export function logPathFrom(root: string): string {
  const base = root.replace(/\\/g, '/').replace(/\/[^/]+\/[^/]+$/, '')
  return `${base}/thinking.log`
}

// Diagnostics, shown in the placeholder so a wrong path or a failing read is
// visible instead of a silent "Waiting" forever.
let watching = ''
let lastSize = -1
let lastSeen = 0
let lastErr = ''
// Whether the pane sticks to the newest line. The reader scrolling up pauses
// it (so they can read back over history); scrolling back to the bottom
// resumes it. Starts pinned to the tail.
let follow = true
// Thinking that arrived while the reader was scrolled up. The buffer is capped
// (KEEP_CHARS), so appending to it trims lines off the top and slides the text
// under a fixed scroll offset: the pane would keep moving while being read. So
// while paused, new text waits here and the pane stays frozen; it is appended
// when the reader returns to the bottom.
let held = ''

// Append text to the pane and, if following, keep the view on the newest line.
async function append($: EngineInterface, added: string) {
  await update($, body, prev => (prev + added).slice(-KEEP_CHARS))
  if (follow) {
    try {
      await $.ui.scroll({ in: PANE, to: 'end' })
    } catch {
      // no surface / pane closed — ignore; it catches up on reopen
    }
  }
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
    watching = logPath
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
      lastSeen = seen
      lastSize = size
    } catch (err) {
      // no log yet (no self-hosted request has streamed) — start at 0
      lastErr = `stat@start: ${(err as Error)?.message ?? err}`
    }

    $.clock.every(POLL_MS, async () => {
      let size: number
      try {
        ;({ size } = await $.fs.stat(logPath))
      } catch (err) {
        lastErr = `stat: ${(err as Error)?.message ?? err}`
        return // log not there yet
      }
      lastSize = size
      lastErr = ''
      if (size === seen) return
      const offset = size < seen ? 0 : seen // truncated/rotated -> reread
      let added = ''
      try {
        added = await $.fs.read(logPath, { offset, length: size - offset })
      } catch (err) {
        lastErr = `read: ${(err as Error)?.message ?? err}`
        return
      }
      seen = size
      lastSeen = seen
      if (added === '') return
      // Reader scrolled up: hold new text so the pane doesn't move under them.
      if (!follow) {
        held = (held + added).slice(-KEEP_CHARS)
        return
      }
      await append($, added)
    })

    return next(e)
  })

  // Either command brings the pane back and focuses it.
  on('command.run', { command: 'thinkingwindow' }, reopen)
  on('command.run', { command: 'thinking' }, reopen)

  // Track whether the reader is pinned to the bottom. Only the person's own
  // scrolling flips it; our own follow-scroll (origin 'plugin') is ignored, so
  // tailing never fights a reader who has scrolled up.
  on('ui.scroll', { requestId: PANE }, async ($, e, next) => {
    if (e.origin.kind === 'person') {
      // At (or within a row of) the bottom once the window's last visible row
      // reaches the tree's end.
      follow = e.offset + e.bodyRows >= e.contentRows - 1
      // Back at the bottom: add what arrived while paused and resume tailing.
      if (follow && held !== '') {
        const added = held
        held = ''
        await append($, added)
      }
    }
    return next(e)
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const { Box, Text } = $.ui.resolve(e)
    const text = await read($, body)

    if (text === '') {
      return (
        <Box flexDirection="column">
          <Text dimColor>Waiting for the model to think…</Text>
          <Text dimColor>watching {watching || '(path not set)'}</Text>
          <Text dimColor>
            size {lastSize} · seen {lastSeen}
            {lastErr ? ` · ${lastErr}` : ''}
          </Text>
        </Box>
      )
    }

    // Render the whole held buffer inside a scroll box: the surface windows it,
    // so the wheel and the arrow/Page/Home/End keys scroll it while the pane is
    // focused. A one-line header above stays put and shows whether we're tailing.
    const lines = text.split('\n')
    return (
      <Box flexDirection="column">
        <Text dimColor>
          {follow
            ? '● live — tailing'
            : '⏸ paused (new thinking held) — End or scroll to the bottom to resume'}
        </Text>
        <Box flexDirection="column" overflowY="scroll">
          {lines.map((line, i) => (
            <Text key={String(i)}>{line === '' ? ' ' : line}</Text>
          ))}
        </Box>
      </Box>
    )
  })
}
