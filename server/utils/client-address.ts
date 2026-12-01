const IPV4_MAPPED = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i

/** Lower-cased, with an IPv4-mapped IPv6 address (`::ffff:192.0.2.10`) reduced to its IPv4 form. */
function normalise(address: string): string {
  const trimmed = address.trim().toLowerCase()
  const mapped = IPV4_MAPPED.exec(trimmed)
  return mapped ? mapped[1]! : trimmed
}

/** The socket peer, unless the peer is a trusted proxy; then the right-most X-Forwarded-For entry that is not a trusted proxy. Null when there is no peer. */
export function clientAddress(peer: string | null, forwardedFor: string | null, trustedProxies: readonly string[]): string | null {
  if (!peer) return null
  const trusted = new Set(trustedProxies.map(normalise))
  const from = normalise(peer)
  if (!trusted.has(from) || !forwardedFor) return from
  const hops = forwardedFor.split(',').map(normalise).filter(Boolean)
  for (let i = hops.length - 1; i >= 0; i--) {
    if (!trusted.has(hops[i]!)) return hops[i]!
  }
  return from
}
