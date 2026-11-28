// `cmdr-agent forge <verb> [args] [< edits.json]` (FORGE-10, design FORGE-5 0.2.6 § 3.2): a local agent's forge,
// through cmdr. It takes forge's own arguments and edits.json, sends them to cmdr.mc (`POST /agent/forge`) with the
// agent's key, and prints forge's answer and exits with forge's code, so the agent reads exactly what a box's forge
// would have said. It holds no GitHub secret and never pushes.
//
// `--from-worktree` (propose and update only) builds edits.json from the working tree instead of stdin (AC-5, AC-14,
// design 0.2.7): every path changed in the worktree against M = merge-base(HEAD, base tip), with its contents (base64
// for anything not UTF-8, and for the suffixes forge requires to declare it), and `baseSha` = M's blob, or null where M
// has none. The edits are the agent's own, never the base's; a path the base also moved since M answers `stale-edit`
// at the server instead of being reverted.

import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { McClient } from '../agent-client/client.js'

/** A propose makes several GitHub calls through cmdr.mc and forge-hosted (90 s deadline there, 100 s cmdr.mc's). */
export const FORGE_TIMEOUT_MS = 120_000
/** Forge's own list (forge `core/types.ts` BINARY_SUFFIXES): these must declare an encoding. Restated, because the
 *  plugin imports no forge; a suffix added there is added here with it. */
export const BINARY_SUFFIXES = ['.png'] as const
/** forge's exit for weather (forge `cli.ts` EXIT.transient): cmdr or forge-hosted unreachable. */
export const FORGE_EXIT_TRANSIENT = 3
export const FORGE_EXIT_REFUSED = 1

export type Edit = { path: string; contents: string | null; encoding?: 'base64'; baseSha: string | null }
/** `git` in the worktree: its exit code and stdout. */
export type Git = (args: string[]) => Promise<{ code: number; stdout: string }>

const isUtf8 = (b: Uint8Array): boolean => {
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(b)
    return true
  } catch {
    return false
  }
}

/**
 * The edits a worktree states against `against` (the fork point M: `forkPoint`). Pure over `git` and `read`.
 * - Changed tracked paths: `git diff --name-status --no-renames -z <against>`, the WORKING TREE against it, staged or
 *   not, committed on HEAD or not.
 * - New files: `git ls-files --others --exclude-standard -z`.
 * Each: contents (utf8, or base64 when not UTF-8 or a BINARY_SUFFIXES path), `null` for a delete; `baseSha` = the
 * blob at `against`, or null where it has none.
 */
export async function editsFromWorktree(git: Git, read: (path: string) => Promise<Uint8Array>, tip: string): Promise<Edit[]> {
  const diff = await git(['diff', '--name-status', '--no-renames', '-z', tip])
  if (diff.code !== 0) throw new Error('worktree-diff-failed')
  const fields = diff.stdout.split('\0').filter((x) => x !== '')
  const changed: { status: string; path: string }[] = []
  for (let i = 0; i + 1 < fields.length; i += 2) changed.push({ status: fields[i]!, path: fields[i + 1]! })
  const untracked = await git(['ls-files', '--others', '--exclude-standard', '-z'])
  if (untracked.code !== 0) throw new Error('worktree-untracked-failed')
  for (const p of untracked.stdout.split('\0').filter((x) => x !== '')) if (!changed.some((c) => c.path === p)) changed.push({ status: 'A', path: p })

  const edits: Edit[] = []
  for (const c of changed.sort((a, b) => (a.path < b.path ? -1 : 1))) {
    const at = await git(['rev-parse', '--verify', '--quiet', `${tip}:${c.path}`])
    const baseSha = at.code === 0 && /^[0-9a-f]{40}$/.test(at.stdout.trim()) ? at.stdout.trim() : null
    if (c.status === 'D') {
      edits.push({ path: c.path, contents: null, baseSha })
      continue
    }
    const bytes = await read(c.path)
    const binary = BINARY_SUFFIXES.some((s) => c.path.toLowerCase().endsWith(s)) || !isUtf8(bytes)
    edits.push(binary ? { path: c.path, contents: Buffer.from(bytes).toString('base64'), encoding: 'base64', baseSha } : { path: c.path, contents: new TextDecoder().decode(bytes), baseSha })
  }
  return edits
}

/** The base tip `--from-worktree` diffs against: `--base-ref <ref>` if given, else the remote's default branch
 *  (`refs/remotes/origin/HEAD`), else `origin/main`. Fetched first, best effort (through cmdr's credential helper). */
export async function baseTip(git: Git, ref: string | undefined): Promise<string> {
  let name = ref
  if (!name) {
    const head = await git(['symbolic-ref', '--quiet', 'refs/remotes/origin/HEAD'])
    name = head.code === 0 && head.stdout.trim() ? head.stdout.trim() : 'refs/remotes/origin/main'
  }
  const branch = name.replace(/^refs\/remotes\/origin\//, '').replace(/^origin\//, '')
  if (/^[A-Za-z0-9._/-]+$/.test(branch) && !branch.startsWith('-')) await git(['fetch', '--quiet', 'origin', `+refs/heads/${branch}:refs/remotes/origin/${branch}`])
  const sha = await git(['rev-parse', '--verify', '--quiet', `${name}^{commit}`])
  if (sha.code !== 0 || !/^[0-9a-f]{40}$/.test(sha.stdout.trim())) throw new Error(`base-ref-unknown: ${name}`)
  return sha.stdout.trim()
}

/** M = merge-base(HEAD, base tip) (0.2.7, AC-14): what the agent's work was cut from. The edits are the worktree
 *  against M (exactly the agent's own, committed or not, never the base's), and each `baseSha` is M's blob, so a path
 *  the base also changed since M answers `stale-edit` at the server instead of reverting the base. */
export async function forkPoint(git: Git, tip: string): Promise<string> {
  const mb = await git(['merge-base', 'HEAD', tip])
  if (mb.code !== 0 || !/^[0-9a-f]{40}$/.test(mb.stdout.trim())) throw new Error('base-unrelated: your HEAD shares no history with the base')
  return mb.stdout.trim()
}

export type ForgeCliDeps = {
  client: McClient
  out: (text: string) => void
  err: (text: string) => void
  /** edits.json from stdin, when not --from-worktree. */
  stdin: () => Promise<string>
  /** `git` in the current directory (`--from-worktree`). */
  git: Git
  /** The working tree's top, for reading changed files. */
  cwd: string
}

/** forge's argv without this client's own flags: `--from-worktree` and `--base-ref <ref>`. */
export function splitOwnFlags(argv: string[]): { forward: string[]; fromWorktree: boolean; baseRef: string | undefined } {
  const forward: string[] = []
  let fromWorktree = false
  let baseRef: string | undefined
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!
    if (a === '--from-worktree') fromWorktree = true
    else if (a === '--base-ref') baseRef = argv[++i]
    else if (a.startsWith('--base-ref=')) baseRef = a.slice('--base-ref='.length)
    else forward.push(a)
  }
  return { forward, fromWorktree, baseRef }
}

const strip = (t: string) => t.replace(/\n$/, '')

/** The verb: forge's own exit code. */
export async function forgeCli(argv: string[], deps: ForgeCliDeps): Promise<number> {
  const { forward, fromWorktree, baseRef } = splitOwnFlags(argv)
  const verb = forward[0]
  if (!verb) {
    deps.err('refused: usage: cmdr-agent forge <verb> [args] [< edits.json] | [--from-worktree [--base-ref <ref>]]')
    return 2
  }
  let stdin = ''
  if (fromWorktree) {
    if (verb !== 'propose' && verb !== 'update') {
      deps.err('refused: usage: --from-worktree is for propose and update')
      return 2
    }
    try {
      const top = await deps.git(['rev-parse', '--show-toplevel'])
      if (top.code !== 0) throw new Error('not-a-git-repository')
      const root = top.stdout.trim()
      const inRoot: Git = (args) => deps.git(['-C', root, ...args])
      const tip = await baseTip(inRoot, baseRef)
      stdin = JSON.stringify(await editsFromWorktree(inRoot, async (p) => new Uint8Array(await readFile(join(root, p))), await forkPoint(inRoot, tip)))
    } catch (e) {
      deps.err(`refused: ${(e as Error).message}`)
      return FORGE_EXIT_REFUSED
    }
  } else if (verb === 'propose' || verb === 'update') {
    stdin = await deps.stdin()
  }

  let answer: { exit: number; stdout: string; stderr: string }
  try {
    answer = await deps.client.forge(forward, stdin)
  } catch (e) {
    const status = (e as { status?: unknown })?.status
    deps.err(`refused: ${typeof status === 'number' ? `server-refused: ${(e as Error).message}` : `unreachable: ${(e as Error)?.message ?? String(e)}`}`)
    // A refusal by cmdr.mc itself (4xx: not granted, a box agent) is an answer; anything else is weather.
    return typeof status === 'number' && status >= 400 && status < 500 ? FORGE_EXIT_REFUSED : FORGE_EXIT_TRANSIENT
  }
  if (answer.stdout) deps.out(strip(answer.stdout))
  if (answer.stderr) deps.err(strip(answer.stderr))
  return answer.exit
}
