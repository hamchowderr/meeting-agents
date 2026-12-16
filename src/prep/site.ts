import type { FetchPage } from './fetch'

export type SitePage = { url: string; title: string; text: string }
/** What code can tell from the pages, without a model. */
export type Signals = { phone: boolean; form: boolean; booking: string | null; chat: string | null; prices: boolean }
export type Site = { domain: string; pages: SitePage[]; signals: Signals }

/** Inner pages worth reading before a call, most useful first; one of each. */
const WANTED = [
  /contact|quote|estimate|book|schedul|appointment|consult/i,
  /pric|rates|cost|plans|membership|financ/i,
  /team|leadership|attorneys|doctors|our-people/i,
  /services|what-we-do|treatments|practice-areas|solutions/i,
  /about|our-story|who-we-are/i,
  /career|jobs|join-our-team|hiring/i,
]
const MAX_INNER = 5
const MAX_TEXT = 9000

const BOOKING: [RegExp, string][] = [
  [/calendly\.com/i, 'Calendly'],
  [/acuityscheduling\.com/i, 'Acuity'],
  [/leadconnectorhq\.com\/widget\/booking|msgsndr\.com\/widget\/booking/i, 'GoHighLevel'],
  [/housecallpro\.com/i, 'Housecall Pro'],
  [/getjobber\.com|jobber\.com/i, 'Jobber'],
  [/servicetitan/i, 'ServiceTitan'],
  [/zocdoc\.com/i, 'Zocdoc'],
  [/vagaro\.com/i, 'Vagaro'],
  [/mindbody/i, 'Mindbody'],
  [/cal\.com\/|fluent-booking/i, 'an online calendar'],
]
const CHAT: [RegExp, string][] = [
  [/tidio/i, 'Tidio'],
  [/intercom/i, 'Intercom'],
  [/drift\.com/i, 'Drift'],
  [/tawk\.to/i, 'Tawk'],
  [/podium/i, 'Podium'],
  [/birdeye/i, 'Birdeye'],
  [/livechatinc/i, 'LiveChat'],
  [/leadconnectorhq\.com\/loader|chat-widget/i, 'a chat widget'],
]

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', rsquo: '’', lsquo: '‘', ldquo: '“', rdquo: '”', ndash: '–', mdash: '—', hellip: '…', copy: '©', reg: '®', trade: '™' }

function decode(s: string): string {
  return s.replace(/&(?:#(\d{1,7})|#x([0-9a-f]{1,6})|([a-z]{2,8}));/gi, (all, dec, hex, name) => {
    if (name) return ENTITIES[String(name).toLowerCase()] ?? all
    const n = dec ? Number(dec) : parseInt(hex, 16)
    return n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : ' '
  })
}

/** The words a visitor reads, one block per line. */
export function pageText(html: string): string {
  const body = html
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<(script|style|svg|noscript|template)\b[\s\S]*?<\/\1\s*>/gi, ' ')
    .replace(/<\/?(p|div|li|h[1-6]|section|article|header|footer|nav|br|tr|td|label|button|option|a)\b[^>]*>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
  const seen = new Set<string>()
  return decode(body)
    .split('\n')
    .map((l) => l.replace(/\s+/g, ' ').trim())
    .filter((l) => l.length > 1 && !seen.has(l) && seen.add(l))
    .join('\n')
}

const bare = (host: string) => host.toLowerCase().replace(/^www\./, '')

/** The domain in a website answer ("www.acme.com", "https://acme.com/x"), or null. */
export function domainOf(website: string | null | undefined): string | null {
  const raw = website?.trim()
  if (!raw) return null
  const url = /^https?:\/\//i.test(raw) ? raw : `https://${raw}`
  if (!URL.canParse(url)) return null
  const host = bare(new URL(url).hostname)
  return host.includes('.') ? host : null
}

const PERSONAL = /^(gmail|googlemail|yahoo|ymail|hotmail|outlook|live|msn|aol|icloud|me|mac|proton|protonmail|pm|gmx|comcast|att|verizon|sbcglobal|mail)\.[a-z.]+$/i

/** The company domain in a work email; null for personal mailboxes. */
export function emailDomain(email: string | null | undefined): string | null {
  const d = email?.split('@')[1]?.trim().toLowerCase()
  return d && d.includes('.') && !PERSONAL.test(d) ? d : null
}

function innerLinks(html: string, base: string): string[] {
  const home = new URL(base)
  const links: string[] = []
  for (const m of html.matchAll(/<a\b[^>]*\bhref\s*=\s*["']([^"'#]+)/gi)) {
    const href = decode(m[1]!)
    if (!URL.canParse(href, base)) continue
    const u = new URL(href, base)
    u.hash = ''
    const sameSite = bare(u.hostname) === bare(home.hostname) || u.hostname.endsWith(`.${bare(home.hostname)}`)
    if (!sameSite || !/^https?:$/.test(u.protocol) || /\.(pdf|jpe?g|png|webp|zip|docx?)$/i.test(u.pathname)) continue
    if (u.href !== home.href && !links.includes(u.href)) links.push(u.href)
  }
  const picked: string[] = []
  for (const want of WANTED) {
    // The shortest matching path is the main page of its kind, not a sub-page.
    const hit = links.filter((l) => want.test(new URL(l).pathname) && !picked.includes(l)).sort((a, b) => a.length - b.length)[0]
    if (hit) picked.push(hit)
  }
  return picked.slice(0, MAX_INNER)
}

/** Reads the home page and up to five inner pages. Null when the home page cannot be read. */
export async function readSite(domain: string, fetchPage: FetchPage, base?: string): Promise<Site | null> {
  const home = base ? await fetchPage(base) : ((await fetchPage(`https://${domain}/`)) ?? (await fetchPage(`https://www.${domain}/`)) ?? (await fetchPage(`http://${domain}/`)))
  if (!home) return null
  const inner = await Promise.all(innerLinks(home.html, home.url).map((l) => fetchPage(l)))
  const raw = [home, ...inner.filter((p) => p !== null)].filter((p, i, all) => all.findIndex((q) => q.url === p.url) === i)
  const html = raw.map((p) => p.html).join('\n')
  const pages = raw
    .map((p) => ({ url: p.url, title: decode(/<title[^>]*>([\s\S]*?)<\/title>/i.exec(p.html)?.[1] ?? '').replace(/\s+/g, ' ').trim().slice(0, 160), text: pageText(p.html).slice(0, MAX_TEXT) }))
    .filter((p) => p.text)
  if (!pages.length) return null
  return {
    domain,
    pages,
    signals: {
      phone: /href\s*=\s*["']tel:/i.test(html),
      form: /<form\b[\s\S]*?<(input|textarea)\b[^>]*(email|phone|name)/i.test(html),
      booking: BOOKING.find(([re]) => re.test(html))?.[1] ?? null,
      chat: CHAT.find(([re]) => re.test(html))?.[1] ?? null,
      prices: pages.some((p) => /\$\s?\d/.test(p.text)),
    },
  }
}
