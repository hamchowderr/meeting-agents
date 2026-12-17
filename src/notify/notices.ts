import crypto from 'node:crypto'
import { type Client, createClient } from '@libsql/client'
import type { SendDm } from './slack'

export type NoticeKind = 'bot_in' | 'bot_failed' | 'notes_ready' | 'calendar_disconnected'

/** One notice to one rep. The app is where every notice lives; Slack is an extra copy. */
export type Notice = {
  id: string
  rep: string
  kind: NoticeKind
  text: string
  callId: string | null
  link: string | null
  at: number
  readAt: number | null
}

export type Notify = (rep: string, n: { kind: NoticeKind; text: string; callId?: string | null; link?: string | null }) => Promise<void>

export interface NoticeStore {
  recent(rep: string, limit: number): Promise<Notice[]>
  save(n: Notice): Promise<void>
}

/**
 * The rep's notices. Each is kept in the app (and saved, so a restart keeps them),
 * then copied to every extra channel the rep has, such as a Slack DM when SLACK_USERS
 * maps their email. A failed extra copy never loses the notice in the app.
 */
export class Notices {
  private readonly byRep = new Map<string, Notice[]>()
  private readonly loaded = new Set<string>()

  constructor(
    private readonly opts: { store?: NoticeStore | null; channels?: { name: string; send: SendDm; has: (email: string) => boolean }[]; keep?: number } = {},
  ) {}

  readonly notify: Notify = async (rep, n) => {
    const email = rep.toLowerCase()
    const notice: Notice = { id: crypto.randomUUID(), rep: email, kind: n.kind, text: n.text, callId: n.callId ?? null, link: n.link ?? null, at: Date.now(), readAt: null }
    const list = await this.listFor(email)
    list.unshift(notice)
    list.splice(this.opts.keep ?? 100)
    await this.opts.store?.save(notice).catch((err) => console.error('notice not saved', { kind: n.kind, error: String(err) }))
    for (const ch of this.opts.channels ?? []) {
      if (!ch.has(email)) continue
      const text = n.link ? `${n.text} ${n.link}` : n.text
      await ch.send(email, text).catch((err) => console.error(`notice not copied to ${ch.name}`, { kind: n.kind, error: err instanceof Error ? err.message : String(err) }))
    }
  }

  /** Newest first. */
  async list(rep: string): Promise<Notice[]> {
    return [...(await this.listFor(rep.toLowerCase()))]
  }

  /** Marks one of the rep's own notices read; another rep's id is not found. */
  async markRead(rep: string, id: string): Promise<Notice | null> {
    const n = (await this.listFor(rep.toLowerCase())).find((x) => x.id === id)
    if (!n) return null
    if (!n.readAt) {
      n.readAt = Date.now()
      await this.opts.store?.save(n)
    }
    return n
  }

  private async listFor(email: string): Promise<Notice[]> {
    if (!this.loaded.has(email)) {
      this.loaded.add(email)
      const saved = (await this.opts.store?.recent(email, this.opts.keep ?? 100).catch(() => [])) ?? []
      const mem = this.byRep.get(email) ?? []
      const ids = new Set(mem.map((n) => n.id))
      this.byRep.set(email, [...mem, ...saved.filter((n) => !ids.has(n.id))].sort((a, b) => b.at - a.at))
    }
    return this.byRep.get(email)!
  }
}

/** Notices in the same libSQL database as calls. */
export class LibsqlNoticeStore implements NoticeStore {
  private ready: Promise<void> | null = null
  constructor(private readonly db: Client) {}

  private init(): Promise<void> {
    this.ready ??= this.db
      .batch(['create table if not exists notices (id text primary key, rep text not null, at integer not null, data text not null)', 'create index if not exists notices_rep on notices(rep, at)'], 'write')
      .then(() => undefined)
    return this.ready
  }

  async recent(rep: string, limit: number): Promise<Notice[]> {
    await this.init()
    const rs = await this.db.execute({ sql: 'select data from notices where rep = ? order by at desc limit ?', args: [rep, limit] })
    return rs.rows.map((r) => JSON.parse(String(r.data)) as Notice)
  }

  async save(n: Notice): Promise<void> {
    await this.init()
    await this.db.execute({
      sql: 'insert into notices (id, rep, at, data) values (?, ?, ?, ?) on conflict(id) do update set data = excluded.data',
      args: [n.id, n.rep, n.at, JSON.stringify(n)],
    })
  }
}

export function noticeStoreFromEnv(env: NodeJS.ProcessEnv = process.env): NoticeStore | null {
  return env.DATABASE_URL ? new LibsqlNoticeStore(createClient({ url: env.DATABASE_URL, authToken: env.DATABASE_AUTH_TOKEN || undefined })) : null
}
