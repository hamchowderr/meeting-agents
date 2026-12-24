import { Mastra } from '@mastra/core'
import { crmFromEnv } from '../crm/fluentcrm'
import { repForMailbox, repsFromEnv } from '../auth/reps'
import { ruleFromEnv } from '../recall/calendar'
import { recallFromEnv } from '../recall/client'
import { Calls } from '../sales/calls'
import { modelExtractor, salesCallAgent } from '../sales/extract'
import { meetingSummaryAgent, modelSummarizer } from '../sales/summary'
import { Notices, noticeStoreFromEnv } from '../notify/notices'
import { slackFromEnv } from '../notify/slack'
import { callStoreFromEnv } from '../store/calls-db'
import { inDevelopment, onlyOwnRoutes } from './own-routes'
import { salesRoutes } from './routes'

/**
 * Meeting agents. One Mastra server (Hono) for Coolify:
 * - /app/*            the web app: start page, co-pilot (/app/live/:id), bot camera (/app/screen/:id)
 * - /auth/*           rep sign-in: a code emailed through the hub, then a signed cookie
 * - /calls/*          rep API: each rep sees their own calls, admins see all
 * - /bookings         the hub's bookings snippet: schedule or cancel the bot for a booking
 * - /screen/:id/*     the prospect view, for the bot's camera page (per-call token)
 * - /recall/webhook   Recall's dashboard webhook: bot status, recording, transcript and calendar events
 * - /recall/transcript/:id  Recall's real-time transcript webhook (per-call secret)
 * - /calendar/oauth/callback  Google/Microsoft calendar sign-in, passed on to Recall Calendar V2
 */
const publicUrl = (process.env.PUBLIC_URL || `http://localhost:${process.env.PORT ?? 4111}`).replace(/\/$/, '')

const slack = slackFromEnv()
export const notices = new Notices({ store: noticeStoreFromEnv(), channels: slack ? [slack] : [] })

export const calls = new Calls({
  recall: recallFromEnv(),
  extractor: modelExtractor(),
  summarizer: modelSummarizer(),
  store: callStoreFromEnv(),
  crm: crmFromEnv(),
  notify: notices.notify,
  publicUrl,
  botName: process.env.BOT_NAME || undefined,
  repForMailbox: (email) => repForMailbox(email),
  recordRule: ruleFromEnv(repsFromEnv().map((s) => s.email)),
})

// Bring back saved calls (scheduled bots, transcripts, notes) before serving.
const loaded = await calls.load().catch((e) => {
  console.error('loading saved calls failed', e instanceof Error ? e.message : String(e))
  return 0
})
console.log(`meeting agents: ${loaded} saved calls loaded`)

const routes = salesRoutes(calls, { notices })

export const mastra = new Mastra({
  agents: { salesCallAgent, meetingSummaryAgent },
  server: {
    port: Number(process.env.PORT ?? 4111),
    host: process.env.HOST ?? '0.0.0.0',
    apiRoutes: routes,
  },
})

// Set here and not in `server.middleware`, which runs after some of Mastra's routes are already in place.
if (!inDevelopment()) mastra.setServerMiddleware([onlyOwnRoutes(routes)])
