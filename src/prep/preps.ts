import crypto from 'node:crypto'
import { type CrmApi, contactFields } from '../crm/fluentcrm'
import type { PrepStore } from '../store/preps-db'
import type { FetchPage } from './fetch'
import { type Analyst, type Answer, type Research, type Sheet, type Usage, buildSheet, codeOnly, intakeRows, verify } from './sheet'
import { domainOf, emailDomain, readSite } from './site'

const MINUTE = 60_000
const DAY = 24 * 60 * MINUTE
/** Long enough for the hub to save the form answers and for the company research to finish. */
const SETTLE = 6 * MINUTE
export const DAILY_LIMIT = 10

export type Prep = {
  id: string
  bookingId: string | null
  seller: { name: string; email: string }
  name: string | null
  email: string | null
  startAt: number | null
  createdAt: number
  /** When a waiting sheet gets made. */
  dueAt: number
  /**
   * ready: the website was read and checked; partial: made without it, see `missing`;
   * failed: see `missing`; cancelled: the booking was cancelled before the sheet was made.
   */
  status: 'waiting' | 'ready' | 'partial' | 'failed' | 'cancelled'
  sheet: Sheet | null
  missing: string | null
  /** When the model was asked, for the daily limit; null when it was not. */
  modelAt: number | null
  usage: Usage | null
}

export type BookInput = { bookingId: string; seller: { name: string; email: string }; name?: string | null; email?: string | null; startAt: number | null }

export type PrepsOptions = { crm: CrmApi | null; fetchPage: FetchPage; analyst: Analyst; store?: PrepStore | null; now?: () => number }

const message = (e: unknown) => (e instanceof Error ? e.message : String(e))

/** Prep sheets: queued by a booking, made once its answers are saved, kept across restarts. */
export class Preps {
  private preps = new Map<string, Prep>()
  private timers = new Map<string, ReturnType<typeof setTimeout>>()
  private running = new Map<string, Promise<void>>()
  private readonly now: () => number
  constructor(private readonly opts: PrepsOptions) {
    this.now = opts.now ?? Date.now
  }

  /** Loads saved sheets and picks up the ones still waiting. Call once at startup. */
  async load(): Promise<void> {
    for (const p of (await this.opts.store?.all()) ?? []) {
      this.preps.set(p.id, p)
      if (p.status === 'waiting') this.schedule(p)
    }
  }

  get(id: string): Prep | undefined {
    return this.preps.get(id)
  }

  byBooking(bookingId: string): Prep | undefined {
    return [...this.preps.values()].find((p) => p.bookingId === bookingId)
  }

  /** Queues the sheet for a booking. Never throws: a prep problem must not stop the bot. */
  async book(input: BookInput): Promise<void> {
    try {
      const soon = input.startAt !== null && input.startAt - this.now() < 15 * MINUTE
      const dueAt = this.now() + (soon ? MINUTE : SETTLE)
      const seller = { name: input.seller.name, email: input.seller.email }
      const old = this.byBooking(input.bookingId)
      // A repeated or moved booking keeps its sheet; one booked again after a cancel starts over.
      const prep: Prep = old
        ? { ...old, seller, startAt: input.startAt, ...(old.status === 'cancelled' && { status: 'waiting' as const, dueAt }), ...(old.status === 'waiting' && { dueAt: Math.min(old.dueAt, dueAt) }) }
        : { id: crypto.randomUUID(), bookingId: input.bookingId, seller, name: input.name?.trim() || null, email: input.email?.trim().toLowerCase() || null, startAt: input.startAt, createdAt: this.now(), dueAt, status: 'waiting', sheet: null, missing: null, modelAt: null, usage: null }
      await this.save(prep)
      if (prep.status === 'waiting') this.schedule(prep)
    } catch (e) {
      console.error('queueing a prep sheet failed', { bookingId: input.bookingId, error: message(e) })
    }
  }

  async cancelBooking(bookingId: string): Promise<void> {
    const p = this.byBooking(bookingId)
    if (p?.status !== 'waiting') return
    clearTimeout(this.timers.get(p.id))
    await this.save({ ...p, status: 'cancelled' }).catch((e) => console.error('cancelling a prep sheet failed', { prepId: p.id, error: message(e) }))
  }

  /** Makes a waiting sheet now. A second call while it runs waits for the first. */
  make(id: string): Promise<void> {
    const p = this.preps.get(id)
    if (p?.status !== 'waiting') return Promise.resolve()
    const run =
      this.running.get(id) ??
      this.build(p)
        .catch((e) => {
          console.error('making a prep sheet failed', { prepId: id, error: message(e) })
          return this.finish(id, { status: 'failed', missing: 'The sheet could not be made.' })
        })
        .catch((e) => console.error('saving a prep sheet failed', { prepId: id, error: message(e) }))
        .finally(() => this.running.delete(id))
    this.running.set(id, run)
    return run
  }

  private schedule(p: Prep) {
    clearTimeout(this.timers.get(p.id))
    const timer = setTimeout(() => void this.make(p.id), Math.max(0, p.dueAt - this.now()))
    timer.unref()
    this.timers.set(p.id, timer)
  }

  private async save(p: Prep): Promise<void> {
    this.preps.set(p.id, p)
    await this.opts.store?.save(p)
  }

  /** Applies a result to the latest record, so a cancel or a moved start during the work is kept. */
  private async finish(id: string, patch: Partial<Prep>): Promise<void> {
    const p = this.preps.get(id)!
    if (p.status === 'waiting') await this.save({ ...p, ...patch })
  }

  private async build(p: Prep): Promise<void> {
    let fields: Record<string, string> = {}
    let missing: string | null = null
    if (this.opts.crm && p.email) {
      try {
        fields = await contactFields(this.opts.crm, p.email)
      } catch (e) {
        console.error('reading the contact failed', { prepId: p.id, error: message(e) })
        missing = 'The CRM did not answer, so their form answers are missing.'
      }
    }
    const domain = domainOf(fields.form_website) ?? emailDomain(p.email)
    const answers = intakeRows(fields)
    const review = await this.research(p.id, domain, answers)
    const gaps = [missing, review.missing].filter(Boolean).join(' ') || null
    await this.finish(p.id, { status: gaps ? 'partial' : 'ready', sheet: buildSheet(fields, review.research), missing: gaps })
  }

  private async research(id: string, domain: string | null, answers: Answer[]): Promise<{ research: Research | null; missing: string | null }> {
    const same = JSON.stringify(answers)
    // Reused only for the same answers: the review is about what this prospect asked for.
    const known = domain && [...this.preps.values()].find((q) => q.status === 'ready' && q.modelAt && this.now() - q.modelAt < 7 * DAY && q.sheet?.research?.domain === domain && JSON.stringify(q.sheet.intake) === same)
    if (known) return { research: known.sheet!.research, missing: null }
    const site = domain ? await readSite(domain, this.opts.fetchPage) : null
    const gap = !domain ? 'No website was given.' : site ? null : `${domain} could not be read.`
    if (!site && !answers.length) return { research: null, missing: gap }
    const asked = [...this.preps.values()].filter((q) => q.modelAt && this.now() - q.modelAt < DAY).length
    if (asked >= DAILY_LIMIT) return { research: codeOnly(site), missing: [gap, `The daily limit of ${DAILY_LIMIT} reviews was reached.`].filter(Boolean).join(' ') }
    // Counted before asking, so a failed request still uses up the limit it may have cost.
    await this.save({ ...this.preps.get(id)!, modelAt: this.now() })
    try {
      const { analysis, usage } = await this.opts.analyst(site, answers)
      await this.save({ ...this.preps.get(id)!, usage })
      console.log('prep sheet review', { prepId: id, ...usage })
      return { research: verify(site, answers, analysis), missing: gap }
    } catch (e) {
      console.error('prep sheet review failed', { prepId: id, error: message(e) })
      return { research: codeOnly(site), missing: [gap, 'The review failed.'].filter(Boolean).join(' ') }
    }
  }
}
