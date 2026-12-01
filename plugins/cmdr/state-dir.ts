// A local agent's session claims its state directory (local-agent sessions design 0.1.6 § 3.4; ADR-055): one live
// session per directory, so two sessions never share `link.json` or the hooks' `activity.sock`.
//
// The claim is an exclusive lock on `<dir>/activity.lock`, held for the process's life and released by the kernel when
// the process dies, SIGKILL included. In order, and only in this order (the design names what each other order
// broke: probing before the lock let two starts both bind, 2 of 30; removing without a probe took over a live
// session):
//
//   1. lock      refused: another session holds the directory → `state-dir-in-use`; nothing probed, nothing removed
//   2. probe     once, while holding the lock: a server answers → a session from before this lock existed holds the
//                socket → `state-dir-in-use`, nothing removed (the lock is let go)
//   3. remove    silence: the socket file is stale (a live owner would hold the lock, or answer) → removed
//   4. bind      the hooks' server, on the now-free path
//
// Only the lock's holder probes or removes, so neither can race. External mode only: a box's start keeps its own
// remove-and-rebind (server.ts), unchanged.
//
// A refused lock held by an ORPHAN (BUGS-49 design 0.1.1 § 3.2, D-2): a server whose session is gone but which still
// holds the lock (a plugin from before D-1, or a miss of it). The holder file names it; it is an orphan only when all
// of: the file is well formed, its recorded parent (`pid`, the server's `bun run` wrapper) is dead, and its `server` is
// alive and is a channel server (its command line). Then: SIGTERM it, retry the lock every 250 ms for 5 s, SIGKILL once,
// one last attempt. Taken → carry on at the probe, as a normal claim. Otherwise, and in every other case, today's
// refusal. Only this directory's holder is ever looked at, never a sibling's (`sessions/*`).
import { dlopen, FFIType } from 'bun:ffi'
import { closeSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

export const LOCK_FILE = 'activity.lock'
export const ACTIVITY_SOCK_FILE = 'activity.sock'
/** Who holds the directory (LOCAL-AGENTS-41): written by the holder once bound, so a session refused can name it. */
export const HOLDER_FILE = 'activity.holder'
export type Holder = { pid: number; server: number; since: string; session: string | null }
/** How long a probe of the directory's socket waits for an answer: a live hooks server answers locally at once. */
export const STATE_DIR_PROBE_MS = 1_000
/** How long a start waits for an orphan's lock after SIGTERM, before SIGKILL once (D-2). */
export const ORPHAN_WAIT_MS = 5_000
/** How often it tries the lock meanwhile. */
export const ORPHAN_RETRY_MS = 250

/** The start's refusal, said in the line the other start refusals use. */
export class StateDirInUse extends Error {
  readonly code = 'state-dir-in-use'
  constructor(
    readonly dir: string,
    why: 'locked' | 'answering',
    /** The holder, when it wrote itself down (a session from before LOCAL-AGENTS-41 didn't). */
    readonly holder: Holder | null = null,
  ) {
    super(
      why === 'locked'
        ? `state-dir-in-use: another session of this agent is running in ${dir}. Start this one with its own CMDR_STATE_DIR (for example …/sessions/<name>).`
        : `state-dir-in-use: a session started by an older cmdr plugin is still running in ${dir}. End it, or start this one with its own CMDR_STATE_DIR.`,
    )
  }
}

export type Lock = { release(): void }
export type ClaimDeps<S> = {
  /** Take the exclusive lock on this path without waiting; null when another process holds it. */
  lock: (path: string) => Lock | null
  /** Whether a server answers on this unix socket. */
  probe: (sock: string) => Promise<boolean>
  rm: (sock: string) => void
  bind: (sock: string) => S
  /** Write this session down as the holder, once bound; and read the holder down there. */
  writeHolder?: (dir: string) => void
  readHolder?: (dir: string) => Holder | null
  /** A test's seam between taking the lock and the rest (PL-8): never set in production, never an environment variable. */
  afterLock?: () => Promise<void>
  /** The orphan step (D-2): without all four, a refused lock is refused as before. */
  alive?: (pid: number) => boolean
  commandOf?: (pid: number) => string | null
  signal?: (pid: number, sig: 'SIGTERM' | 'SIGKILL') => void
  sleep?: (ms: number) => Promise<void>
  stamp?: (tag: string) => void
}

/** Whether a holder is an orphan: its parent dead, its server alive and a channel server. Pure over its deps. */
export function isOrphan(holder: Holder | null, alive: (pid: number) => boolean, commandOf: (pid: number) => string | null): boolean {
  if (!holder) return false
  if (alive(holder.pid)) return false
  if (!alive(holder.server)) return false
  return isChannelServer(commandOf(holder.server))
}
/** A channel server's command line: bun running the plugin's start or server. */
export function isChannelServer(command: string | null): boolean {
  if (!command) return false
  return /\bbun\b/.test(command) && /(^|[\s/])(start|server)\.ts(\s|$)/.test(command)
}

/** End this directory's orphaned holder and take its lock, or null (no orphan, or one that would not end). */
async function endOrphan(lockPath: string, holder: Holder | null, deps: ClaimDeps<unknown>): Promise<Lock | null> {
  const { alive, commandOf, signal, sleep } = deps
  if (!alive || !commandOf || !signal || !sleep) return null
  if (!holder || !isOrphan(holder, alive, commandOf)) return null
  const stamp = (t: string) => {
    try {
      deps.stamp?.(t)
    } catch {}
  }
  stamp(`orphan_ending server=${holder.server} parent=${holder.pid} since=${holder.since}`)
  try {
    signal(holder.server, 'SIGTERM')
  } catch {}
  for (let waited = 0; waited < ORPHAN_WAIT_MS; waited += ORPHAN_RETRY_MS) {
    await sleep(ORPHAN_RETRY_MS)
    const lock = deps.lock(lockPath)
    if (lock) {
      stamp(`orphan_ended server=${holder.server}`)
      return lock
    }
  }
  try {
    signal(holder.server, 'SIGKILL')
  } catch {}
  await sleep(ORPHAN_RETRY_MS)
  const lock = deps.lock(lockPath)
  if (lock) {
    stamp(`orphan_ended server=${holder.server}`)
    return lock
  }
  stamp(`orphan-unended server=${holder.server}`)
  return null
}

/** Claim `dir` for this session and bind its hooks' server, or throw `StateDirInUse`. */
export async function claimStateDir<S>(dir: string, deps: ClaimDeps<S>): Promise<{ server: S; lock: Lock }> {
  const sock = join(dir, ACTIVITY_SOCK_FILE)
  const lockPath = join(dir, LOCK_FILE)
  let lock = deps.lock(lockPath)
  if (!lock) {
    const holder = deps.readHolder?.(dir) ?? null
    lock = await endOrphan(lockPath, holder, deps as ClaimDeps<unknown>)
    if (!lock) throw new StateDirInUse(dir, 'locked', holder)
  }
  await deps.afterLock?.()
  if (await deps.probe(sock)) {
    lock.release()
    throw new StateDirInUse(dir, 'answering')
  }
  deps.rm(sock)
  const server = deps.bind(sock)
  try {
    deps.writeHolder?.(dir)
  } catch {}
  return { server, lock }
}

const LOCK_EX = 2
const LOCK_NB = 4
const LOCK_UN = 8
let libc: { symbols: { flock: (fd: number, op: number) => number } } | null = null
const flock = (fd: number, op: number) => {
  libc ??= dlopen(process.platform === 'darwin' ? 'libSystem.B.dylib' : 'libc.so.6', { flock: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 } }) as never
  return libc!.symbols.flock(fd, op)
}
/** Descriptors of the locks this process holds: kept referenced, never closed while held (closing would let go). */
const held = new Set<number>()

/** flock(2), exclusive and non-blocking, on its own open file description: the kernel lets go when this process ends. */
export function flockExclusive(path: string): Lock | null {
  const fd = openSync(path, 'a', 0o600)
  if (flock(fd, LOCK_EX | LOCK_NB) !== 0) {
    closeSync(fd)
    return null
  }
  held.add(fd)
  return {
    release() {
      if (!held.delete(fd)) return
      flock(fd, LOCK_UN)
      closeSync(fd)
    },
  }
}

/** Whether a server answers on this unix socket within `ms`: any HTTP answer is one (a pre-lock plugin answers every path). */
export async function probeSocket(sock: string, ms = STATE_DIR_PROBE_MS): Promise<boolean> {
  try {
    await fetch('http://cmdr/ping', { unix: sock, signal: AbortSignal.timeout(ms) } as RequestInit)
    return true
  } catch {
    return false
  }
}

/** The holder file's record: the server's parent (the `bun run` wrapper) and the session's id, this server, and since when. */
export function writeHolderFile(dir: string, now = () => new Date()): void {
  const h: Holder = { pid: process.ppid, server: process.pid, since: now().toISOString(), session: process.env.CLAUDE_CODE_SESSION_ID?.trim() || null }
  writeFileSync(join(dir, HOLDER_FILE), `${JSON.stringify(h)}\n`, { mode: 0o600 })
}
/** The holder written down, or null (none, or not well formed: never trusted beyond its fields). */
export function readHolderFile(dir: string): Holder | null {
  try {
    const h = JSON.parse(readFileSync(join(dir, HOLDER_FILE), 'utf8')) as Partial<Holder>
    if (!(Number.isInteger(h.pid) && Number.isInteger(h.server) && typeof h.since === 'string')) return null
    const session = typeof h.session === 'string' && /^[\w-]{1,64}$/.test(h.session) ? h.session : null
    return { pid: h.pid!, server: h.server!, since: h.since, session }
  } catch {
    return null
  }
}

export const realClaimDeps = <S>(bind: (sock: string) => S): ClaimDeps<S> => ({
  lock: flockExclusive,
  probe: (sock) => probeSocket(sock),
  rm: (sock) => rmSync(sock, { force: true }),
  bind,
  writeHolder: (dir) => writeHolderFile(dir),
  readHolder: readHolderFile,
  alive: pidAlive,
  commandOf,
  signal: (pid, sig) => process.kill(pid, sig),
  sleep: (ms) => Bun.sleep(ms),
})

/** Whether a process exists: `kill(pid, 0)`; ESRCH is dead, anything else (EPERM: another user's) counts as alive. */
export function pidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (e) {
    return (e as NodeJS.ErrnoException).code !== 'ESRCH'
  }
}
/** A process's command line (`ps -o command= -p`), or null. */
export function commandOf(pid: number): string | null {
  if (!Number.isInteger(pid) || pid <= 0) return null
  try {
    const r = Bun.spawnSync(['ps', '-o', 'command=', '-p', String(pid)], { stdout: 'pipe', stderr: 'ignore', timeout: 2_000 })
    const out = r.stdout.toString().trim()
    return r.exitCode === 0 && out ? out : null
  } catch {
    return null
  }
}
