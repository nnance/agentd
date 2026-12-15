// The per-agent send cap across runs: `sendsPerHour`, counted from the board, so a restart can't reset it.
import type { Board } from '@vercel/board'

const HOUR_MS = 60 * 60_000
/** Messages read per channel to count the last hour's sends: enough for any sensible cap. */
const PAGE = 200

export interface HourlySends {
  /** The agent's messages in the last hour, in its chat and events channels. */
  count: number
  /** When the oldest of the newest `cap` of them leaves the hour: a slot frees then. */
  freeAt: number | undefined
}

/**
 * What the agent sent in the rolling hour before `now`: its own messages (by its actor) in the
 * given channels, the model's replies and the daemon's notices alike. Deleted ones count: Slack
 * and the team saw them.
 */
export async function sentInLastHour(handle: Board, channels: string[], actor: string, cap: number, now = Date.now()): Promise<HourlySends> {
  const times: number[] = []
  for (const c of channels) {
    const page = await handle.channel(c).messages({ limit: PAGE })
    for (const m of page.messages) {
      const t = Date.parse(m.createdAt)
      if (m.by.actor === actor && t > now - HOUR_MS && t <= now + 60_000) times.push(t)
    }
  }
  times.sort((a, b) => b - a)
  const pivot = cap > 0 ? times[cap - 1] : undefined
  return { count: times.length, freeAt: pivot === undefined ? undefined : pivot + HOUR_MS }
}
