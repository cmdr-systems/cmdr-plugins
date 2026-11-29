// The startup digest (resume-after-restart design 0.1.1 § 3.2, LOCAL-AGENTS-56): cmdr.mc's `GET /agent/startup`,
// rendered as the one `startup-context` notification the contract allows before the wake. The wake itself stays
// exactly `startup`. Pure: channel.ts fetches it, checks each author's admission, sends it and records its ids.

import type { Author } from './agent-client/types.js'

export type DigestMessage = { id: string; conversationId: string; author: Author | null; body: string; createdAt: string; threadRootId?: string | null; attachments?: unknown[] }
export type StartupDigest = {
  top: { id: string; name: string; daysSinceReply: number | null; messages: DigestMessage[] }[]
  /** (design 0.1.2) unread @-mentions and unread messages in its private and group conversations */
  addressed: DigestMessage[]
  others: { id: string; name: string; unread: number; daysSinceReply: number | null }[]
  olderAddressed: number
  /** Other active conversations past the 30 listed (absent from a cmdr.mc before 0.1.2: 0) */
  moreOthers?: number
  tasks: { key: string; title: string; channel: string | null }[]
}

/** How long the boot waits for the digest before falling back to the paced catch-up (§ 3.2). */
export const STARTUP_DIGEST_TIMEOUT_MS = 5_000

/** Whether a body is the digest cmdr.mc answers (an older cmdr.mc's 404 never reaches here: that throws). */
export function isDigest(d: unknown): d is StartupDigest {
  const x = d as StartupDigest | null
  return !!x && Array.isArray(x.top) && Array.isArray(x.addressed) && Array.isArray(x.others) && Array.isArray(x.tasks) && typeof x.olderAddressed === 'number'
}

/** Every message id the digest carries whole: recorded as delivered before the wake (0.1.1, F-56-2), and posted to
 *  `/agent/startup/seen` once the context is delivered (0.1.2, F-746-2). */
export const digestIds = (d: StartupDigest): string[] => [...d.top.flatMap((t) => t.messages.map((m) => m.id)), ...d.addressed.map((m) => m.id)]

const replied = (days: number | null) => (days === null ? 'never replied' : days === 0 ? 'replied today' : `last replied ${days} day${days === 1 ? '' : 's'} ago`)

/**
 * The digest as the session reads it. `admitted(author)`: whether its author is one of the crew's people or agents
 * (admission.ts): a message from anyone else is withheld here as it is everywhere, its body never shown.
 */
export function renderDigest(d: StartupDigest, admitted: (a: Author | null) => boolean): string {
  const line = (m: DigestMessage) => {
    const files = m.attachments?.length ? ` [${m.attachments.length} file${m.attachments.length === 1 ? '' : 's'}: read_history to fetch]` : ''
    const thread = m.threadRootId ? ` thread_id=${m.threadRootId}` : ''
    const who = m.author ? `${m.author.name} (${m.author.kind})` : 'someone'
    const body = admitted(m.author) ? m.body : "[withheld: not one of this crew's people]"
    return `- ${m.createdAt} ${who}, message_id=${m.id}${thread}:\n  ${body.replace(/\n/g, '\n  ')}${files}`
  }
  const out: string[] = [
    'Startup context from cmdr: where you were before this session. What it shows in full counts as read; what it only counts or lists stays unread. read_history opens any conversation.',
    '',
    '## Your tasks in progress',
    ...(d.tasks.length ? d.tasks.map((t) => `- ${t.key}: ${t.title}${t.channel ? ` (its channel: chat_id=${t.channel})` : ''}`) : ['- none']),
  ]
  for (const t of d.top) {
    out.push('', `## ${t.name} (chat_id=${t.id}, you ${replied(t.daysSinceReply)}): its last ${t.messages.length} messages`, ...t.messages.map(line))
  }
  if (d.addressed.length) out.push('', '## Unread messages to you (mentions, and your private and group conversations; last 3 days)', ...d.addressed.map((m) => `${line(m)}\n  (in chat_id=${m.conversationId})`))
  if (d.olderAddressed) out.push('', `${d.olderAddressed} older unread message${d.olderAddressed === 1 ? '' : 's'} to you (over 3 days) not shown.`)
  if (d.others.length) out.push('', '## Other conversations you are in, active in the last 3 days', ...d.others.map((o) => `- ${o.name}: chat_id=${o.id}, ${o.unread} unread, you ${replied(o.daysSinceReply)}`))
  if (d.moreOthers) out.push(`and ${d.moreOthers} more (list_conversations)`)
  return out.join('\n')
}
