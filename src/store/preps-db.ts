import { type Client, createClient } from '@libsql/client'
import type { Prep } from '../prep/preps'

export interface PrepStore {
  all(): Promise<Prep[]>
  save(prep: Prep): Promise<void>
}

/** Prep sheets in the same database as the calls. The booking id is unique, so a booking has one sheet. */
export class LibsqlPrepStore implements PrepStore {
  private ready: Promise<void> | null = null
  constructor(private readonly db: Client) {}

  private init(): Promise<void> {
    this.ready ??= this.db
      .execute('create table if not exists preps (id text primary key, booking_id text unique, seller_email text not null, data text not null, updated_at integer not null)')
      .then(() => undefined)
    return this.ready
  }

  async all(): Promise<Prep[]> {
    await this.init()
    const rs = await this.db.execute('select data from preps order by updated_at desc')
    return rs.rows.map((r) => JSON.parse(String(r.data)) as Prep)
  }

  async save(prep: Prep): Promise<void> {
    await this.init()
    await this.db.execute({
      sql: `insert into preps (id, booking_id, seller_email, data, updated_at) values (?, ?, ?, ?, ?)
            on conflict(id) do update set seller_email = excluded.seller_email, data = excluded.data, updated_at = excluded.updated_at`,
      args: [prep.id, prep.bookingId, prep.seller.email, JSON.stringify(prep), Date.now()],
    })
  }
}

export function prepStoreFromEnv(env: NodeJS.ProcessEnv = process.env): PrepStore | null {
  return env.DATABASE_URL ? new LibsqlPrepStore(createClient({ url: env.DATABASE_URL, authToken: env.DATABASE_AUTH_TOKEN || undefined })) : null
}
