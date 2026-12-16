/**
 * A small Recall.ai client: the bot, recording, transcript and Calendar V2 calls the meeting
 * agents use. Recall publishes no server SDK for Node; its onboarding guide asks for a small
 * client like this one. Bots use the v1 API with the v1.11 schema (`recording_config`);
 * calendars use the separate Calendar V2 API under /api/v2.
 * Docs: https://docs.recall.ai/reference/bot_create, https://docs.recall.ai/docs/calendar-v2-integration-guide
 */
export type RecallRegion = 'us-west-2' | 'us-east-1' | 'eu-central-1' | 'ap-northeast-1'

export type CreateBotInput = {
  meetingUrl: string
  botName: string
  /** When the bot joins. More than 10 minutes ahead makes a scheduled bot, which is never late. */
  joinAt: Date
  /** Where Recall posts finalized utterances (transcript.data). */
  transcriptWebhookUrl: string
  /** A page the bot shows as its camera, 1280x720. */
  cameraPageUrl?: string
  /** Posted to the meeting chat when the bot joins. */
  joinMessage?: string
  metadata?: Record<string, string>
}

export type RecallBot = {
  id: string
  join_at?: string | null
  status_changes?: { code: string; created_at: string }[]
  recordings?: { id: string; media_shortcuts?: { transcript?: { id: string; data?: { download_url?: string } } | null } }[]
}

/** A Calendar V2 calendar: one connected Google or Outlook mailbox. */
export type RecallCalendar = {
  id: string
  platform: 'google_calendar' | 'microsoft_outlook'
  platform_email: string | null
  status: string
  status_changes?: { status: string; sub_code?: string | null; created_at: string }[]
}

/** A Calendar V2 event. `raw` is the provider's own event (Google Calendar or Microsoft Graph). */
export type RecallCalendarEvent = {
  id: string
  calendar_id: string
  start_time: string
  end_time: string
  meeting_url: string | null
  meeting_platform: string | null
  ical_uid: string
  is_deleted: boolean
  updated_at: string
  raw: unknown
  bots: { bot_id: string; start_time: string; deduplication_key: string; meeting_url: string }[]
}

type Page<T> = { next: string | null; results: T[] }

export type RecallTranscript = { id: string; data?: { download_url?: string | null }; status?: { code?: string } }

/** One speaker turn in a downloaded transcript (JSON transcript download schema). */
export type TranscriptPart = {
  participant?: { id?: number; name?: string | null; is_host?: boolean | null }
  words?: { text?: string; start_timestamp?: { relative?: number | null } | null }[]
}

export class RecallError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly body: unknown,
  ) {
    super(message)
  }
}

type Sleep = (ms: number) => Promise<void>

export class RecallClient {
  /** https://<region>.recall.ai: v1 bot paths and v2 calendar paths hang off it. */
  readonly host: string
  constructor(
    private readonly apiKey: string,
    region: RecallRegion = 'us-west-2',
    private readonly fetchImpl: typeof fetch = fetch,
    private readonly sleep: Sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
  ) {
    this.host = `https://${region}.recall.ai`
  }

  /** The v1 base, for callers that log or test request URLs. */
  get base(): string {
    return `${this.host}/api/v1`
  }

  /**
   * One API call. `path` is under /api/v1 unless it starts with /api/ (Calendar V2) or is a
   * full Recall URL (a page's `next` link). 429 waits for Retry-After; 503 and 507 (ad-hoc
   * bot pool empty) back off with jitter; 409 is retried only where Recall documents it
   * (parallel calendar-event bot changes). Other errors throw at once. Bot creation is
   * retried only on those answers, where Recall created nothing.
   */
  private async call<T>(method: string, path: string, body?: unknown, attempts = 4, retry409 = false): Promise<T> {
    const absolute = /^https?:\/\//i.test(path)
    if (absolute && !path.startsWith(`${this.host}/`)) throw new Error('Refusing a Recall request outside the configured region')
    const url = absolute ? path : path.startsWith('/api/') ? `${this.host}${path}` : `${this.base}${path}`
    for (let attempt = 1; ; attempt++) {
      const res = await this.fetchImpl(url, {
        method,
        headers: { Authorization: this.apiKey, accept: 'application/json', 'content-type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      })
      const text = await res.text()
      const json = text ? safeJson(text) : null
      if (res.ok) return json as T
      const retryable = res.status === 429 || res.status === 503 || res.status === 507 || (retry409 && res.status === 409)
      if (!retryable || attempt >= attempts) throw new RecallError(`Recall ${method} ${path} failed (${res.status})`, res.status, json ?? text)
      const after = Number(res.headers.get('retry-after'))
      const base = res.status === 507 ? 30_000 : 1000 * 2 ** (attempt - 1)
      await this.sleep(Number.isFinite(after) && after > 0 ? after * 1000 : base + Math.random() * 500)
    }
  }

  /** Schedules (or, under 10 minutes out, sends) a bot with low-latency streaming transcription. */
  createBot(input: CreateBotInput): Promise<RecallBot> {
    return this.call('POST', '/bot/', createBotBody(input))
  }

  getBot(botId: string): Promise<RecallBot> {
    return this.call('GET', `/bot/${botId}/`)
  }

  /** Removes a scheduled bot that has not started joining. */
  deleteBot(botId: string): Promise<unknown> {
    return this.call('DELETE', `/bot/${botId}/`)
  }

  leaveCall(botId: string): Promise<unknown> {
    return this.call('POST', `/bot/${botId}/leave_call/`)
  }

  startCameraPage(botId: string, url: string): Promise<unknown> {
    return this.call('POST', `/bot/${botId}/output_media/`, { camera: { kind: 'webpage', config: { url } } })
  }

  stopCameraPage(botId: string): Promise<unknown> {
    return this.call('DELETE', `/bot/${botId}/output_media/`, { camera: true })
  }

  /** Post-meeting transcript of a finished recording, by Recall.ai Transcription. */
  createTranscript(recordingId: string): Promise<RecallTranscript> {
    return this.call('POST', `/recording/${recordingId}/create_transcript/`, {
      provider: { recallai_async: { language_code: 'auto' } },
      diarization: { use_separate_streams_when_available: true },
    })
  }

  getTranscript(transcriptId: string): Promise<RecallTranscript> {
    return this.call('GET', `/transcript/${transcriptId}/`)
  }

  /** Calendar V2: one connected calendar (status, platform_email). */
  getCalendar(calendarId: string): Promise<RecallCalendar> {
    return this.call('GET', `/api/v2/calendars/${encodeURIComponent(calendarId)}/`)
  }

  /**
   * Calendar V2: every event changed since `updatedSince` (the `last_updated_ts` of a
   * calendar.sync_events webhook), following each page's `next` link unchanged.
   */
  async listCalendarEvents(calendarId: string, updatedSince?: string): Promise<RecallCalendarEvent[]> {
    const q = new URLSearchParams({ calendar_id: calendarId, ...(updatedSince && { updated_at__gte: updatedSince }) })
    const out: RecallCalendarEvent[] = []
    let next: string | null = `/api/v2/calendar-events/?${q}`
    while (next) {
      const page: Page<RecallCalendarEvent> = await this.call('GET', next)
      out.push(...page.results)
      next = page.next
    }
    return out
  }

  /**
   * Calendar V2: schedules (or reschedules) the bot for an event. Recall fills meeting_url
   * and join_at from the event; one deduplication key shares one bot across calendars.
   * The full bot config goes every time: this endpoint has no partial update.
   */
  scheduleCalendarEventBot(eventId: string, deduplicationKey: string, botConfig: Record<string, unknown>): Promise<RecallCalendarEvent> {
    return this.call('POST', `/api/v2/calendar-events/${encodeURIComponent(eventId)}/bot/`, { deduplication_key: deduplicationKey, bot_config: botConfig }, 4, true)
  }

  /** Calendar V2: unlinks the event's bot; Recall deletes the bot once no event links it. */
  deleteCalendarEventBot(eventId: string): Promise<RecallCalendarEvent> {
    return this.call('DELETE', `/api/v2/calendar-events/${encodeURIComponent(eventId)}/bot/`, undefined, 4, true)
  }

  /** The transcript JSON behind a transcript's download_url (a signed URL, no API key). */
  async downloadTranscript(url: string): Promise<TranscriptPart[]> {
    const res = await this.fetchImpl(url)
    if (!res.ok) throw new RecallError(`Transcript download failed (${res.status})`, res.status, null)
    return (await res.json()) as TranscriptPart[]
  }
}

/** Sent to the call's hook as they happen: finished lines, and who starts and stops talking. */
export const REALTIME_EVENTS = ['transcript.data', 'participant_events.speech_on', 'participant_events.speech_off'] as const

/** Other notetakers' names: when only these remain, the bot leaves. Case-insensitive substrings. */
export const NOTETAKER_NAMES = ['notetaker', 'recorder', 'assistant', 'copilot', 'otter', 'fireflies', 'fathom', 'read.ai', 'tl;dv', 'grain', 'fellow', 'gong', 'chorus', 'avoma', 'meetgeek', 'krisp', 'bot']

/**
 * When the bot leaves on its own (seconds). A sales call that nobody joins, or that only
 * other notetakers are left in, stops costing bot time within minutes instead of Recall's
 * 20-60 minute defaults. Teams ends any waiting room at 30 minutes on its side.
 */
export const AUTOMATIC_LEAVE = {
  waiting_room_timeout: 600,
  noone_joined_timeout: 600,
  everyone_left_timeout: { timeout: 30, activate_after: null },
  silence_detection: { timeout: 600, activate_after: 1200 },
  bot_detection: {
    using_participant_names: { matches: NOTETAKER_NAMES, activate_after: 300, timeout: 30 },
    using_participant_events: { activate_after: 900, timeout: 120 },
  },
} as const

export function createBotBody(input: CreateBotInput) {
  return {
    meeting_url: input.meetingUrl,
    bot_name: input.botName,
    join_at: input.joinAt.toISOString(),
    metadata: input.metadata ?? {},
    automatic_leave: AUTOMATIC_LEAVE,
    ...(input.joinMessage && { chat: { on_bot_join: { send_to: 'everyone', message: input.joinMessage, pin: true } } }),
    recording_config: {
      transcript: {
        // prioritize_accuracy delays transcripts by minutes; low latency is 1-3 s.
        provider: { recallai_streaming: { mode: 'prioritize_low_latency', language_code: 'en' } },
      },
      realtime_endpoints: [{ type: 'webhook', url: input.transcriptWebhookUrl, events: [...REALTIME_EVENTS] }],
    },
    ...(input.cameraPageUrl && {
      output_media: { camera: { kind: 'webpage', config: { url: input.cameraPageUrl } } },
      // A webpage camera needs the bigger machine to render smoothly.
      variant: { zoom: 'web_4_core', google_meet: 'web_4_core', microsoft_teams: 'web_4_core' },
    }),
  }
}

/** "Name: words" lines from a downloaded transcript. */
export function readableTranscript(parts: TranscriptPart[]): string {
  return parts
    .map((p) => {
      const text = (p.words ?? [])
        .map((w) => w.text ?? '')
        .join(' ')
        .replace(/\s+([,.!?;:])/g, '$1')
        .replace(/\s+/g, ' ')
        .trim()
      return text ? `${p.participant?.name?.trim() || `Speaker ${p.participant?.id ?? '?'}`}: ${text}` : ''
    })
    .filter(Boolean)
    .join('\n')
}

function safeJson(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    return null
  }
}

/** The server's Recall client, from RECALL_API_KEY and RECALL_REGION. Null without a key. */
export function recallFromEnv(env: NodeJS.ProcessEnv = process.env): RecallClient | null {
  const key = env.RECALL_API_KEY
  if (!key) return null
  return new RecallClient(key, (env.RECALL_REGION as RecallRegion) || 'us-west-2')
}
