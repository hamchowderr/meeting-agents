import { createClient } from '@libsql/client'
import { Hono } from 'hono'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { repForMailbox } from '../src/auth/reps'
import { salesRoutes } from '../src/mastra/routes'
import { type RecordRule, decide, deduplicationKey, eventFacts, meetingPlatform, ruleFromEnv } from '../src/recall/calendar'
import { RecallClient, type RecallCalendarEvent } from '../src/recall/client'
import { signForTest } from '../src/recall/verify'
import { Notices } from '../src/notify/notices'
import { Calls } from '../src/sales/calls'
import type { Extraction } from '../src/sales/state'
import { LibsqlCallStore } from '../src/store/calls-db'

const WHSEC = 'whsec_' + Buffer.from('endpoint-secret-bytes-0123456789ab').toString('base64')
const ask = { question: 'q', reason: 'r', alternates: [] }
const none: Extraction = { numbers: [], goal: null, leak: null, coldQuotes: null, adminHoursPerWeek: null, moneyQuestion: null, step: 0, askNext: ask }
const OWNER = 'tylan@otakusolutions.io'
const RULE: RecordRule = { kind: 'external', tag: '[notetaker]', internalDomains: ['otakusolutions.io'] }
const hours = (h: number) => new Date(Date.now() + h * 3600_000).toISOString()

/** A Google Calendar event as Recall syncs it. */
function gEvent(over: Partial<RecallCalendarEvent> & { attendees?: { email: string; displayName?: string; self?: boolean; responseStatus?: string }[]; summary?: string; status?: string } = {}): RecallCalendarEvent {
  const { attendees, summary, status, ...rest } = over
  return {
    id: 'ev_1',
    calendar_id: 'cal_1',
    start_time: hours(2),
    end_time: hours(3),
    meeting_url: 'https://meet.google.com/abc-defg-hij',
    meeting_platform: 'google_meet',
    ical_uid: 'uid_1',
    is_deleted: false,
    updated_at: new Date().toISOString(),
    bots: [],
    raw: {
      summary: summary ?? 'Intro call',
      status: status ?? 'confirmed',
      attendees: attendees ?? [
        { email: OWNER, self: true, responseStatus: 'accepted' },
        { email: 'marcus@ridge.example', displayName: 'Marcus Reed', responseStatus: 'accepted' },
      ],
    },
    ...rest,
  }
}

describe('the calendar opt-in rule', () => {
  it('records a future external meeting with a link', () => {
    expect(decide(gEvent(), OWNER, RULE)).toEqual({ record: true })
  })
  it('skips past, deleted, cancelled, link-free, declined and internal-only events', () => {
    expect(decide(gEvent({ start_time: hours(-3), end_time: hours(-2) }), OWNER, RULE)).toEqual({ record: false, reason: 'past' })
    expect(decide(gEvent({ is_deleted: true }), OWNER, RULE)).toEqual({ record: false, reason: 'deleted' })
    expect(decide(gEvent({ status: 'cancelled' }), OWNER, RULE)).toEqual({ record: false, reason: 'cancelled' })
    expect(decide(gEvent({ meeting_url: null }), OWNER, RULE)).toEqual({ record: false, reason: 'no_link' })
    expect(decide(gEvent({ meeting_url: 'https://example.com/room' }), OWNER, RULE)).toEqual({ record: false, reason: 'no_link' })
    const declined = gEvent({ attendees: [{ email: OWNER, self: true, responseStatus: 'declined' }, { email: 'marcus@ridge.example' }] })
    expect(decide(declined, OWNER, RULE)).toEqual({ record: false, reason: 'declined' })
    const internal = gEvent({ attendees: [{ email: OWNER, self: true }, { email: 'sam@otakusolutions.io' }] })
    expect(decide(internal, OWNER, RULE)).toEqual({ record: false, reason: 'internal_only' })
  })
  it('follows the tagged and off rules', () => {
    const tagged: RecordRule = { ...RULE, kind: 'tagged' }
    expect(decide(gEvent(), OWNER, tagged)).toEqual({ record: false, reason: 'not_tagged' })
    expect(decide(gEvent({ summary: 'Intro [Notetaker]' }), OWNER, tagged)).toEqual({ record: true })
    expect(decide(gEvent(), OWNER, { ...RULE, kind: 'off' })).toEqual({ record: false, reason: 'rule_off' })
  })
  it('reads Outlook events and Teams links', () => {
    const outlook = gEvent({
      meeting_url: 'https://teams.microsoft.com/l/meetup-join/19%3ameeting_abc%40thread.v2/0?context=x',
      raw: { subject: 'Discovery', isCancelled: false, responseStatus: { response: 'organizer' }, attendees: [{ emailAddress: { address: 'Ana@Client.example', name: 'Ana Ruiz' }, type: 'required' }, { emailAddress: { address: 'room@otakusolutions.io' }, type: 'resource' }] },
    })
    expect(eventFacts(outlook, OWNER)).toEqual({ title: 'Discovery', cancelled: false, ownerResponse: 'organizer', guests: [{ email: 'ana@client.example', name: 'Ana Ruiz' }] })
    expect(decide(outlook, OWNER, RULE)).toEqual({ record: true })
    expect(meetingPlatform('https://teams.live.com/meet/9387?p=abc')).toBe('microsoft_teams')
    expect(meetingPlatform('https://us02web.zoom.us/j/123')).toBe('zoom')
    expect(meetingPlatform('not a link')).toBeNull()
  })
  it("uses Recall's deduplicate-all key and the reps' domains", () => {
    expect(deduplicationKey({ start_time: '2026-12-20T17:00:00Z', meeting_url: 'https://meet.google.com/abc' })).toBe('2026-12-20T17:00:00Z-https://meet.google.com/abc')
    expect(ruleFromEnv(['tylan@otakusolutions.io'], { INTERNAL_DOMAINS: 'Otaku.dev' })).toEqual({ kind: 'external', tag: '[notetaker]', internalDomains: ['otakusolutions.io', 'otaku.dev'] })
    expect(ruleFromEnv([], { CALENDAR_RECORD_RULE: 'off' }).kind).toBe('off')
  })
  it('maps a calendar mailbox to its rep', () => {
    const reps = [{ name: 'Tylan Miller', email: OWNER, admin: true }]
    expect(repForMailbox('TYLAN@otakusolutions.io', reps, '')?.name).toBe('Tylan Miller')
    expect(repForMailbox('admin@otakusolutions.io', reps, 'admin@otakusolutions.io=tylan@otakusolutions.io')?.email).toBe(OWNER)
    expect(repForMailbox('someone@else.example', reps, '')).toBeUndefined()
  })
})

function fakeRecall(events: () => RecallCalendarEvent[]) {
  let n = 0
  return {
    createBot: vi.fn(async (_input: unknown) => ({ id: `bot_${++n}` })),
    deleteBot: vi.fn(async () => ({})),
    leaveCall: vi.fn(async () => ({})),
    getCalendar: vi.fn(async (id: string) => ({ id, platform: 'google_calendar', platform_email: OWNER, status: 'connected' })),
    listCalendarEvents: vi.fn(async (_cal: string, _since?: string) => events()),
    scheduleCalendarEventBot: vi.fn(async (eventId: string, key: string, _config: Record<string, unknown>) => {
      const ev = events().find((e) => e.id === eventId)!
      return { ...ev, bots: [{ bot_id: `cal_bot_${++n}`, start_time: ev.start_time, deduplication_key: key, meeting_url: ev.meeting_url! }] }
    }),
    deleteCalendarEventBot: vi.fn(async (eventId: string) => ({ ...events().find((e) => e.id === eventId)!, bots: [] })),
  }
}

function signed(body: unknown, id = `msg_${Math.random()}`) {
  const raw = JSON.stringify(body)
  const ts = String(Math.floor(Date.now() / 1000))
  return { method: 'POST', body: raw, headers: { 'webhook-id': id, 'webhook-timestamp': ts, 'webhook-signature': signForTest(WHSEC, id, ts, raw) } }
}

describe('calendar scheduling through the webhook', () => {
  let app: Hono
  let calls: Calls
  let recall: ReturnType<typeof fakeRecall>
  let store: LibsqlCallStore
  let events: RecallCalendarEvent[]
  const dm = vi.fn(async (_to: string, _text: string) => {})

  beforeEach(() => {
    process.env.REPS = 'Tylan Miller <tylan@otakusolutions.io> admin, Sam Rep <rep@example.com>'
    process.env.BOOKINGS_SECRET = 'hook'
    process.env.RECALL_WEBHOOK_VERIFICATION_SECRET = WHSEC
    events = [
      gEvent(),
      gEvent({ id: 'ev_past', start_time: hours(-3), end_time: hours(-2) }),
      gEvent({ id: 'ev_internal', attendees: [{ email: OWNER, self: true }, { email: 'sam@otakusolutions.io' }] }),
      gEvent({ id: 'ev_nolink', meeting_url: null }),
      gEvent({ id: 'ev_deleted', is_deleted: true }),
    ]
    recall = fakeRecall(() => events)
    dm.mockClear()
    store = new LibsqlCallStore(createClient({ url: ':memory:' }))
    calls = new Calls({
      recall: recall as never,
      extractor: async () => none,
      store,
      notify: new Notices({ channels: [{ name: 'slack', send: dm, has: () => true }] }).notify,
      publicUrl: 'https://notes.example',
      debounceMs: 0,
      repForMailbox: (m) => repForMailbox(m, [{ name: 'Tylan Miller', email: OWNER, admin: true }], ''),
      recordRule: RULE,
    })
    app = new Hono()
    for (const r of salesRoutes(calls, { webDist: '/nonexistent', sendCode: async () => {} })) app.on([r.method as string], r.path, (r as unknown as { handler: never }).handler)
  })

  const sync = (since = '2026-12-16T00:00:00Z') => calls.syncCalendar('cal_1', since)

  it('schedules only eligible events, with the full bot config and the dedup key', async () => {
    const r = await sync()
    expect(r).toMatchObject({ scheduled: 1, removed: 0, skipped: { past: 1, internal_only: 1, no_link: 1, deleted: 1 } })
    expect(recall.listCalendarEvents).toHaveBeenCalledWith('cal_1', '2026-12-16T00:00:00Z')
    const [eventId, key, config] = recall.scheduleCalendarEventBot.mock.calls[0]!
    expect(eventId).toBe('ev_1')
    expect(key).toBe(deduplicationKey(events[0]!))
    expect(config).not.toHaveProperty('meeting_url')
    expect(config).not.toHaveProperty('join_at')
    expect(config).toMatchObject({ bot_name: "Tylan's notetaker", recording_config: { transcript: { provider: { recallai_streaming: { mode: 'prioritize_low_latency' } } } }, metadata: { source: 'calendar', calendarEventId: 'ev_1', rep: OWNER } })
    expect(config).toHaveProperty('automatic_leave.waiting_room_timeout', 600)
    const call = calls.list()[0]!
    expect(call).toMatchObject({ source: 'calendar', status: 'scheduled', botId: 'cal_bot_1', prospect: 'Marcus Reed', prospectEmail: 'marcus@ridge.example', calendarEventId: 'ev_1' })
    expect((config as { recording_config: { realtime_endpoints: { url: string }[] } }).recording_config.realtime_endpoints[0]!.url).toContain(`/recall/transcript/${call.id}?s=`)
    // The intent and the bot id are saved.
    expect((await store.all())[0]!.state).toMatchObject({ id: call.id, botId: 'cal_bot_1' })
  })

  it('leaves an unchanged event alone, reschedules a moved one and removes one that stops qualifying', async () => {
    await sync()
    await sync()
    expect(recall.scheduleCalendarEventBot).toHaveBeenCalledTimes(1)
    events[0] = gEvent({ start_time: hours(5), end_time: hours(6) })
    await sync()
    expect(recall.scheduleCalendarEventBot).toHaveBeenCalledTimes(2)
    expect(calls.list()).toHaveLength(1)
    expect(calls.list()[0]!.joinAt).toBe(Date.parse(events[0].start_time))
    events[0] = gEvent({ start_time: events[0].start_time, end_time: events[0].end_time, attendees: [{ email: OWNER, self: true, responseStatus: 'declined' }, { email: 'marcus@ridge.example' }] })
    const r = await sync()
    expect(r.removed).toBe(1)
    expect(recall.deleteCalendarEventBot).toHaveBeenCalledWith('ev_1')
    expect(calls.list()[0]!.status).toBe('cancelled')
  })

  it('keeps a meeting the rep switched off', async () => {
    await sync()
    const call = calls.list()[0]!
    await calls.optOut(call.id)
    expect(recall.deleteCalendarEventBot).toHaveBeenCalledWith('ev_1')
    expect(calls.get(call.id)).toMatchObject({ status: 'cancelled', optedOut: true })
    const r = await sync()
    expect(r.skipped.opted_out).toBe(1)
    expect(recall.scheduleCalendarEventBot).toHaveBeenCalledTimes(1)
  })

  it('never sends two bots when a booking and the calendar both hold the meeting', async () => {
    // Booking first: the calendar event links to it.
    const booked = await calls.start({ meetingUrl: 'https://meet.google.com/abc-defg-hij/', joinAt: new Date(events[0]!.start_time), bookingId: 'b1', rep: { name: 'Tylan Miller', email: OWNER } })
    const r = await sync()
    expect(r.linked).toBe(1)
    expect(recall.scheduleCalendarEventBot).not.toHaveBeenCalled()
    expect(calls.get(booked.id)!.calendarEventId).toBe('ev_1')
  })

  it('attaches a later booking to the call the calendar already scheduled', async () => {
    await sync()
    const fromCal = calls.list()[0]!
    const res = await app.request('/bookings', {
      method: 'POST',
      headers: { 'x-hook-secret': 'hook', 'content-type': 'application/json' },
      body: JSON.stringify({ bookingId: 77, status: 'scheduled', rep: 'tylan', prospectName: 'Marcus Reed', prospectEmail: 'marcus@ridge.example', startAt: events[0]!.start_time, meetingUrl: events[0]!.meeting_url }),
    })
    expect(res.status).toBe(201)
    expect(recall.createBot).not.toHaveBeenCalled()
    expect(calls.get(fromCal.id)).toMatchObject({ bookingId: '77', status: 'scheduled' })
  })

  it('ignores calendars of people who are not reps', async () => {
    recall.getCalendar.mockResolvedValueOnce({ id: 'cal_1', platform: 'google_calendar', platform_email: 'stranger@else.example', status: 'connected' })
    const r = await sync()
    expect(r.skipped.not_a_rep).toBe(1)
    expect(recall.listCalendarEvents).not.toHaveBeenCalled()
  })

  it('runs calendar.sync_events and calendar.update from the verified dashboard webhook', async () => {
    expect((await app.request('/recall/webhook', { method: 'POST', body: JSON.stringify({ event: 'calendar.sync_events', data: { calendar_id: 'cal_1' } }) })).status).toBe(401)
    const res = await app.request('/recall/webhook', signed({ event: 'calendar.sync_events', data: { calendar_id: 'cal_1', last_updated_ts: '2026-12-16T01:02:03Z' } }))
    expect(res.status).toBe(200)
    await vi.waitFor(() => expect(recall.scheduleCalendarEventBot).toHaveBeenCalledTimes(1))
    expect(recall.listCalendarEvents).toHaveBeenCalledWith('cal_1', '2026-12-16T01:02:03Z')

    recall.getCalendar.mockResolvedValueOnce({ id: 'cal_1', platform: 'google_calendar', platform_email: OWNER, status: 'disconnected' })
    await app.request('/recall/webhook', signed({ event: 'calendar.update', data: { calendar_id: 'cal_1' } }))
    await vi.waitFor(() => expect(dm).toHaveBeenCalledTimes(1))
    expect(dm.mock.calls[0]![0]).toBe(OWNER)
    expect(calls.calendarsOf(OWNER)[0]!.status).toBe('disconnected')
  })
})

describe('the calendar OAuth callback', () => {
  const app = new Hono()
  const calls = new Calls({ recall: null, extractor: async () => none, publicUrl: 'https://notes.example' })
  for (const r of salesRoutes(calls, { webDist: '/nonexistent', sendCode: async () => {} })) app.on([r.method as string], r.path, (r as unknown as { handler: never }).handler)

  it("forwards only state and code (or error, or Recall's probe) to Recall's regional callback", async () => {
    const res = await app.request('/calendar/oauth/callback?state=s1&code=c1&scope=calendar&authuser=0')
    expect(res.status).toBe(302)
    const to = new URL(res.headers.get('location')!)
    expect(`${to.origin}${to.pathname}`).toBe('https://us-west-2.recall.ai/api/internal/calendar-integration/setup/oauth-callback/')
    expect([...to.searchParams.keys()].sort()).toEqual(['code', 'state'])
    expect(res.headers.get('cache-control')).toBe('no-store')
    const probe = await app.request('/calendar/oauth/callback?state=s1&recall_calendar_setup_probe=1')
    expect(new URL(probe.headers.get('location')!).searchParams.get('recall_calendar_setup_probe')).toBe('1')
    const denied = await app.request('/calendar/oauth/callback?state=s1&error=access_denied')
    expect(new URL(denied.headers.get('location')!).searchParams.get('error')).toBe('access_denied')
  })
  it('rejects a callback without state or with both code and error', async () => {
    expect((await app.request('/calendar/oauth/callback?code=c1')).status).toBe(400)
    expect((await app.request('/calendar/oauth/callback?state=s&code=c&error=e')).status).toBe(400)
  })
})

describe('Calendar V2 client calls', () => {
  it('lists every page of changed events and stays in its region', async () => {
    const seen: string[] = []
    const fake = (async (url: string) => {
      seen.push(url)
      const page = url.includes('cursor=2')
        ? { next: null, results: [{ id: 'ev_2' }] }
        : { next: 'https://us-west-2.recall.ai/api/v2/calendar-events/?calendar_id=cal_1&cursor=2', results: [{ id: 'ev_1' }] }
      return new Response(JSON.stringify(page), { status: 200 })
    }) as unknown as typeof fetch
    const client = new RecallClient('k', 'us-west-2', fake, async () => {})
    const evs = await client.listCalendarEvents('cal_1', '2026-12-16T00:00:00Z')
    expect(evs.map((e) => e.id)).toEqual(['ev_1', 'ev_2'])
    expect(seen[0]).toBe('https://us-west-2.recall.ai/api/v2/calendar-events/?calendar_id=cal_1&updated_at__gte=2026-12-16T00%3A00%3A00Z')
    expect(seen[1]).toContain('cursor=2')
  })
  it('retries a 409 on calendar-event bot changes, as Recall documents', async () => {
    let n = 0
    const fake = (async () => (++n === 1 ? new Response('{}', { status: 409 }) : new Response(JSON.stringify({ id: 'ev_1', bots: [] }), { status: 200 }))) as unknown as typeof fetch
    const client = new RecallClient('k', 'us-west-2', fake, async () => {})
    await client.scheduleCalendarEventBot('ev_1', 'key', { bot_name: 'b' })
    expect(n).toBe(2)
  })
  it('refuses a pagination link to another host', async () => {
    const fake = (async () => new Response(JSON.stringify({ next: 'https://evil.example/x', results: [] }), { status: 200 })) as unknown as typeof fetch
    await expect(new RecallClient('k', 'us-west-2', fake).listCalendarEvents('cal_1')).rejects.toThrow('outside the configured region')
  })
})
