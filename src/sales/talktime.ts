/**
 * Talk time from Recall's participant speech events (`participant_events.speech_on` /
 * `speech_off`). Each speaker's open turn is closed by their own speech_off, or counted
 * up to "now" while it is still open. Seconds come from Recall's relative timestamps.
 */
export type Talk = Record<string, { name: string; seconds: number; since: number | null }>

export type SpeechEvent = { participantId: number; name: string; on: boolean; at: number }

type ParticipantEvent = {
  event?: string
  data?: {
    data?: {
      participant?: { id?: number; name?: string | null }
      timestamp?: { relative?: number | null } | null
    }
    bot?: { id?: string }
  }
}

export function speechFrom(body: unknown): SpeechEvent | null {
  const ev = body as ParticipantEvent
  const on = ev?.event === 'participant_events.speech_on'
  if (!on && ev?.event !== 'participant_events.speech_off') return null
  const d = ev.data?.data
  const id = d?.participant?.id
  const at = d?.timestamp?.relative
  if (typeof id !== 'number' || typeof at !== 'number') return null
  return { participantId: id, name: d?.participant?.name?.trim() || `Speaker ${id}`, on, at }
}

/** The talk record after one event; unchanged events (a repeated on/off) return the same record. */
export function applySpeech(talk: Talk, e: SpeechEvent): Talk {
  const key = String(e.participantId)
  const cur = talk[key] ?? { name: e.name, seconds: 0, since: null }
  if (e.on) {
    if (cur.since !== null) return talk
    return { ...talk, [key]: { ...cur, name: e.name, since: e.at } }
  }
  if (cur.since === null) return talk
  return { ...talk, [key]: { ...cur, seconds: cur.seconds + Math.max(0, e.at - cur.since), since: null } }
}

/**
 * The rep's share of the talking, 0-100, with each speaker's seconds. `now` closes
 * open turns (seconds from recording start). Null until anyone has spoken.
 */
export function talkShare(talk: Talk, isRep: (name: string) => boolean, now: number) {
  const speakers = Object.values(talk).map((t) => ({
    name: t.name,
    seconds: Math.round(t.seconds + (t.since !== null ? Math.max(0, now - t.since) : 0)),
    rep: isRep(t.name),
  }))
  const total = speakers.reduce((n, s) => n + s.seconds, 0)
  if (total === 0) return null
  const rep = speakers.filter((s) => s.rep).reduce((n, s) => n + s.seconds, 0)
  return { repPercent: Math.round((rep / total) * 100), speakers: speakers.sort((a, b) => b.seconds - a.seconds) }
}
