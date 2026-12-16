/**
 * A run's typing status: the acknowledgement shown in the thread while the agent works, and under
 * the Slack thread where Board's mirror posted it.
 *
 * What Board 0.81 offers (its docs and client): a typing call holds for its lease (at most two
 * minutes) and a post by the caller in the thread ends it; no call stops it. An empty status is
 * dropped by the client, so it shows the default "Typing…". In Slack, the status stays until the
 * app posts in the thread or about two minutes pass, whatever the lease: so a typing call made to
 * "clear" a mirrored thread sets the status again, for two more minutes.
 *
 * So the rules, in order of importance:
 * - nothing is set once the run's turns are over: `stop()` ends the renewals and waits for a call
 *   in flight, before the run settles;
 * - a send waits for a call in flight, and the status is not set again right after it (the reply
 *   took it down): only at a later renewal, at least `quietAfterSendMs` after the last send, while
 *   the turn still runs;
 * - at the end, a thread no platform shows (the board alone) gets a one-second lease to end it now;
 *   a mirrored one gets no call: the reply took the status down, or it lapses (Slack's two minutes).
 */
export interface TypingTarget {
  typing(thread: string, status?: string, options?: { lease?: number }): Promise<unknown>
}

export interface TypingOptions {
  status?: string
  /** How often the status is renewed (it lapses after two minutes). Default 90 s. */
  everyMs?: number
  /** After a send, how long the status stays down before a renewal may set it again. Default 20 s. */
  quietAfterSendMs?: number
}

export class Typing {
  private readonly status: string
  private readonly timer: ReturnType<typeof setInterval>
  private inFlight: Promise<void> = Promise.resolve()
  private stopped = false
  private lastSend = 0
  private sending = 0
  /** Whether any call said a platform thread shows the status (`targets`). Unknown counts as yes. */
  private mirrored = false

  private readonly to: TypingTarget
  private readonly thread: string
  private readonly o: TypingOptions

  constructor(to: TypingTarget, thread: string, o: TypingOptions = {}) {
    this.to = to
    this.thread = thread
    this.o = o
    this.status = (o.status ?? 'thinking…').slice(0, 50)
    this.show()
    this.timer = setInterval(() => this.renew(), o.everyMs ?? 90_000)
    this.timer.unref?.()
  }

  /** Hooks for the board tool: a send waits for a call in flight, and quiets the renewals. */
  readonly aroundSend = {
    before: async (): Promise<void> => {
      this.sending++
      await this.inFlight
    },
    after: (): void => {
      this.sending--
      this.lastSend = Date.now()
    },
  }

  private renew() {
    if (this.stopped || this.sending > 0) return
    if (this.lastSend && Date.now() - this.lastSend < (this.o.quietAfterSendMs ?? 20_000)) return
    this.show()
  }

  private show() {
    const call = this.to
      .typing(this.thread, this.status)
      .then((targets) => {
        if (!Array.isArray(targets) || targets.length > 0) this.mirrored = true
      })
      .catch(() => {
        this.mirrored = true
      })
    this.inFlight = this.inFlight.then(() => call)
  }

  /**
   * Ends the status, once: no renewal after this, and a call in flight is awaited. Call as soon as
   * the run's turns are over, before the run settles. Best effort: typing is ephemeral.
   */
  async stop(): Promise<void> {
    if (this.stopped) return this.inFlight
    this.stopped = true
    clearInterval(this.timer)
    await this.inFlight
    if (!this.mirrored) await this.to.typing(this.thread, undefined, { lease: 1 }).catch(() => {})
  }
}
