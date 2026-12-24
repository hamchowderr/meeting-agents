import { createHonoServer } from '@mastra/deployer/server'
import { describe, expect, it } from 'vitest'
import { mastra } from '../src/mastra/index'
import { inDevelopment } from '../src/mastra/own-routes'

/** The real server app (Hono) of src/mastra/index.ts, answered in process: no port is opened. */
const app = () => createHonoServer(mastra, { tools: {} })
const url = (path: string) => `http://localhost:4111${path}`

describe('the server', () => {
  it("serves nothing but the app's own routes", async () => {
    const hono = await app()
    const own = new Set((mastra.getServer()?.apiRoutes ?? []).map((r) => r.path))
    // Mastra lets no middleware refuse its own sign-in endpoints; with no sign-in set up they hold nothing.
    const others = hono.routes.filter((r) => r.path.startsWith('/') && r.path !== '/*' && !own.has(r.path) && !r.path.startsWith('/api/auth/'))
    // Mastra registers its agents, workflow runs, memory and logs; were none found, this test would check nothing.
    expect(others.filter((r) => r.path.startsWith('/api/')).length).toBeGreaterThan(50)
    const open: string[] = []
    for (const { method, path } of others) {
      const res = await hono.request(url(path.replace(/:[^/]+/g, 'x').replace(/\*/g, 'x')), { method: method === 'ALL' ? 'GET' : method })
      if (res.status !== 404) open.push(`${method} ${path} ${res.status}`)
    }
    expect(open).toEqual([])
  })

  it('still answers its own routes', async () => {
    const hono = await app()
    expect((await hono.request(url('/health'))).status).toBe(200)
    expect((await hono.request(url('/calls'))).status).toBe(401)
    expect((await hono.request(url('/'))).headers.get('location')).toBe('/app/')
  })

  it('opens the rest only under mastra dev', () => {
    expect(inDevelopment({ MASTRA_DEV: 'true' })).toBe(true)
    expect(inDevelopment({ MASTRA_DEV: 'true', NODE_ENV: 'production' })).toBe(false)
    expect(inDevelopment({})).toBe(false)
  })
})
