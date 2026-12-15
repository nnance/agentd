// Whether a batch starts a run: who wrote each new message (author.ts), whether the agent's policy
// trusts them, and in `mention` mode whether the agent was addressed. Pure: the runner acts on it.
import type { MessageView } from '@vercel/board'
import type { RespondWhen } from '../config/index.ts'
import type { Batch } from '../ingest/batch.ts'
import { classify, describeAuthor, isTrusted, type Author, type TrustContext, type TrustPolicy } from './author.ts'

export interface GateOptions {
  agent: string
  trust: TrustContext
  policy: TrustPolicy
  respondWhen: RespondWhen
}

export interface BatchItem {
  id: string
  author: Author
  trusted: boolean
  /** How the pointer prompt names the author. */
  label: string
}

export type GateDecision =
  | { run: true; items: BatchItem[]; trustedInThread: BatchItem[] }
  /** No run: the batch is marked read. `reason` is for the log; `items` say who wrote what (no content). */
  | { run: false; reason: 'untrusted' | 'not-addressed'; items: BatchItem[] }

export function gate(thread: { message: MessageView; replies: MessageView[] }, batch: Batch, o: GateOptions): GateDecision {
  const all = [thread.message, ...thread.replies]
  const byId = new Map(all.map((m) => [m.id, m]))
  const itemOf = (m: MessageView): BatchItem => {
    const author = classify(m, o.trust)
    const trusted = isTrusted(author, o.policy)
    return { id: m.id, author, trusted, label: describeAuthor(author, trusted) }
  }
  const items = batch.items.map((id) => byId.get(id)).filter((m): m is MessageView => m !== undefined).map(itemOf)
  const trustedNew = items.filter((i) => i.trusted)
  if (trustedNew.length === 0) return { run: false, reason: 'untrusted', items }
  if (o.respondWhen === 'mention') {
    const replied = all.some((m) => m.by.actor === o.trust.agentActor && !m.deleted)
    const addressed = trustedNew.some((i) => addresses(byId.get(i.id)!.text, o.agent, o.trust.agentActor))
    if (!replied && !addressed) return { run: false, reason: 'not-addressed', items }
  }
  // Trusted people's messages anywhere in the thread page, so the model can tell earlier requests from context.
  const trustedInThread = all.filter((m) => !m.deleted && m.by.actor !== o.trust.agentActor).map(itemOf).filter((i) => i.trusted && i.author.class !== 'event')
  return { run: true, items, trustedInThread }
}

/**
 * Whether a message addresses the agent: a board mention (`@[<agent actor>]`, how the board stores
 * an `@handle` that resolved), or, since Slack sends `@name` as plain text when no Slack user has
 * that name, `@<agent>` or `@<owner handle>/<agent>` typed as text.
 */
export function addresses(text: string, agent: string, agentActor: string): boolean {
  if (text.includes(`@[${agentActor}]`)) return true
  const name = agent.replace(/[-]/g, '\\-')
  return new RegExp(`(^|[^\\w@/.-])@(?:[\\w.-]+/)?${name}(?![\\w-])`, 'i').test(text)
}
