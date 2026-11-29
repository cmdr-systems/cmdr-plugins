// "Route GitHub through cmdr" on a local agent's session (FORGE-5 design 0.2.4 § 3.3, FORGE-10 slice 4, AC-6). With the
// organization's setting on, the launcher starts the session with its own git credential chain:
//   - GIT_CONFIG_GLOBAL → a file cmdr-agent writes, and GIT_CONFIG_NOSYSTEM=1: the person's ~/.gitconfig and the system
//     config (where osxkeychain lives) aren't read;
//   - that file clears any inherited helper, then names cmdr-agent's read-only helper as the only one for
//     https://github.com, and rewrites git@github.com: and ssh://git@github.com/ to HTTPS, so an SSH remote reads
//     through the same helper;
//   - GIT_SSH_COMMAND refuses github.com, GIT_TERMINAL_PROMPT=0;
//   - GH_TOKEN, GITHUB_TOKEN, GH_ENTERPRISE_TOKEN and GIT_ASKPASS removed; GH_CONFIG_DIR an empty folder;
//   - the session's settings deny `gh`, `git push` and api.github.com (a courtesy: the control is that nothing in the
//     chain can write).
// § 7: the person's keychain and SSH keys stay readable by anything running as the person. This is a strong default, not
// a lock; GitHub's permissions are the lock. Pure but for the files it returns for the caller to write.

/** The environment variables a GitHub login can ride in: removed from a routed session. */
export const GITHUB_SECRET_VARS = ['GH_TOKEN', 'GITHUB_TOKEN', 'GH_ENTERPRISE_TOKEN', 'GIT_ASKPASS'] as const

/** git config carried in the environment, read ABOVE every config file (git-config(1) ENVIRONMENT): removed from a
 *  routed session, or `GIT_CONFIG_KEY_0=credential.helper` puts the person's keychain back (Verify's F-749-1). The
 *  numbered key/value pairs are matched by prefix. */
export const GIT_ENV_CONFIG_VARS = ['GIT_CONFIG_PARAMETERS', 'GIT_CONFIG_COUNT'] as const
export const GIT_ENV_CONFIG_PREFIXES = ['GIT_CONFIG_KEY_', 'GIT_CONFIG_VALUE_'] as const

/** The session's denies (§ 3.3): string matches, a courtesy, never the control. */
export const GITHUB_DENIES = ['Bash(gh:*)', 'Bash(git push:*)', 'WebFetch(domain:api.github.com)'] as const

const sq = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`

/** git's config file for the session: one helper for github.com, cmdr's, after clearing every inherited one. */
export function routedGitconfig(cli: string): string {
  // git-config quoting: the value is a shell command after `!`; a double-quoted git value escapes \ and ".
  const helper = `!${sq(cli)} git-credential`.replace(/\\/g, '\\\\').replace(/"/g, '\\"')
  return [
    '# Written by cmdr-agent: "Route GitHub through cmdr" (FORGE-5 design § 3.3). Rewritten at every session start.',
    '[credential]',
    '\thelper =',
    '[credential "https://github.com"]',
    `\thelper = "${helper}"`,
    '\tuseHttpPath = true',
    '[url "https://github.com/"]',
    '\tinsteadOf = git@github.com:',
    '\tinsteadOf = ssh://git@github.com/',
    '',
  ].join('\n')
}

/** GIT_SSH_COMMAND's script: any ssh to github.com refused; anything else is ssh as before. */
export function sshRefusingGithub(): string {
  return [
    '#!/bin/sh',
    '# Written by cmdr-agent: "Route GitHub through cmdr" (FORGE-5 design § 3.3): GitHub is reached only through cmdr.',
    'for a in "$@"; do',
    '  case "$a" in',
    '    github.com|*@github.com|ssh.github.com|*@ssh.github.com) echo "cmdr: GitHub is routed through cmdr in this session; use https://github.com/<owner>/<repo>" >&2; exit 1 ;;',
    '  esac',
    'done',
    'exec ssh "$@"',
    '',
  ].join('\n')
}

export type Lockdown = {
  /** Set in the session's environment. */
  set: Record<string, string>
  /** Removed from it. */
  unset: readonly string[]
  /** Files to write (path → contents, mode). */
  files: { path: string; contents: string; mode: number }[]
  /** Folders to make (empty). */
  dirs: string[]
  /** Denies for the session's settings. */
  deny: readonly string[]
}

/** What a routed session gets, for a launcher home and the CLI that answers as the helper. */
export function githubLockdown(launcherDir: string, cli: string): Lockdown {
  const gitconfig = `${launcherDir}/gitconfig`
  const ssh = `${launcherDir}/ssh-refusing-github`
  const ghDir = `${launcherDir}/gh-empty`
  return {
    set: { GIT_CONFIG_GLOBAL: gitconfig, GIT_CONFIG_NOSYSTEM: '1', GIT_SSH_COMMAND: ssh, GIT_TERMINAL_PROMPT: '0', GH_CONFIG_DIR: ghDir },
    unset: GITHUB_SECRET_VARS,
    files: [
      { path: gitconfig, contents: routedGitconfig(cli), mode: 0o600 },
      { path: ssh, contents: sshRefusingGithub(), mode: 0o700 },
    ],
    dirs: [ghDir],
    deny: GITHUB_DENIES,
  }
}

/** A session environment with the lock-down applied (or as it was, when the setting is off). */
export function routedEnv(env: Record<string, string>, l: Lockdown | null): Record<string, string> {
  if (!l) return env
  const out = { ...env }
  for (const k of l.unset) delete out[k]
  for (const k of Object.keys(out)) if ((GIT_ENV_CONFIG_VARS as readonly string[]).includes(k) || GIT_ENV_CONFIG_PREFIXES.some((p) => k.startsWith(p))) delete out[k]
  return Object.assign(out, l.set)
}
