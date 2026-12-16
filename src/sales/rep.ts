/** Whether a meeting speaker is the rep. */
export function isRep(u: { speaker: string; isHost: boolean }, repName: string): boolean {
  // The rep is matched by first name in the meeting; with no name, the meeting host is the rep.
  const first = repName.trim().split(/\s+/)[0]?.toLowerCase()
  if (!first) return u.isHost
  return u.speaker.toLowerCase().includes(first)
}
