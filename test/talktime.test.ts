import { describe, expect, it } from 'vitest'
import { Calls } from '../src/sales/calls'
import { copilotView, prospectView, type Extraction } from '../src/sales/state'
import { noteHtml } from '../src/sales/summary'
import { applySpeech, speechFrom, talkShare } from '../src/sales/talktime'

const ask = { question: 'q', reason: 'r', alternates: [] }
const none: Extraction = { numbers: [], goal: null, leak: null, coldQuotes: null, adminHoursPerWeek: null, moneyQuestion: null, step: 0, askNext: ask }
const speech = (on: boolean, id: number, name: string, at: number) => ({
  event: on ? 'participant_events.speech_on' : 'participant_events.speech_off',
  data: { bot: { id: 'bot_1' }, data: { participant: { id, name, is_host: id === 1 }, timestamp: { absolute: '2026-12-16T08:00:00Z', relative: at } } },
})

describe('talk time from speech events', () => {
  it('reads speech_on and speech_off, and ignores other events', () => {
    expect(speechFrom(speech(true, 2, 'Marcus Reed', 12.5))).toEqual({ participantId: 2, name: 'Marcus Reed', on: true, at: 12.5 })
    expect(speechFrom(speech(false, 2, 'Marcus Reed', 20))!.on).toBe(false)
    expect(speechFrom({ event: 'participant_events.join', data: { data: { participant: { id: 2 }, timestamp: { relative: 1 } } } })).toBeNull()
    expect(speechFrom({ event: 'participant_events.speech_on', data: { data: { participant: {}, timestamp: { relative: 1 } } } })).toBeNull()
  })

  it('adds closed turns, ignores repeats, and counts an open turn up to now', () => {
    let t = applySpeech({}, { participantId: 1, name: 'Tylan', on: true, at: 0 })
    t = applySpeech(t, { participantId: 1, name: 'Tylan', on: true, at: 5 })
    t = applySpeech(t, { participantId: 1, name: 'Tylan', on: false, at: 30 })
    t = applySpeech(t, { participantId: 1, name: 'Tylan', on: false, at: 40 })
    t = applySpeech(t, { participantId: 2, name: 'Marcus', on: true, at: 30 })
    expect(t['1']).toEqual({ name: 'Tylan', seconds: 30, since: null })
    const share = talkShare(t, (n) => n === 'Tylan', 100)!
    expect(share.speakers).toEqual([
      { name: 'Marcus', seconds: 70, rep: false },
      { name: 'Tylan', seconds: 30, rep: true },
    ])
    expect(share.repPercent).toBe(30)
    expect(talkShare({}, () => true, 10)).toBeNull()
  })

  it("shows the rep's share on the co-pilot and in the CRM note, never on the prospect's screen", async () => {
    const recall = { createBot: async () => ({ id: 'bot_1' }) }
    const calls = new Calls({ recall: recall as never, extractor: async () => none, publicUrl: 'https://sales.example', debounceMs: 0 })
    const s = await calls.start({ meetingUrl: 'https://meet.google.com/abc', joinAt: new Date(Date.now() + 3600_000), rep: { name: 'Tylan Miller', email: 'tylan@otaku.example' } })
    for (const ev of [speech(true, 1, 'Tylan Miller', 0), speech(false, 1, 'Tylan Miller', 60), speech(true, 2, 'Marcus Reed', 60), speech(false, 2, 'Marcus Reed', 240)]) calls.speech(s.id, speechFrom(ev)!)
    const state = calls.get(s.id)!
    expect(copilotView(state).talkTime).toMatchObject({ repPercent: 25 })
    expect(JSON.stringify(prospectView(state))).not.toMatch(/talk/i)
    const html = noteHtml(state, { summary: 's', goal: null, leak: null, nextStep: null, followUps: [] }, 't', 'https://sales.example')
    expect(html).toContain('Talk time:</strong> Tylan Miller 25%, guests 75%')
  })
})
