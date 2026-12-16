import { createClient } from '@libsql/client'
import { Hono } from 'hono'
import { describe, expect, it, vi } from 'vitest'
import { salesRoutes } from '../src/mastra/routes'
import { LibsqlNoticeStore, Notices } from '../src/notify/notices'
import { slackFromEnv } from '../src/notify/slack'
import { Calls } from '../src/sales/calls'

describe('notices in the app', () => {
  it('keeps every notice in the app, and copies it to Slack only for reps who have Slack', async () => {
    const send = vi.fn(async () => {})
    const notices = new Notices({ channels: [{ name: 'slack', send, has: (e) => e === 'tylan@otaku.example' }] })
    await notices.notify('Tylan@Otaku.example', { kind: 'notes_ready', text: 'Notes are ready.', callId: 'c1', link: 'https://x/app/live/c1' })
    await notices.notify('kim@agency.example', { kind: 'notes_ready', text: 'Notes are ready.' })
    expect(send).toHaveBeenCalledTimes(1)
    expect(send).toHaveBeenCalledWith('tylan@otaku.example', 'Notes are ready. https://x/app/live/c1')
    expect(await notices.list('kim@agency.example')).toHaveLength(1)
  })

  it('keeps the notice when the Slack copy fails', async () => {
    const notices = new Notices({ channels: [{ name: 'slack', send: async () => { throw new Error('channel_not_found') }, has: () => true }] })
    vi.spyOn(console, 'error').mockImplementation(() => {})
    await notices.notify('a@x.example', { kind: 'bot_in', text: 'In.' })
    expect(await notices.list('a@x.example')).toHaveLength(1)
  })

  it('survives a restart through the database, newest first', async () => {
    const store = new LibsqlNoticeStore(createClient({ url: ':memory:' }))
    const first = new Notices({ store })
    await first.notify('a@x.example', { kind: 'bot_in', text: 'one' })
    await new Promise((r) => setTimeout(r, 2))
    await first.notify('a@x.example', { kind: 'notes_ready', text: 'two' })
    const [newest] = await first.list('a@x.example')
    await first.markRead('a@x.example', newest!.id)
    const again = new Notices({ store })
    const list = await again.list('a@x.example')
    expect(list.map((n) => n.text)).toEqual(['two', 'one'])
    expect(list[0]!.readAt).not.toBeNull()
  })

  it('builds the Slack copy only from SLACK_USERS', () => {
    expect(slackFromEnv({})).toBeNull()
    const ch = slackFromEnv({ SLACK_BOT_TOKEN: 'xoxb-test', SLACK_USERS: 'a@x.example=U1' })!
    expect(ch.has('A@x.example')).toBe(true)
    expect(ch.has('b@x.example')).toBe(false)
  })

  it("serves each rep only their own notices and lets them mark one read", async () => {
    process.env.REPS = 'Tylan Miller <tylan@otakusolutions.io> admin, Sam Rep <rep@example.com>'
    process.env.SESSION_SECRET = 'test-session-secret'
    const notices = new Notices()
    const calls = new Calls({ recall: null as never, extractor: async () => ({}) as never, publicUrl: 'https://sales.example' })
    const sent: string[] = []
    const app = new Hono()
    for (const r of salesRoutes(calls, { webDist: '/nonexistent', notices, sendCode: async (_to, code) => void sent.push(code) })) app.on([r.method as string], r.path, (r as unknown as { handler: never }).handler)
    const signIn = async (email: string) => {
      await app.request('/auth/code', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email }) })
      const res = await app.request('/auth/verify', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email, code: sent.at(-1) }) })
      return { cookie: res.headers.get('set-cookie')!.split(';')[0]! }
    }
    await notices.notify('rep@example.com', { kind: 'bot_in', text: 'In.' })
    const sam = await signIn('rep@example.com')
    const tylan = await signIn('tylan@otakusolutions.io')
    expect((await app.request('/notices')).status).toBe(401)
    const mine = (await (await app.request('/notices', { headers: sam })).json()) as { unread: number; notices: { id: string }[] }
    expect(mine.unread).toBe(1)
    const id = mine.notices[0]!.id
    expect((await app.request(`/notices/${id}/read`, { method: 'POST', headers: tylan })).status).toBe(404)
    expect((await app.request(`/notices/${id}/read`, { method: 'POST', headers: sam })).status).toBe(200)
    expect(((await (await app.request('/notices', { headers: sam })).json()) as { unread: number }).unread).toBe(0)
  })
})
