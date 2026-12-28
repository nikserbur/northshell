/**
 * The part of SOCKS5 (RFC 1928) a dynamic tunnel needs: no authentication, CONNECT only.
 * Parsers take what has arrived so far and say whether more bytes are needed.
 */

export const SOCKS_REPLY = {
  ok: 0x00,
  failure: 0x01,
  hostUnreachable: 0x04,
  commandNotSupported: 0x07,
  addressNotSupported: 0x08
} as const

export type SocksStep<T> =
  | { kind: 'more' }
  /** `reply` is what to send before closing; missing when the client is not speaking SOCKS5 at all. */
  | { kind: 'fail'; reply?: Buffer }
  | { kind: 'ok'; value: T; used: number }

const VERSION = 0x05
const NO_AUTH = 0x00
const CMD_CONNECT = 0x01
const ATYP_IPV4 = 0x01
const ATYP_DOMAIN = 0x03
const ATYP_IPV6 = 0x04

/** Server's answer to the greeting: the chosen method, or 0xFF for "none of yours". */
export function socksMethodReply(accepted: boolean): Buffer {
  return Buffer.from([VERSION, accepted ? NO_AUTH : 0xff])
}

/** Server's answer to a request. The bound address is not used by clients, so it is zeros. */
export function socksReply(code: number): Buffer {
  return Buffer.from([VERSION, code, 0x00, ATYP_IPV4, 0, 0, 0, 0, 0, 0])
}

/** `VER NMETHODS METHODS…` — accepted when the client offers "no authentication". */
export function parseSocksGreeting(buf: Buffer): SocksStep<null> {
  if (buf.length < 1) return { kind: 'more' }
  if (buf[0] !== VERSION) return { kind: 'fail' }
  if (buf.length < 2) return { kind: 'more' }
  const count = buf[1]
  if (buf.length < 2 + count) return { kind: 'more' }
  const methods = buf.subarray(2, 2 + count)
  if (!methods.includes(NO_AUTH)) return { kind: 'fail', reply: socksMethodReply(false) }
  return { kind: 'ok', value: null, used: 2 + count }
}

function ipv6Text(bytes: Buffer): string {
  const groups: string[] = []
  for (let i = 0; i < 16; i += 2) groups.push(bytes.readUInt16BE(i).toString(16))
  return groups.join(':')
}

/** `VER CMD RSV ATYP DST.ADDR DST.PORT` — where the client wants to connect. */
export function parseSocksRequest(buf: Buffer): SocksStep<{ host: string; port: number }> {
  if (buf.length < 4) return buf.length > 0 && buf[0] !== VERSION ? { kind: 'fail' } : { kind: 'more' }
  if (buf[0] !== VERSION) return { kind: 'fail' }
  if (buf[1] !== CMD_CONNECT) return { kind: 'fail', reply: socksReply(SOCKS_REPLY.commandNotSupported) }
  const atyp = buf[3]
  let host: string
  let end: number
  if (atyp === ATYP_IPV4) {
    end = 8
    if (buf.length < end + 2) return { kind: 'more' }
    host = [...buf.subarray(4, 8)].join('.')
  } else if (atyp === ATYP_IPV6) {
    end = 20
    if (buf.length < end + 2) return { kind: 'more' }
    host = ipv6Text(buf.subarray(4, 20))
  } else if (atyp === ATYP_DOMAIN) {
    if (buf.length < 5) return { kind: 'more' }
    end = 5 + buf[4]
    if (buf.length < end + 2) return { kind: 'more' }
    host = buf.subarray(5, end).toString('latin1')
    // The name goes to the server as it is; control characters have no business in one.
    if (!host || /[\x00-\x20\x7f]/.test(host)) return { kind: 'fail', reply: socksReply(SOCKS_REPLY.addressNotSupported) }
  } else {
    return { kind: 'fail', reply: socksReply(SOCKS_REPLY.addressNotSupported) }
  }
  const port = buf.readUInt16BE(end)
  if (port === 0) return { kind: 'fail', reply: socksReply(SOCKS_REPLY.addressNotSupported) }
  return { kind: 'ok', value: { host, port }, used: end + 2 }
}
