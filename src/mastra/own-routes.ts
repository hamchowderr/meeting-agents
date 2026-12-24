import type { ApiRoute, Middleware } from '@mastra/core/server'

/**
 * Answers 404 to every address that is not under one of the app's own routes.
 * Mastra serves its agents, workflow runs and storage with no sign-in, and a
 * release can add more, so what is served is listed here and not what is refused.
 */
export function onlyOwnRoutes(routes: ApiRoute[]): Middleware {
  const root = (path: string) => path.split('/')[1] ?? ''
  const own = new Set(routes.map((r) => root(r.path)))
  return {
    // Without a path, Mastra runs a middleware on /api/* only.
    path: '*',
    handler: async (c, next) => (own.has(root(c.req.path)) ? next() : c.json({ error: 'not_found' }, 404)),
  }
}

/** Mastra's own routes stay open only under `mastra dev`, which sets this, so Studio works on a developer's machine. */
export const inDevelopment = (env: NodeJS.ProcessEnv = process.env) => env.MASTRA_DEV === 'true' && env.NODE_ENV !== 'production'
