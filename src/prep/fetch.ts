import dns from 'node:dns'
import http from 'node:http'
import https from 'node:https'
import { BlockList, isIP } from 'node:net'

/** One page, after redirects. Null when it is missing, not HTML or XML, too slow or not allowed. */
export type Page = { url: string; html: string }
export type FetchPage = (url: string) => Promise<Page | null>

const MAX_BYTES = 1_500_000
const TIMEOUT_MS = 10_000
const MAX_REDIRECTS = 4

const blocked = new BlockList()
for (const [net, bits] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 3],
] as const)
  blocked.addSubnet(net, bits, 'ipv4')
for (const [net, bits] of [
  ['2001::', 23],
  ['2001:db8::', 32],
  ['2002::', 16],
] as const)
  blocked.addSubnet(net, bits, 'ipv6')
const globalV6 = new BlockList()
globalV6.addSubnet('2000::', 3, 'ipv6')

/** True for an address on the public internet. */
export function isPublicAddress(ip: string): boolean {
  const family = isIP(ip)
  if (family === 4) return !blocked.check(ip, 'ipv4')
  return family === 6 && globalV6.check(ip, 'ipv6') && !blocked.check(ip, 'ipv6')
}

/** Standard ports on a public-looking name; the address itself is checked when connecting. */
export function isWebUrl(u: URL): boolean {
  return (u.protocol === 'https:' || u.protocol === 'http:') && !u.port && !u.username && !u.password && (u.hostname.includes('.') || u.hostname.startsWith('['))
}

/**
 * Fetches pages a prospect named, so every address is untrusted: the check runs inside
 * the connection's own DNS lookup, on every redirect, so a name cannot resolve to one
 * address for the check and another for the request.
 */
export function pageFetcher(allow: { address: (ip: string) => boolean; url: (u: URL) => boolean } = { address: isPublicAddress, url: isWebUrl }): FetchPage {
  const lookup = ((host: string, opts: dns.LookupAllOptions, done: (e: Error | null, a?: unknown, f?: number) => void) => {
    dns.lookup(host, { ...opts, all: true }, (err, found) => {
      if (err) return done(err)
      if (!found.length || found.some((a) => !allow.address(a.address))) return done(new Error('address not allowed'))
      return opts.all ? done(null, found) : done(null, found[0]!.address, found[0]!.family)
    })
  }) as unknown as http.RequestOptions['lookup']

  const once = (u: URL, deadline: number) =>
    new Promise<{ redirect?: string; html?: string } | null>((resolve) => {
      // An address written in the URL skips DNS, so it is checked here.
      const literal = u.hostname.replace(/^\[|\]$/g, '')
      if (!allow.url(u) || (isIP(literal) && !allow.address(literal))) return resolve(null)
      const req = (u.protocol === 'https:' ? https : http).get(
        u,
        { lookup, agent: false, headers: { 'user-agent': 'Mozilla/5.0 (compatible; PageReader/1.0)', accept: 'text/html, application/xml;q=0.9', 'accept-encoding': 'identity' } },
        (res) => {
          const status = res.statusCode ?? 0
          const finish = (v: { redirect?: string; html?: string } | null) => {
            resolve(v)
            res.destroy()
          }
          if (status >= 300 && status < 400 && res.headers.location) return finish({ redirect: res.headers.location })
          if (status !== 200 || !/text\/html|xml/i.test(res.headers['content-type'] ?? '')) return finish(null)
          const chunks: Buffer[] = []
          let size = 0
          const text = () => Buffer.concat(chunks).toString('utf8')
          res.on('data', (c: Buffer) => {
            chunks.push(c)
            size += c.length
            if (size > MAX_BYTES) finish({ html: text() })
          })
          res.on('end', () => resolve({ html: text() }))
          res.on('error', () => resolve(null))
        },
      )
      // One deadline for the whole page, so a site that drips bytes cannot hold it open.
      const timer = setTimeout(() => req.destroy(new Error('timeout')), Math.max(1, deadline - Date.now()))
      req.on('close', () => clearTimeout(timer))
      req.on('error', () => resolve(null))
    })

  return async (url) => {
    const deadline = Date.now() + TIMEOUT_MS
    let next = url
    for (let i = 0; i <= MAX_REDIRECTS; i++) {
      if (!URL.canParse(next)) return null
      const at = new URL(next)
      const r = await once(at, deadline)
      if (!r) return null
      if (r.html !== undefined) return { url: at.href, html: r.html }
      if (!URL.canParse(r.redirect!, at)) return null
      next = new URL(r.redirect!, at).href
    }
    return null
  }
}
