import crypto from 'node:crypto'
import { type CrmApi, writeMeetingNote } from '../crm/fluentcrm'
import { type RecordRule, decide, deduplicationKey, eventFacts, externalGuests, sameMeeting } from '../recall/calendar'
import { type RecallCalendar, type RecallClient, RecallError, createBotBody, readableTranscript } from '../recall/client'
import type { Utterance } from '../recall/transcript'
import type { Notify } from '../notify/notices'
import { type SpeechEvent, applySpeech } from './talktime'
import type { CallStore, StoredCall } from '../store/calls-db'
import { type Extractor, isRep } from './extract'
import { type CallState, type Notes, applyExtraction } from './state'
import { type Summarizer, noteHtml } from './summary'

type Listener = (s: CallState) => void

type Entry = StoredCall & {
  listeners: Set<Listener>
  /** Index of the first utterance the extractor has not seen yet. */
  extractedTo: number
  running: Promise<void> | null
  timer: ReturnType<typeof setTimeout> | null
  /** The after-meeting job, so a repeated webhook never runs it twice at once. */
  finishing: Promise<void> | null
}

export type CallsOptions = {
  recall: RecallClient | null
  extractor: Extractor
  publicUrl: string
  /** Bot name when the rep picks none; defaults to "<first name>'s notetaker". */
  botName?: string
  /** Wait this long after the last line before asking the model, so one pass covers a burst. */
  debounceMs?: number
  /** Where calls survive restarts. Without it, calls live in memory only. */
  store?: CallStore | null
  /** Writes the meeting note to the prospect's CRM contact. Without it, notes stay in the app. */
  crm?: CrmApi | null
  summarizer?: Summarizer
  /** DMs the call's rep the live-screen link when the bot gets into the meeting. */
  /** The rep's notices: kept in the app, copied to Slack where the rep has it. */
  notify?: Notify | null
  /** The rep who owns a synced calendar's mailbox; calendars of anyone else get no bots. */
  repForMailbox?: (email: string) => { name: string; email: string } | undefined
  /** Which synced calendar events get a bot. Without it, calendars sync but get no bots. */
  recordRule?: RecordRule
}

/** What one calendar sync did, for logs and tests. */
export type SyncResult = { scheduled: number; removed: number; linked: number; skipped: Record<string, number> }

export type StartInput = {
  meetingUrl: string
  prospect?: string | null
  prospectEmail?: string | null
  botName?: string | null
  rep: { name: string; email: string }
  /** When the bot joins; omitted means now. */
  joinAt?: Date
  /** A hub booking id: the same booking never gets a second bot. */
  bookingId?: string | null
}

/** Recall bot status -> call status. Codes not listed leave the status alone. */
const BOT_STATUS: Record<string, CallState['status']> = {
  joining_call: 'joining',
  in_waiting_room: 'waiting',
  in_call_not_recording: 'live',
  recording_permission_allowed: 'live',
  in_call_recording: 'live',
  call_ended: 'ended',
  done: 'ended',
  fatal: 'failed',
}

/**
 * Calls saved before the rename to "rep" keep the old keys (`seller` on the call and on each
 * transcript line); they are read under the new names.
 */
export function upgradeStored(row: StoredCall): StoredCall {
  const state = row.state as unknown as Record<string, unknown>
  if (state.rep || !('seller' in state)) return row
  const { seller: rep, transcript, ...rest } = state
  const lines = (transcript as Record<string, unknown>[]).map(({ seller: flag, ...u }) => (flag === undefined ? u : { ...u, rep: flag }))
  return { ...row, state: { ...rest, rep, transcript: lines } as unknown as CallState }
}

/** Why the bot could not get into the meeting, in the rep's words, from Recall's `fatal` sub codes. */
export const COULD_NOT_JOIN: Record<string, string> = {
  meeting_password_incorrect: 'Zoom refused the passcode. The meeting link has no passcode in it (no "?pwd="): send invites with Zoom\'s full join link, or turn on "Embed passcode in invite link" in Zoom.',
  meeting_link_invalid: 'The meeting link does not work: the meeting does not exist or the link is wrong.',
  meeting_link_expired: 'The meeting link has expired.',
  meeting_requires_sign_in: 'The meeting only lets signed-in users join, so the notetaker could not get in.',
  meeting_locked: 'The meeting was locked, so the notetaker could not get in.',
  meeting_full: 'The meeting was full, so the notetaker could not get in.',
}

/** Why the bot left by itself, in the rep's words. Other sub codes need no note. */
export const LEFT_BECAUSE: Record<string, string> = {
  timeout_exceeded_waiting_room: 'Nobody let the notetaker in from the waiting room, so it left after 10 minutes.',
  call_ended_by_platform_waiting_room_timeout: 'Teams closed the waiting room before anyone let the notetaker in.',
  timeout_exceeded_noone_joined: 'Nobody joined the meeting, so the notetaker left after 10 minutes.',
  timeout_exceeded_only_bots_detected_using_participant_names: 'Only other notetakers were left, so the notetaker left.',
  timeout_exceeded_only_bots_detected_using_participant_events: 'Only other notetakers were left, so the notetaker left.',
  timeout_exceeded_silence_detected: 'The meeting was silent for 10 minutes, so the notetaker left.',
}

/** A guest's first matched line adds them to the call's attendees; returns null when nothing changes. */
export function addAttendee(list: NonNullable<CallState['attendees']>, u: Utterance, repEmail: string, internalDomains: string[] = []): CallState['attendees'] | null {
  if (u.rep || !u.email || u.email === repEmail.toLowerCase()) return null
  if (internalDomains.some((d) => u.email!.endsWith(`@${d.toLowerCase()}`))) return null
  if (list.some((a) => a.email === u.email)) return null
  return [...list, { name: u.speaker, email: u.email }]
}

/**
 * Who gets the CRM note: the invited prospect if they spoke; otherwise the first guest
 * Recall matched to the invitation (the invitee who forwarded the meeting may not attend);
 * otherwise the invited prospect.
 */
export function crmContact(s: Pick<CallState, 'prospect' | 'prospectEmail' | 'attendees'>): { email: string; name: string } | null {
  const spoke = s.attendees ?? []
  if (s.prospectEmail && (spoke.length === 0 || spoke.some((a) => a.email === s.prospectEmail))) return { email: s.prospectEmail, name: s.prospect ?? '' }
  if (spoke[0]) return { email: spoke[0].email, name: spoke[0].name }
  return null
}

const FINAL: CallState['status'][] = ['ended', 'cancelled', 'failed']

/** Join message posted in the meeting chat: people know the call is recorded. */
export const JOIN_MESSAGE = (rep: string) =>
  `Hi, I'm ${rep.split(/\s+/)[0]}'s notetaker from Otaku Solutions. This meeting is being recorded and transcribed for ${rep.split(/\s+/)[0]}'s notes.`

/**
 * Calls: one per meeting the bot attends. Each change is saved to the store, so a
 * restart keeps scheduled bots, transcripts and notes. Each new utterance schedules
 * one extraction pass; passes never overlap, so state changes land in order.
 */
export class Calls {
  private calls = new Map<string, Entry>()
  private persisting = new Map<string, Promise<void>>()
  private syncing = new Map<string, Promise<SyncResult>>()
  private calendars = new Map<string, RecallCalendar>()
  constructor(private readonly opts: CallsOptions) {}

  /** Loads saved calls. Call once at startup. */
  async load(): Promise<number> {
    if (!this.opts.store) return 0
    const rows = (await this.opts.store.all()).map(upgradeStored)
    for (const row of rows) this.calls.set(row.state.id, { ...row, listeners: new Set(), extractedTo: row.state.transcript.length, running: null, timer: null, finishing: null })
    return rows.length
  }

  async start(input: StartInput): Promise<CallState> {
    if (!this.opts.recall) throw new Error('RECALL_API_KEY is not set')
    const joinAt = input.joinAt ?? new Date()
    const existing = input.bookingId ? this.byBooking(input.bookingId) : undefined
    if (existing && existing.state.status !== 'cancelled' && existing.state.status !== 'failed') {
      const sameMeeting = existing.state.meetingUrl === input.meetingUrl && existing.state.joinAt === joinAt.getTime()
      // A repeat of the same booking keeps its bot; a moved booking replaces the scheduled bot.
      if (sameMeeting || existing.state.status !== 'scheduled') return existing.state
      await this.cancel(existing.state.id)
    }
    // The rep's synced calendar may already have scheduled this meeting: the booking joins that call.
    if (input.bookingId) {
      const twin = this.sameMeetingAs(input.meetingUrl, joinAt.getTime())
      if (twin) {
        this.update(twin.state.id, {
          bookingId: input.bookingId,
          prospect: twin.state.prospect ?? (input.prospect?.trim() || null),
          prospectEmail: input.prospectEmail?.trim().toLowerCase() || twin.state.prospectEmail,
        })
        return twin.state
      }
    }
    const entry = this.newEntry({ ...input, joinAt, source: input.bookingId ? 'booking' : 'link' })
    const id = entry.state.id
    // The intent is saved before Recall is asked, so a crash mid-request leaves a record.
    this.calls.set(id, entry)
    await this.persist(id)
    try {
      const bot = await this.opts.recall.createBot({
        meetingUrl: input.meetingUrl,
        botName: entry.state.botName,
        joinAt,
        joinMessage: JOIN_MESSAGE(input.rep.name),
        transcriptWebhookUrl: this.transcriptHook(entry),
        cameraPageUrl: this.screenUrl(id),
        metadata: this.botMetadata(entry.state),
      })
      this.update(id, { botId: bot.id })
    } catch (e) {
      this.update(id, { status: 'failed', error: e instanceof Error ? e.message : String(e) })
      throw e
    }
    return entry.state
  }

  /** A fresh call record: state, per-call secrets, nothing sent to Recall yet. */
  private newEntry(input: StartInput & { joinAt: Date; source: NonNullable<CallState['source']>; calendarEventId?: string | null }): Entry {
    const joinAt = input.joinAt
    return {
      state: {
        id: crypto.randomUUID(),
        botId: null,
        meetingUrl: input.meetingUrl,
        prospect: input.prospect?.trim() || null,
        prospectEmail: input.prospectEmail?.trim().toLowerCase() || null,
        rep: { name: input.rep.name, email: input.rep.email },
        botName: input.botName?.trim() || this.opts.botName || defaultBotName(input.rep.name),
        status: joinAt.getTime() > Date.now() + 60_000 ? 'scheduled' : 'joining',
        joinAt: joinAt.getTime(),
        bookingId: input.bookingId ?? null,
        source: input.source,
        calendarEventId: input.calendarEventId ?? null,
        optedOut: false,
        notes: null,
        startedAt: Date.now(),
        transcript: [],
        said: {},
        goal: null,
        leak: null,
        signals: {},
        step: 0,
        askNext: null,
        moneyQuestion: null,
        showMath: false,
        liftLever: null,
        error: null,
      },
      hookSecret: token(),
      screenToken: token(),
      recordingId: null,
      transcriptId: null,
      listeners: new Set(),
      extractedTo: 0,
      running: null,
      timer: null,
      finishing: null,
    }
  }

  private transcriptHook(e: Entry): string {
    return `${this.opts.publicUrl}/recall/transcript/${e.state.id}?s=${e.hookSecret}`
  }

  private botMetadata(s: CallState): Record<string, string> {
    return {
      callId: s.id,
      agent: 'sales-call',
      rep: s.rep.email,
      source: s.source ?? 'link',
      ...(s.bookingId && { bookingId: s.bookingId }),
      ...(s.calendarEventId && { calendarEventId: s.calendarEventId }),
    }
  }

  /** A live (not ended, cancelled or failed) call for the same meeting link and start time. */
  private sameMeetingAs(url: string, at: number): Entry | undefined {
    return [...this.calls.values()].find((e) => !FINAL.includes(e.state.status) && sameMeeting({ url: e.state.meetingUrl, at: e.state.joinAt }, { url, at }))
  }

  private byCalendarEvent(eventId: string): Entry | undefined {
    return [...this.calls.values()].filter((e) => e.state.calendarEventId === eventId).sort((a, b) => b.state.startedAt - a.state.startedAt)[0]
  }

  /**
   * calendar.sync_events: re-reads the calendar's changed events and schedules, moves or
   * removes bots by the opt-in rule. One sync per calendar at a time; a sync that arrives
   * meanwhile runs after it. Events go in start order, as Recall asks for rate limits.
   */
  syncCalendar(calendarId: string, updatedSince?: string): Promise<SyncResult> {
    const prev = this.syncing.get(calendarId) ?? Promise.resolve()
    const next = prev.catch(() => {}).then(() => this.runSync(calendarId, updatedSince))
    this.syncing.set(calendarId, next)
    return next.finally(() => {
      if (this.syncing.get(calendarId) === next) this.syncing.delete(calendarId)
    })
  }

  private async runSync(calendarId: string, updatedSince?: string): Promise<SyncResult> {
    const recall = this.opts.recall
    const result: SyncResult = { scheduled: 0, removed: 0, linked: 0, skipped: {} }
    if (!recall) return result
    const calendar = await recall.getCalendar(calendarId)
    this.calendars.set(calendarId, calendar)
    const owner = calendar.platform_email?.toLowerCase() ?? null
    const rep = owner ? this.opts.repForMailbox?.(owner) : undefined
    if (!rep) {
      console.warn('calendar sync skipped: mailbox is not a rep', { calendarId })
      result.skipped.not_a_rep = 1
      return result
    }
    const rule = this.opts.recordRule ?? { kind: 'off', tag: '', internalDomains: [] }
    const events = [...(await recall.listCalendarEvents(calendarId, updatedSince))].sort((a, b) => a.start_time.localeCompare(b.start_time))
    for (const ev of events) {
      const d = decide(ev, owner, rule)
      const mine = this.byCalendarEvent(ev.id)
      if (!d.record) {
        result.skipped[d.reason] = (result.skipped[d.reason] ?? 0) + 1
        // Unschedule a bot this event had; deleted events are unscheduled by Recall itself.
        if (mine && mine.state.status === 'scheduled' && !mine.state.bookingId) {
          if (!ev.is_deleted) await recall.deleteCalendarEventBot(ev.id)
          this.update(mine.state.id, { status: 'cancelled' })
          result.removed++
        }
        continue
      }
      if (mine?.state.optedOut) {
        result.skipped.opted_out = (result.skipped.opted_out ?? 0) + 1
        continue
      }
      const at = Date.parse(ev.start_time)
      // Same meeting already scheduled another way (a hub booking, or another rep's calendar).
      const twin = this.sameMeetingAs(ev.meeting_url!, at)
      if (twin && twin !== mine) {
        if (!twin.state.calendarEventId) this.update(twin.state.id, { calendarEventId: ev.id })
        result.linked++
        continue
      }
      if (mine && !FINAL.includes(mine.state.status) && mine.state.status !== 'scheduled') continue
      if (mine && mine.state.status === 'scheduled' && mine.state.joinAt === at && mine.state.meetingUrl === ev.meeting_url) continue
      const guest = externalGuests(eventFacts(ev, owner), rule.internalDomains)[0]
      let entry = mine && mine.state.status === 'scheduled' ? mine : undefined
      if (entry) {
        this.update(entry.state.id, { joinAt: at, meetingUrl: ev.meeting_url! })
      } else {
        entry = this.newEntry({
          meetingUrl: ev.meeting_url!,
          joinAt: new Date(at),
          rep,
          prospect: guest?.name ?? null,
          prospectEmail: guest?.email ?? null,
          source: 'calendar',
          calendarEventId: ev.id,
        })
        this.calls.set(entry.state.id, entry)
        await this.persist(entry.state.id)
      }
      try {
        const key = deduplicationKey(ev)
        const updated = await recall.scheduleCalendarEventBot(ev.id, key, this.calendarBotConfig(entry))
        const bot = [...updated.bots].reverse().find((b) => b.deduplication_key === key) ?? updated.bots.at(-1)
        this.update(entry.state.id, { botId: bot?.bot_id ?? entry.state.botId, status: 'scheduled', error: null })
        result.scheduled++
      } catch (err) {
        this.update(entry.state.id, { status: 'failed', error: err instanceof Error ? err.message : String(err) })
        console.error('calendar bot not scheduled', { callId: entry.state.id, event: ev.id, error: err instanceof Error ? err.message : String(err) })
      }
    }
    return result
  }

  /** The whole bot config for a calendar event: Recall fills meeting_url and join_at from the event. */
  private calendarBotConfig(e: Entry): Record<string, unknown> {
    const { meeting_url: _url, join_at: _at, ...config } = createBotBody({
      meetingUrl: e.state.meetingUrl,
      botName: e.state.botName,
      joinAt: new Date(e.state.joinAt),
      joinMessage: JOIN_MESSAGE(e.state.rep.name),
      transcriptWebhookUrl: this.transcriptHook(e),
      cameraPageUrl: this.screenUrl(e.state.id),
      metadata: this.botMetadata(e.state),
    })
    return config
  }

  /** calendar.update: re-reads the calendar; a disconnect is told to its rep. */
  async calendarUpdated(calendarId: string): Promise<RecallCalendar | null> {
    if (!this.opts.recall) return null
    const before = this.calendars.get(calendarId)
    const cal = await this.opts.recall.getCalendar(calendarId)
    this.calendars.set(calendarId, cal)
    if (cal.status === 'disconnected' && before?.status !== 'disconnected' && cal.platform_email && this.opts.notify) {
      const mailbox = cal.platform_email.toLowerCase()
      const rep = this.opts.repForMailbox?.(mailbox)?.email ?? mailbox
      await this.opts
        .notify(rep, {
          kind: 'calendar_disconnected',
          text: `Your calendar (${cal.platform_email}) disconnected from the sales co-pilot, so booked meetings won't get the notetaker. Reconnect it from the co-pilot.`,
        })
        .catch(() => {})
    }
    return cal
  }

  /** The rep's connected calendars, as last read from Recall. */
  calendarsOf(email: string): RecallCalendar[] {
    return [...this.calendars.values()].filter((c) => c.platform_email?.toLowerCase() === email.toLowerCase())
  }

  /**
   * The rep switches the bot off for one upcoming meeting. A calendar event's bot is
   * unlinked in Recall and later syncs leave it off; a booked or pasted meeting's bot is deleted.
   */
  async optOut(id: string): Promise<CallState | undefined> {
    const e = this.calls.get(id)
    if (!e || FINAL.includes(e.state.status)) return e?.state
    if (e.state.calendarEventId && e.state.source === 'calendar' && this.opts.recall) {
      if (e.state.status === 'scheduled') {
        await this.opts.recall.deleteCalendarEventBot(e.state.calendarEventId)
        this.update(id, { status: 'cancelled', optedOut: true })
        return e.state
      }
    }
    await this.cancel(id)
    return this.update(id, { optedOut: true })
  }

  screenUrl(id: string): string {
    const e = this.calls.get(id)
    return `${this.opts.publicUrl}/app/screen/${id}?t=${e?.screenToken ?? ''}`
  }

  get(id: string): CallState | undefined {
    return this.calls.get(id)?.state
  }

  byBot(botId: string): CallState | undefined {
    for (const e of this.calls.values()) if (e.state.botId === botId) return e.state
  }

  private byBooking(bookingId: string): Entry | undefined {
    // Newest first, so a re-booked meeting finds its live call.
    return [...this.calls.values()].filter((e) => e.state.bookingId === bookingId).sort((a, b) => b.state.startedAt - a.state.startedAt)[0]
  }

  /** Calls this rep may see: their own, or everyone's for an admin. */
  list(viewer?: { email: string; admin: boolean }): CallState[] {
    return [...this.calls.values()]
      .map((e) => e.state)
      .filter((s) => !viewer || viewer.admin || s.rep.email === viewer.email)
      .sort((a, b) => b.joinAt - a.joinAt)
  }

  checkHook(id: string, secret: string | undefined): boolean {
    const e = this.calls.get(id)
    return !!e && !!secret && safeEqual(e.hookSecret, secret)
  }

  checkScreen(id: string, t: string | undefined): boolean {
    const e = this.calls.get(id)
    return !!e && !!t && safeEqual(e.screenToken, t)
  }

  subscribe(id: string, fn: Listener): () => void {
    const e = this.calls.get(id)
    if (!e) return () => {}
    e.listeners.add(fn)
    return () => e.listeners.delete(fn)
  }

  update(id: string, patch: Partial<CallState>): CallState | undefined {
    const e = this.calls.get(id)
    if (!e) return
    e.state = { ...e.state, ...patch }
    for (const fn of e.listeners) fn(e.state)
    void this.persist(id)
    return e.state
  }

  /** Writes the call, one write at a time per call, so the last state always wins. */
  persist(id: string): Promise<void> {
    const store = this.opts.store
    const e = this.calls.get(id)
    if (!store || !e) return Promise.resolve()
    const prev = this.persisting.get(id) ?? Promise.resolve()
    const next = prev
      .then(() => {
        const { state, hookSecret, screenToken, recordingId, transcriptId } = e
        return store.save({ state, hookSecret, screenToken, recordingId, transcriptId })
      })
      .catch((err) => console.error('saving call failed', { callId: id, error: err instanceof Error ? err.message : String(err) }))
    this.persisting.set(id, next)
    return next
  }

  setShowMath(id: string, show: boolean) {
    return this.update(id, { showMath: show })
  }

  async leave(id: string) {
    const e = this.calls.get(id)
    if (!e) return
    if (e.state.botId && this.opts.recall) await this.opts.recall.leaveCall(e.state.botId).catch(() => {})
    this.update(id, { status: 'ended' })
  }

  /**
   * A cancelled booking: a scheduled bot is deleted; one already joining or in the
   * meeting is removed from the call, as Recall documents for the last 10 minutes.
   */
  async cancel(id: string): Promise<void> {
    const e = this.calls.get(id)
    if (!e || FINAL.includes(e.state.status)) return
    const botId = e.state.botId
    if (botId && this.opts.recall) {
      try {
        await this.opts.recall.deleteBot(botId)
      } catch (err) {
        // Recall refuses to delete a bot that has started joining; remove it from the call instead.
        if (!(err instanceof RecallError)) throw err
        await this.opts.recall.leaveCall(botId).catch(() => {})
      }
    }
    this.update(id, { status: 'cancelled' })
  }

  async cancelBooking(bookingId: string): Promise<CallState | undefined> {
    const e = this.byBooking(bookingId)
    if (!e) return
    await this.cancel(e.state.id)
    return e.state
  }

  /** A verified bot status webhook. */
  botStatus(botId: string, code: string, subCode: string | null) {
    const s = this.byBot(botId)
    if (!s) return
    const next = BOT_STATUS[code]
    if (!next || s.status === 'cancelled') return
    // A late "joining" never moves a call back from live or ended.
    const order = ['scheduled', 'joining', 'waiting', 'live', 'ended', 'failed']
    if (order.indexOf(next) < order.indexOf(s.status) && next !== 'failed') return
    const left = code === 'call_ended' && subCode ? LEFT_BECAUSE[subCode] : undefined
    this.update(s.id, {
      status: next,
      ...(code === 'fatal' && { error: (subCode && COULD_NOT_JOIN[subCode]) ?? `The bot could not stay in the meeting (${subCode ?? 'fatal'}).` }),
      ...(left && { error: left }),
    })
    if (next === 'waiting' || next === 'live') void this.sendLink(s.id)
    if (code === 'fatal') void this.sendFailure(s.id)
  }

  /** Tells the rep the notetaker is not on their call, with Recall's reason in plain words. */
  async sendFailure(id: string): Promise<void> {
    const e = this.calls.get(id)
    if (!e || !this.opts.notify) return
    const s = e.state
    const who = s.prospect ? ` with ${s.prospect}` : ''
    try {
      await this.opts.notify(s.rep.email, { kind: 'bot_failed', text: `Your notetaker could not join the meeting${who}. ${s.error ?? ''}`.trim(), callId: id, link: `${this.opts.publicUrl}/app/live/${id}` })
    } catch (err) {
      console.error('failure notice not sent', { callId: id, error: err instanceof Error ? err.message : String(err) })
    }
  }

  /** The rep's live-screen link, once per call, as soon as the bot is in the meeting or its waiting room. */
  async sendLink(id: string): Promise<void> {
    const e = this.calls.get(id)
    if (!e || !this.opts.notify || e.state.linkSentAt) return
    this.update(id, { linkSentAt: Date.now() })
    const s = e.state
    const who = s.prospect ? ` with ${s.prospect}` : ''
    const waiting = s.status === 'waiting' ? ' It is in the waiting room: admit it.' : ''
    try {
      await this.opts.notify(s.rep.email, { kind: 'bot_in', text: `Your notetaker is in the meeting${who}.${waiting} Live screen:`, callId: id, link: `${this.opts.publicUrl}/app/live/${id}` })
    } catch (err) {
      console.error('live-screen link not sent', { callId: id, error: err instanceof Error ? err.message : String(err) })
    }
  }

  /** recording.done: start Recall's post-meeting transcript, once per recording. */
  async recordingDone(botId: string, recordingId: string): Promise<void> {
    const s = this.byBot(botId)
    const e = s && this.calls.get(s.id)
    if (!e || !this.opts.recall) return
    if (e.recordingId === recordingId && e.transcriptId) return
    e.recordingId = recordingId
    this.update(e.state.id, { notes: { status: 'transcribing', summary: null, transcript: null, crm: null, error: null } })
    const t = await this.opts.recall.createTranscript(recordingId)
    e.transcriptId = t.id
    await this.persist(e.state.id)
  }

  /** transcript.done: summarize and write the CRM note, once per call. */
  transcriptDone(botId: string, transcriptId: string): Promise<void> {
    const s = this.byBot(botId)
    const e = s && this.calls.get(s.id)
    if (!e) return Promise.resolve()
    if (e.state.notes?.status === 'done') return Promise.resolve()
    e.finishing ??= this.finish(e, transcriptId).finally(() => {
      e.finishing = null
    })
    return e.finishing
  }

  transcriptFailed(botId: string, subCode: string | null) {
    const s = this.byBot(botId)
    if (!s) return
    this.update(s.id, { notes: { ...emptyNotes(), status: 'failed', error: `Recall could not transcribe the recording (${subCode ?? 'failed'}).` } })
  }

  private async finish(e: Entry, transcriptId: string): Promise<void> {
    const recall = this.opts.recall
    if (!recall) return
    const id = e.state.id
    e.transcriptId = transcriptId
    try {
      const t = await recall.getTranscript(transcriptId)
      const url = t.data?.download_url
      if (!url) throw new Error('The transcript has no download link yet')
      const transcript = readableTranscript(await recall.downloadTranscript(url))
      if (!transcript) throw new Error('The transcript is empty: nobody spoke while the bot recorded')
      const summary = this.opts.summarizer ? await this.opts.summarizer(e.state, transcript) : null
      let crm: Notes['crm'] = 'skipped'
      let error: string | null = null
      const contact = crmContact(e.state)
      if (this.opts.crm && summary && contact) {
        try {
          await writeMeetingNote(this.opts.crm, {
            email: contact.email,
            name: contact.name,
            title: `Meeting with ${e.state.rep.name}`,
            html: noteHtml(e.state, summary, transcript, this.opts.publicUrl),
            tag: 'Call: Held',
          })
          crm = 'written'
        } catch (err) {
          crm = 'failed'
          error = `The CRM note was not saved: ${err instanceof Error ? err.message : String(err)}`
        }
      }
      this.update(id, { notes: { status: 'done', summary, transcript, crm, error } })
      const who = e.state.prospect ? ` with ${e.state.prospect}` : ''
      await this.opts
        .notify?.(e.state.rep.email, { kind: 'notes_ready', text: `Notes from your meeting${who} are ready${crm === 'written' ? ' and saved in the CRM' : ''}.`, callId: id, link: `${this.opts.publicUrl}/app/live/${id}` })
        .catch(() => {})
    } catch (err) {
      this.update(id, { notes: { ...emptyNotes(), status: 'failed', error: err instanceof Error ? err.message : String(err) } })
    }
  }

  /** A finalized line from Recall. Shown at once; the extraction pass follows. */
  addUtterance(id: string, u: Utterance) {
    const e = this.calls.get(id)
    if (!e) return
    // Their lines are labelled REP for the model, matched by the rep's name in the meeting.
    const line = { ...u, rep: isRep(u, e.state.rep.name) }
    const live = ['scheduled', 'joining', 'waiting'].includes(e.state.status)
    const attendees = addAttendee(e.state.attendees ?? [], line, e.state.rep.email, this.opts.recordRule?.internalDomains)
    this.update(id, { transcript: [...e.state.transcript, line], status: live ? 'live' : e.state.status, ...(attendees && { attendees }) })
    if (!e.state.linkSentAt) void this.sendLink(id)
    if (e.timer) clearTimeout(e.timer)
    e.timer = setTimeout(() => {
      e.timer = null
      void this.extract(id)
    }, this.opts.debounceMs ?? 1200)
  }

  /** A speech_on / speech_off from Recall: talk time only, no extraction. */
  speech(id: string, ev: SpeechEvent) {
    const e = this.calls.get(id)
    if (!e) return
    const talk = applySpeech(e.state.talk ?? {}, ev)
    this.update(id, { talk, talkAt: Math.max(e.state.talkAt ?? 0, ev.at) })
  }

  /** Runs one pass over the lines not yet seen; if more arrive meanwhile, runs again after. */
  async extract(id: string): Promise<void> {
    const e = this.calls.get(id)
    if (!e) return
    if (e.running) {
      await e.running
      return this.extract(id)
    }
    const from = e.extractedTo
    const to = e.state.transcript.length
    if (from >= to) return
    e.running = (async () => {
      try {
        const x = await this.opts.extractor(e.state, from)
        e.extractedTo = to
        const at = e.state.transcript[to - 1]?.at ?? 0
        e.state = applyExtraction(e.state, x, at)
        this.update(id, { error: null })
      } catch (err) {
        // Keep the transcript flowing; the next line retries these lines too.
        console.error('extraction failed', err)
        this.update(id, { error: 'The co-pilot missed an update; it will catch up on the next line.' })
      } finally {
        e.running = null
      }
    })()
    await e.running
    if (e.state.transcript.length > e.extractedTo && !e.timer) return this.extract(id)
  }
}

function emptyNotes(): Notes {
  return { status: 'transcribing', summary: null, transcript: null, crm: null, error: null }
}

function token() {
  return crypto.randomBytes(24).toString('base64url')
}

export function safeEqual(a: string, b: string): boolean {
  const x = Buffer.from(a)
  const y = Buffer.from(b)
  return x.length === y.length && crypto.timingSafeEqual(new Uint8Array(x), new Uint8Array(y))
}

/** The bot's name when the rep leaves it blank: "Tylan's notetaker". */
export function defaultBotName(repName: string): string {
  const first = repName.trim().split(/\s+/)[0] || 'Sales'
  return `${first}'s notetaker`
}
