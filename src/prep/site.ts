import type { FetchPage, Page } from './fetch'

export type SitePage = { url: string; title: string; text: string }
/** What code can tell from the pages, without a model. */
export type Signals = { phone: boolean; form: boolean; booking: string | null; chat: string | null; prices: boolean }
export type Site = { domain: string; pages: SitePage[]; signals: Signals }

/** Page kinds in reading order. A page of no kind comes after these; area pages and posts come last. */
const KINDS = [
  /quote|estimate|landing|offer|special|promo|get-started|thank|google|facebook|meta|\/lp\b|quiz/i,
  /contact|book|schedul|appointment|consult/i,
  /pric|rates|cost|plans|membership|maintenance|program|financ|warrant/i,
  /services|what-we-do|treatments|practice-areas|solutions/i,
  /team|leadership|attorneys|doctors|our-people|about|our-story|who-we-are|company/i,
  /review|testimonial|case-stud|projects|portfolio|results/i,
  /career|jobs|join-our-team|hiring|faq/i,
]
const POST = /\/(blog|news|insights|articles|resources|tutorials|category|tag|author)\/|\/20\d\d\//i
const AREA = /\/(locations?|areas?)\/|-(in|near)-|-[a-z]{2}\/?$/i
const SKIP = /privacy|terms|cookie|do-not-sell|accessibility|\/(cart|checkout|login|wp-admin|feed)\b/i
const FILE = /\.(pdf|jpe?g|png|webp|gif|svg|zip|docx?|mp4)$/i
/** Most pages read per website, and how many at once. */
export const MAX_PAGES = 60
const AT_ONCE = 5
const MAX_SITEMAPS = 8
const MAX_TEXT = 20_000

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

const sameSite = (u: URL, domain: string) => /^https?:$/.test(u.protocol) && (bare(u.hostname) === domain || u.hostname.endsWith(`.${domain}`))

function pageLinks(html: string, base: string): string[] {
  return [...html.matchAll(/<a\b[^>]*\bhref\s*=\s*["']([^"'#]+)/gi)].flatMap((m) => {
    const href = decode(m[1]!)
    return URL.canParse(href, base) ? [new URL(href, base).href] : []
  })
}

/** Every address in the site's own page lists, which also name pages no menu links to, such as ad pages. */
async function sitemapLinks(origin: string, domain: string, fetchPage: FetchPage): Promise<string[]> {
  const queue = [`${origin}/sitemap.xml`, `${origin}/sitemap_index.xml`, `${origin}/wp-sitemap.xml`]
  const seen = new Set<string>()
  const links: string[] = []
  while (queue.length && seen.size < MAX_SITEMAPS) {
    const at = queue.shift()!
    if (seen.has(at)) continue
    seen.add(at)
    const xml = (await fetchPage(at))?.html
    if (!xml) continue
    const isIndex = /<sitemapindex\b/i.test(xml)
    const locs = [...xml.matchAll(/<loc>\s*(?:<!\[CDATA\[)?\s*([^<\]\s]+)/gi)].map((m) => decode(m[1]!)).filter((l) => URL.canParse(l) && sameSite(new URL(l), domain))
    if (isIndex) queue.unshift(...locs)
    else links.push(...locs)
    // One working page list is enough; the other names are the same list elsewhere.
    if (!isIndex && !queue.some((q) => !q.startsWith(origin) || !/\/(sitemap|sitemap_index|wp-sitemap)\.xml$/.test(q))) break
  }
  return links
}

/** One page however it is linked: with or without www, a final slash or tracking. */
function pageKey(url: string): string {
  const u = new URL(url)
  return bare(u.hostname) + u.pathname.replace(/\/$/, '')
}

/** The pages to read, most useful for a sales call first. */
export function choosePages(links: string[], home: string): string[] {
  const domain = bare(new URL(home).hostname)
  const found = new Map<string, URL>()
  for (const l of links) {
    const u = new URL(l)
    u.hash = ''
    u.search = ''
    if (sameSite(u, domain) && !FILE.test(u.pathname) && !SKIP.test(u.pathname) && pageKey(u.href) !== pageKey(home) && !found.has(pageKey(u.href))) found.set(pageKey(u.href), u)
  }
  const rank = (u: URL) => {
    if (POST.test(u.pathname)) return KINDS.length + 2
    const kind = KINDS.findIndex((k) => k.test(u.pathname))
    // "/get-quote-google/" ends like an area page, so ad and contact pages are ranked first.
    if (kind === 0 || kind === 1) return kind
    if (AREA.test(u.pathname)) return KINDS.length + 1
    return kind < 0 ? KINDS.length : kind
  }
  return [...found.values()]
    .sort((a, b) => rank(a) - rank(b) || a.pathname.length - b.pathname.length)
    .slice(0, MAX_PAGES - 1)
    .map((u) => u.href)
}

/** Reads the home page and the pages its menus and page lists name. Null when the home page cannot be read. */
export async function readSite(domain: string, fetchPage: FetchPage): Promise<Site | null> {
  const home = (await fetchPage(`https://${domain}/`)) ?? (await fetchPage(`https://www.${domain}/`)) ?? (await fetchPage(`http://${domain}/`))
  if (!home) return null
  const { origin, hostname } = new URL(home.url)
  const links = [...pageLinks(home.html, home.url), ...(await sitemapLinks(origin, bare(hostname), fetchPage))]
  const todo = choosePages(links, home.url)
  const inner: (Page | null)[] = []
  for (let i = 0; i < todo.length; i += AT_ONCE) inner.push(...(await Promise.all(todo.slice(i, i + AT_ONCE).map((l) => fetchPage(l)))))
  const raw = [home, ...inner.filter((p) => p !== null)].filter((p, i, all) => all.findIndex((q) => pageKey(q.url) === pageKey(p.url)) === i)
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
