import type { RecallCalendarEvent } from './client'
import { isMeetingLink } from './platform'

export { isMeetingLink, meetingPlatform, type MeetingPlatform } from './platform'

/**
 * Calendar V2 scheduling rules: which synced events get a bot. Recall syncs the events;
 * the app decides (https://docs.recall.ai/docs/scheduling-guide). Pure functions, so the
 * opt-in rule is tested without Recall.
 */

/**
 * The opt-in rule, from CALENDAR_RECORD_RULE:
 * - external: events with a meeting link and at least one guest outside the sellers' domains
 *   that the calendar owner has not declined (the default)
 * - tagged: events whose title contains CALENDAR_RECORD_TAG ("[notetaker]" by default)
 * - off: no automatic bots; calendars only sync
 */
export type RecordRule = { kind: 'external' | 'tagged' | 'off'; tag: string; internalDomains: string[] }

export type Decision = { record: true } | { record: false; reason: SkipReason }
export type SkipReason = 'deleted' | 'cancelled' | 'past' | 'no_link' | 'declined' | 'internal_only' | 'not_tagged' | 'rule_off'

export type Guest = { email: string; name: string | null }

/** The parts of a Google Calendar or Microsoft Graph event that the rule reads. */
export type EventFacts = {
  title: string
  cancelled: boolean
  /** The calendar owner's answer: accepted, declined, tentative, needsAction, or null when unknown. */
  ownerResponse: string | null
  guests: Guest[]
}

type GoogleRaw = {
  summary?: string
  status?: string
  attendees?: { email?: string; displayName?: string; self?: boolean; responseStatus?: string; resource?: boolean }[]
}
type GraphRaw = {
  subject?: string
  isCancelled?: boolean
  responseStatus?: { response?: string }
  attendees?: { emailAddress?: { address?: string; name?: string }; type?: string }[]
}

/** Reads the provider's raw event, Google or Outlook, into the few facts the rule needs. */
export function eventFacts(event: Pick<RecallCalendarEvent, 'raw'>, ownerEmail: string | null): EventFacts {
  const owner = ownerEmail?.toLowerCase() ?? null
  const graph = (event.raw ?? {}) as GraphRaw
  if (graph.subject !== undefined || graph.isCancelled !== undefined || graph.responseStatus !== undefined) {
    const raw = graph
    const graphResponse = raw.responseStatus?.response ?? null
    return {
      title: raw.subject ?? '',
      cancelled: !!raw.isCancelled,
      ownerResponse: graphResponse === 'none' ? null : graphResponse === 'tentativelyAccepted' ? 'tentative' : graphResponse,
      guests: (raw.attendees ?? [])
        .filter((a) => a.type !== 'resource')
        .map((a) => ({ email: (a.emailAddress?.address ?? '').toLowerCase(), name: a.emailAddress?.name?.trim() || null }))
        .filter((g) => g.email && g.email !== owner),
    }
  }
  const raw = (event.raw ?? {}) as GoogleRaw
  const attendees = raw.attendees ?? []
  const self = attendees.find((a) => a.self || (owner && a.email?.toLowerCase() === owner))
  return {
    title: raw.summary ?? '',
    cancelled: raw.status === 'cancelled',
    ownerResponse: self?.responseStatus ?? null,
    guests: attendees
      .filter((a) => !a.resource && !a.self && a.email && a.email.toLowerCase() !== owner)
      .map((a) => ({ email: a.email!.toLowerCase(), name: a.displayName?.trim() || null })),
  }
}

export function externalGuests(facts: EventFacts, internalDomains: string[]): Guest[] {
  const internal = new Set(internalDomains.map((d) => d.toLowerCase()))
  return facts.guests.filter((g) => !internal.has(g.email.split('@')[1] ?? ''))
}

/** Whether this event should have a bot under the rule. */
export function decide(event: RecallCalendarEvent, ownerEmail: string | null, rule: RecordRule, now = Date.now()): Decision {
  if (rule.kind === 'off') return { record: false, reason: 'rule_off' }
  if (event.is_deleted) return { record: false, reason: 'deleted' }
  if (Date.parse(event.end_time) <= now) return { record: false, reason: 'past' }
  if (!event.meeting_url || !isMeetingLink(event.meeting_url)) return { record: false, reason: 'no_link' }
  const facts = eventFacts(event, ownerEmail)
  if (facts.cancelled) return { record: false, reason: 'cancelled' }
  if (facts.ownerResponse === 'declined') return { record: false, reason: 'declined' }
  if (rule.kind === 'tagged') return facts.title.toLowerCase().includes(rule.tag.toLowerCase()) ? { record: true } : { record: false, reason: 'not_tagged' }
  return externalGuests(facts, rule.internalDomains).length > 0 ? { record: true } : { record: false, reason: 'internal_only' }
}

/**
 * Recall's recommended "deduplicate all" key: one bot per meeting across every connected
 * calendar in the workspace. It must stay the same scheme for every event.
 */
export function deduplicationKey(event: Pick<RecallCalendarEvent, 'start_time' | 'meeting_url'>): string {
  return `${event.start_time}-${event.meeting_url}`
}

/** Same meeting, whichever path scheduled it: link without query noise or trailing slash, start to the minute. */
export function sameMeeting(a: { url: string; at: number }, b: { url: string; at: number }): boolean {
  return normalizeLink(a.url) === normalizeLink(b.url) && Math.abs(a.at - b.at) < 60_000
}

function normalizeLink(url: string): string {
  try {
    const u = new URL(url)
    // Teams puts the meeting id in the path and context in the query; Zoom and Meet carry no identity in the query.
    return `${u.hostname.toLowerCase()}${decodeURIComponent(u.pathname).replace(/\/+$/, '')}`
  } catch {
    return url.trim()
  }
}

export function ruleFromEnv(sellerEmails: string[], env: NodeJS.ProcessEnv = process.env): RecordRule {
  const kind = env.CALENDAR_RECORD_RULE === 'tagged' || env.CALENDAR_RECORD_RULE === 'off' ? env.CALENDAR_RECORD_RULE : 'external'
  const fromSellers = sellerEmails.map((e) => e.split('@')[1] ?? '').filter(Boolean)
  const extra = (env.INTERNAL_DOMAINS ?? '').split(',').map((d) => d.trim().toLowerCase()).filter(Boolean)
  return { kind, tag: env.CALENDAR_RECORD_TAG || '[notetaker]', internalDomains: [...new Set([...fromSellers, ...extra])] }
}
