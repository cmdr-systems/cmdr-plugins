// A channel server lives only as long as the session that started it (BUGS-49 design 0.1.1 § 3.1, D-1).
//
// The server is a stdio MCP server, and the MCP SDK's transport listens for stdin's `data` and `error`, never its end;
// its socket to cmdr.mc and its timers keep the process running. So when Claude Code, or the `bun run` wrapper between
// them, died without taking the server along, the server kept going: connected with the agent's key, holding the
// agent's state directory, with nobody to talk to (Apple's pid 51348, 2026-11-30). Here it notices, and ends:
//
//   stdin ends or closes            → 'stdin-end'    (the wrapper or Claude Code is gone: they hold the write end)
//   the parent is not the recorded one → 'parent-gone' (the write end was left with another live process)
//
// The parent is compared to the one recorded at start, never to 1: a subreaper (systemd --user, some terminals) adopts
// orphans on Linux, so the new parent need not be init.

/** How often the parent is looked at: a server outlives its client by at most this, plus the exit grace. */
export const CLIENT_POLL_MS = 5_000
/** Once gone, the process exits within this, whatever closing the cmdr.mc socket does. */
export const CLIENT_EXIT_GRACE_MS = 1_000

export type GoneReason = 'stdin-end' | 'parent-gone'

/** Whether the client is gone, and why: stdin's end first, then a parent other than the one recorded. Pure. */
export function clientGone(recordedParent: number, currentParent: number, stdinEnded: boolean): GoneReason | null {
  if (stdinEnded) return 'stdin-end'
  if (currentParent !== recordedParent) return 'parent-gone'
  return null
}

export type ClientWatchDeps = {
  stdin: { on(event: 'end' | 'close', fn: () => void): unknown }
  /** The parent's pid, read live (`process.ppid` under bun is). */
  ppid: () => number
  pollMs?: number
  /** Called once, whichever trigger comes first. */
  onGone: (reason: GoneReason, recorded: number, current: number) => void
}

/** Record the parent now, and call `onGone` once when the client is gone. The poll never holds the process up. */
export function watchClient(deps: ClientWatchDeps): { stop(): void } {
  const recorded = deps.ppid()
  let done = false
  let timer: ReturnType<typeof setInterval> | null = null
  const check = (stdinEnded: boolean) => {
    if (done) return
    const current = deps.ppid()
    const reason = clientGone(recorded, current, stdinEnded)
    if (!reason) return
    done = true
    if (timer) clearInterval(timer)
    deps.onGone(reason, recorded, current)
  }
  deps.stdin.on('end', () => check(true))
  deps.stdin.on('close', () => check(true))
  timer = setInterval(() => check(false), deps.pollMs ?? CLIENT_POLL_MS)
  ;(timer as { unref?: () => void }).unref?.()
  return {
    stop() {
      done = true
      if (timer) clearInterval(timer)
    },
  }
}

/** The end, once gone: stamp it, close what's open (the cmdr.mc socket), exit 0 within the grace whatever they do. */
export function leave(
  reason: GoneReason,
  recorded: number,
  current: number,
  deps: { stamp: (tag: string) => void; close: () => void; exit: (code: number) => void; graceMs?: number; flushMs?: number },
): void {
  try {
    deps.stamp(`client_gone reason=${reason} parent=${recorded}→${current}`)
  } catch {}
  const grace = deps.graceMs ?? CLIENT_EXIT_GRACE_MS
  // The hard bound first, so nothing below can hold the exit past it.
  setTimeout(() => deps.exit(0), grace)
  try {
    deps.close()
  } catch {}
  // A moment for the close to reach the wire (the socket's close frame), well inside the grace.
  setTimeout(() => deps.exit(0), Math.min(deps.flushMs ?? 100, grace))
}
