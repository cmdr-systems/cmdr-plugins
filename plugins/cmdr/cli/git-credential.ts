// `cmdr-agent git-credential get|store|erase` (FORGE-5 design 0.2.4 § 3.1, FORGE-10 slice 1, AC-1): git's credential
// helper for https://github.com. On `get` for one of the agent's granted repositories it asks cmdr.mc for a read-only
// token (contents and metadata read, that repository alone, ≤ 1 hour) and prints it for this one git operation.
// Nothing is written anywhere: `store` and `erase` are read and ignored, the token is never logged, and any other host,
// a path outside the grant, or cmdr.mc unreachable prints nothing, so git falls through as its protocol expects.
// It never refuses on stderr or exits non-zero: a helper's failure is git's to report, as GitHub's own auth error.

/** git's credential description: `key=value` lines up to a blank line or the end (gitcredentials(7)). */
export function parseCredential(text: string): Record<string, string> {
  const out: Record<string, string> = {}
  for (const line of text.split('\n')) {
    if (line === '' || line === '\r') break
    const i = line.indexOf('=')
    if (i > 0) out[line.slice(0, i)] = line.slice(i + 1).replace(/\r$/, '')
  }
  return out
}

const REPO_PATH = /^([A-Za-z0-9-]{1,39})\/([A-Za-z0-9._-]{1,100}?)(?:\.git)?\/?$/

/** The repository a `get` asks about, or null when it isn't one this helper answers: https, github.com, owner/repo. */
export function repoOf(c: Record<string, string>): string | null {
  if (c.protocol !== 'https' || (c.host ?? '').toLowerCase() !== 'github.com' || !c.path) return null
  const m = REPO_PATH.exec(c.path)
  return m ? `${m[1]}/${m[2]}` : null
}

export type ReadTokenAsk = (repo: string) => Promise<{ token: string; expiresAt: string }>

/** The helper itself: what to print for `op` given git's description, `ask` being cmdr.mc. Never throws. */
export async function gitCredential(op: string | undefined, input: string, ask: ReadTokenAsk | null): Promise<string[]> {
  if (op !== 'get' || !ask) return []
  const repo = repoOf(parseCredential(input))
  if (!repo) return []
  try {
    const t = await ask(repo)
    if (typeof t?.token !== 'string' || !t.token || /[\r\n]/.test(t.token)) return []
    const expiry = Date.parse(t.expiresAt)
    return ['username=x-access-token', `password=${t.token}`, ...(Number.isFinite(expiry) ? [`password_expiry_utc=${Math.floor(expiry / 1000)}`] : [])]
  } catch {
    return []
  }
}
