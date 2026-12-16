import { Webhook } from 'standardwebhooks'

/**
 * Verifies a request signed by Recall. Recall signs with Svix's scheme, which is the
 * Standard Webhooks spec: `webhook-*` headers for the workspace verification secret,
 * `svix-*` headers for a dashboard endpoint secret (both `whsec_...`).
 * https://docs.recall.ai/docs/authenticating-requests-from-recallai
 * The `standardwebhooks` library does the HMAC, the constant-time compare, multi-signature
 * rotation and the five-minute replay window. Returns false instead of throwing.
 */
export function isFromRecall(secret: string, headers: Record<string, string | undefined>, payload: string | null): boolean {
  if (!secret?.startsWith('whsec_')) return false
  const id = headers['webhook-id'] ?? headers['svix-id']
  const ts = headers['webhook-timestamp'] ?? headers['svix-timestamp']
  const sig = headers['webhook-signature'] ?? headers['svix-signature']
  if (!id || !ts || !sig) return false
  try {
    new Webhook(secret).verify(payload ?? '', { 'webhook-id': id, 'webhook-timestamp': ts, 'webhook-signature': sig }, { jsonParse: false })
    return true
  } catch {
    return false
  }
}

/** Signs a payload the way Recall does, for tests. */
export function signForTest(secret: string, id: string, ts: string, payload: string): string {
  return new Webhook(secret).sign(id, new Date(Number(ts) * 1000), payload)
}
