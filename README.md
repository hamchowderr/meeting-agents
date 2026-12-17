# Meeting agents

Recall.ai bots that join Zoom, Google Meet and Microsoft Teams calls, run by Mastra agents. The first
agent is the **sales call co-pilot**: it listens for the five profit-formula numbers
(leads, conversion, transactions, average sale, margin), finds the weakest lever,
suggests the next question, ranks every offer by fit and value, and can put the
prospect's own numbers on the bot's camera.

## How a call works

1. Open `https://<domain>/app/`, sign in with the code emailed to you (reps are listed in
   `REPS`; Tylan and Sam each see only their own calls, an admin sees all), paste a Zoom, Meet or
   Teams link, press **Send the bot**.
2. Recall sends the bot into the meeting under the name the rep picks (default "<first name>'s notetaker") with low-latency streaming transcription
   (1-3 s, English). Each finished line is posted to `/recall/transcript/:id`.
3. After each burst of lines, the `sales-call` agent (Claude Haiku 5.5, structured output; AIMock in tests)
   reports what the new lines add: numbers the prospect said, goal, leak, money question,
   the step, and the next question. All math is done in `src/sales/levers.ts`, never by the model.
4. The co-pilot (`/app/live/:id`) updates live over server-sent events.
5. **Math on their screen** turns on the bot's camera page (`/app/screen/:id`, 1280x720):
   only the prospect's own numbers, never estimates, offers or coaching.

Calls are saved in libSQL (`DATABASE_URL`), so a restart keeps them. Without it they live in
memory only.

## Layout

| Path | What |
|---|---|
| `src/recall/` | Recall client, request verification, transcript events |
| `src/sales/levers.ts` | Profit formula, offers by lever, ranking (shared with the web app) |
| `src/sales/extract.ts` | The `sales-call` agent and its output schema |
| `src/sales/calls.ts` | Live calls: bot start, utterances, one extraction pass at a time |
| `src/mastra/routes.ts` | Owner API, prospect screen stream, Recall webhook, web app files |
| `src/mastra/tools/recall.ts` | Tools so other agents can send the bot to a meeting |
| `src/store/calls-db.ts` | Saved calls |
| `src/crm/fluentcrm.ts` | Sign-in emails and meeting notes in FluentCRM |
| `src/notify/notices.ts` | Each rep's notices: kept in the app (`GET /notices`, `POST /notices/:id/read`), copied to Slack for reps in `SLACK_USERS` |
| `src/notify/slack.ts` | The Slack copy of a notice |
| `src/sales/summary.ts` | The `meeting-summary` agent and the CRM note |
| `src/auth/` | Rep sign-in: emailed code through the hub, signed cookie |
| `src/sales/model.ts` | The model switch: Claude Haiku 5.5, or AIMock with `USE_AIMOCK=true` |
| `fixtures/` | AIMock answers for the sales-call agent |
| `web/` | Vite + React + Tailwind: sign-in, start page, co-pilot, bot screen |

## Run

```bash
npm ci
npm run build:web && npx tsx scripts/demo.ts   # scripted call, no Recall or model needed
npm test                                        # starts AIMock (fixtures/), runs vitest
npm run typecheck
npm run build                                   # web app + Mastra server into .mastra/output
```

`npm run dev` runs `mastra dev` on :4111 (Studio included). Recall needs a public
`PUBLIC_URL` to reach the webhook and camera page, so real calls run on the deployed server
(or a tunnel).

## Environment

See `.env.example`. In production the values come from Infisical (Otaku Solutions,
Production, `/otaku`): `RECALL_API_KEY`, `ANTHROPIC_API_KEY`, and the hub's `FLUENTCRM_AUTH` for sign-in
codes (Client Desk's `DESK_FLUENTCRM_AUTH`). `REPS` is not a secret. Sessions are signed with a key
derived from `RECALL_API_KEY` unless `SESSION_SECRET` is set. `RECALL_WEBHOOK_SECRET` is optional.

## Meeting platforms

- **Zoom:** works with no setup. Turn the waiting room off for booked calls, or admit the bot.
- **Google Meet:** works as a guest the host admits. For bots that join on their own,
  Recall's signed-in bots need a dedicated Google Workspace account.
- **Microsoft Teams:** work links (`teams.microsoft.com`, `teams.cloud.microsoft`) and personal
  links (`teams.live.com`) work with no setup. The bot joins as a guest, shown with "(Guest)",
  and waits in the lobby until someone admits it. Meetings that require signed-in users need
  Recall's signed-in Teams bot: a separate Microsoft 365 Business Basic tenant for the bot
  account, its credentials saved in Recall's dashboard (Meeting Bot Setup, Microsoft Teams),
  and "Login Mandatory" left off so the bot keeps its own name.
  Not supported by Recall on Teams: webinars, registration-required meetings, Live Events,
  Town Halls, breakout rooms and direct calls.

Links are matched on the hostname (`src/recall/platform.ts`), so the API and the start page
accept the same links.

## How bots reach meetings

- **Booked meetings (production path).** The hub's bookings snippet posts every booking on a rep's intro-call event to `POST /bookings` (header `X-Hook-Secret` = `BOOKINGS_SECRET`). The app creates a Recall bot with `join_at` set to the meeting start and stores booking id → bot id, so a repeated post never creates a second bot. A rescheduled booking replaces the scheduled bot; a cancelled one deletes it (or removes it from the call inside the last 10 minutes). A booking without a Zoom, Meet or Teams link gets no bot.
- **Pasted link (unplanned calls).** The start page sends a bot to a link at once.
- **Live-screen link.** When the bot reaches the waiting room or the meeting, the rep on that call gets a notice in the app with the link to their live screen at `https://sales.otakusolutions.io/app/live/<call>`, plus a Slack DM from Perry's bot if `SLACK_USERS` lists them. Finished notes send a second notice.
- **Leaving on its own.** Every bot carries Recall's `automatic_leave` settings (`AUTOMATIC_LEAVE` in `src/recall/client.ts`): it leaves a waiting room nobody opens, or a meeting nobody joins, after 10 minutes; leaves 30 seconds after the last person goes; leaves after 10 silent minutes (checked from minute 20); and leaves when only other notetakers remain, matched by name from minute 5 or by never speaking from minute 15. The call then shows why the bot left.
- **Could not join.** When Recall reports `fatal` (a Zoom link without its `?pwd=` passcode, a locked, full or sign-in-only meeting, a dead link), the call shows the reason in plain words and the rep gets a `bot_failed` notice. Recall reads a Zoom passcode only from the link, so invites need Zoom's full join link.
- **Talk time.** Each bot's real-time endpoint also receives Recall's `participant_events.speech_on` / `speech_off`. The call adds up each speaker's seconds (`src/sales/talktime.ts`); the co-pilot view carries the rep's share (`talkTime`) and the CRM note gets a "Talk time" line. The prospect's screen never shows it.
- **Recording notice.** Every bot posts "This meeting is being recorded and transcribed" in the meeting chat when it joins.
- **Synced calendars (Recall Calendar V2).** Meetings that never went through a booking (a prospect's own invite, a Teams invite) reach the bot through the rep's connected Google calendar. Recall syncs the events and sends `calendar.sync_events` to `/recall/webhook`; the app reads the changed events and decides (`src/recall/calendar.ts`):
  - **Rule (`CALENDAR_RECORD_RULE`, default `external`):** a future event with a Zoom, Meet or Teams link, not deleted, cancelled or declined by the rep, with at least one guest outside the reps' email domains (plus `INTERNAL_DOMAINS`). `tagged` records only events whose title holds `CALENDAR_RECORD_TAG` (`[notetaker]`); `off` syncs without bots.
  - The bot is scheduled through Recall's Schedule Bot For Calendar Event with the same bot config as a pasted link (streaming transcript, camera page, chat notice) and Recall's deduplicate-all key `<start_time>-<meeting_url>`, so one meeting on two reps' calendars gets one bot. The call is saved before Recall is asked.
  - A moved event moves its bot; an event that stops qualifying loses it; a deleted event is unscheduled by Recall.
  - A booking and a calendar event for the same meeting (same link and start minute) share one call and one bot, whichever arrives first.
  - `POST /calls/:id/skip` switches the bot off for one meeting; later syncs leave it off.
  - The calendar's mailbox must be a rep's email, or be mapped to one in `CALENDAR_MAILBOXES` (`calendar@x=rep@x`). Other calendars get no bots.
  - **Who gets the CRM note.** Recall matches meeting participants to the invitation and puts each speaker's `email` on calendar-scheduled bots' transcript lines (Recall enables this per workspace on request). The call keeps the guests who spoke (`attendees`), leaving out the rep and internal domains. The note goes to the invited prospect if they spoke; otherwise to the first matched guest who did.
  - `calendar.update` re-reads the calendar; a disconnect sends its rep a notice.
  - Google sends calendar sign-ins to `/calendar/oauth/callback` (our redirect URI), which passes only `state`, `code`, `error` and Recall's setup probe on to Recall's regional callback (`RECALL_CALENDAR_CALLBACK_URL` overrides it).

## Recall API versions

- **Bots:** Recall's bot API is v1 (`/api/v1/bot/`). The workspace uses the v1.11 schema: `recording_config` with `recallai_streaming` for live lines and `recording.done` → `recallai_async` → `transcript.done` after the call. The older v1.10 schema (`transcription_options`, Analyze Bot Media, `analysis_done`) is not used.
- **Calendars:** Calendar V1 lets Recall decide which meetings get a bot from global recording preferences and one global bot config. Calendar V2 (`/api/v2/calendars/`, `/api/v2/calendar-events/`) leaves that decision and the bot config to the app, and is the one Recall recommends. The two are separate integrations; this app uses V2 only.

## After the meeting

Recall's dashboard webhook (`POST /recall/webhook`, verified with `RECALL_WEBHOOK_VERIFICATION_SECRET`) drives the rest:

1. `bot.*` events move the call through scheduled → joining → waiting → live → ended (or failed).
2. `recording.done` starts a Recall.ai Transcription post-meeting transcript (`recallai_async`, separate-stream diarization).
3. `transcript.done` downloads it, writes a summary with the meeting-summary agent, and adds a `meeting` note plus the `Call: Held` tag to the prospect's FluentCRM contact. The transcript and summary also show on the call's page.

Each webhook id is handled once; the after-meeting job runs once per call. Calls are saved in libSQL (`DATABASE_URL`: a file on the Coolify volume, or Turso), so a restart keeps scheduled bots and notes.
