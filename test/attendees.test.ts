import { describe, expect, it } from 'vitest'
import { utteranceFrom } from '../src/recall/transcript'
import { addAttendee, crmContact } from '../src/sales/calls'
import type { Utterance } from '../src/recall/transcript'

const line = (over: Partial<Utterance>): Utterance => ({ speakerId: 2, speaker: 'Marcus Reed', isHost: false, text: 'hi', at: 1, ...over })

describe('participant emails from calendar-linked bots', () => {
  it("reads the speaker's matched email from a transcript event, lower-cased", () => {
    const ev = { event: 'transcript.data', data: { bot: { id: 'b' }, data: { words: [{ text: 'Hello' }], participant: { id: 2, name: 'Marcus', email: ' Marcus@Ridge.Example ' } } } }
    expect(utteranceFrom(ev)!.utterance.email).toBe('marcus@ridge.example')
    const unmatched = { event: 'transcript.data', data: { data: { words: [{ text: 'Hi' }], participant: { id: 3, name: 'Guest', email: null } } } }
    expect(utteranceFrom(unmatched)!.utterance.email).toBeNull()
  })

  it('adds each guest once, and never the rep, a colleague or an unmatched speaker', () => {
    const one = addAttendee([], line({ email: 'marcus@ridge.example' }), 'sam@otaku.example')!
    expect(one).toEqual([{ name: 'Marcus Reed', email: 'marcus@ridge.example' }])
    expect(addAttendee(one, line({ email: 'marcus@ridge.example' }), 'sam@otaku.example')).toBeNull()
    expect(addAttendee([], line({ email: 'sam@otaku.example' }), 'Sam@Otaku.example')).toBeNull()
    expect(addAttendee([], line({ email: 'kim@otaku.example' }), 'sam@otaku.example', ['otaku.example'])).toBeNull()
    expect(addAttendee([], line({ email: 'x@y.example', rep: true }), 'sam@otaku.example')).toBeNull()
    expect(addAttendee([], line({ email: null }), 'sam@otaku.example')).toBeNull()
  })

  it('picks the CRM contact: invitee who spoke, else first matched guest, else the invitee', () => {
    const marcus = { name: 'Marcus Reed', email: 'marcus@ridge.example' }
    expect(crmContact({ prospect: 'Owner', prospectEmail: 'owner@ridge.example', attendees: [] })).toEqual({ email: 'owner@ridge.example', name: 'Owner' })
    expect(crmContact({ prospect: 'Owner', prospectEmail: 'owner@ridge.example', attendees: [marcus] })).toEqual({ email: 'marcus@ridge.example', name: 'Marcus Reed' })
    expect(crmContact({ prospect: 'Marcus', prospectEmail: 'marcus@ridge.example', attendees: [{ name: 'Al', email: 'al@ridge.example' }, marcus] })).toEqual({ email: 'marcus@ridge.example', name: 'Marcus' })
    expect(crmContact({ prospect: null, prospectEmail: null, attendees: [marcus] })).toEqual({ email: 'marcus@ridge.example', name: 'Marcus Reed' })
    expect(crmContact({ prospect: null, prospectEmail: null })).toBeNull()
  })
})
