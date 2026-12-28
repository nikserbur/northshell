import { describe, expect, it } from 'vitest'
import { parseSocksGreeting, parseSocksRequest, socksMethodReply, socksReply, SOCKS_REPLY } from './socks'

const bytes = (...list: number[]): Buffer => Buffer.from(list)
const port = (n: number): number[] => [n >> 8, n & 0xff]

describe('parseSocksGreeting', () => {
  it('accepts a client that offers no authentication', () => {
    expect(parseSocksGreeting(bytes(5, 1, 0))).toEqual({ kind: 'ok', value: null, used: 3 })
    expect(parseSocksGreeting(bytes(5, 2, 2, 0, 9, 9))).toEqual({ kind: 'ok', value: null, used: 4 })
  })

  it('waits for the rest of a greeting that came in pieces', () => {
    expect(parseSocksGreeting(bytes())).toEqual({ kind: 'more' })
    expect(parseSocksGreeting(bytes(5))).toEqual({ kind: 'more' })
    expect(parseSocksGreeting(bytes(5, 2, 0))).toEqual({ kind: 'more' })
  })

  it('refuses password-only clients with "no acceptable methods"', () => {
    expect(parseSocksGreeting(bytes(5, 1, 2))).toEqual({ kind: 'fail', reply: bytes(5, 0xff) })
  })

  it('refuses anything that is not SOCKS5 without a reply', () => {
    expect(parseSocksGreeting(Buffer.from('GET / HTTP/1.1\r\n'))).toEqual({ kind: 'fail' })
    expect(parseSocksGreeting(bytes(4, 1, 0, 80))).toEqual({ kind: 'fail' })
  })
})

describe('parseSocksRequest', () => {
  it('reads a domain name', () => {
    const name = Buffer.from('example.com')
    const req = Buffer.concat([bytes(5, 1, 0, 3, name.length), name, bytes(...port(443))])
    expect(parseSocksRequest(req)).toEqual({ kind: 'ok', value: { host: 'example.com', port: 443 }, used: req.length })
    expect(parseSocksRequest(Buffer.concat([req, bytes(1, 2, 3)]))).toMatchObject({ kind: 'ok', used: req.length })
  })

  it('reads IPv4 and IPv6 addresses', () => {
    expect(parseSocksRequest(bytes(5, 1, 0, 1, 10, 0, 0, 5, ...port(8080)))).toMatchObject({ value: { host: '10.0.0.5', port: 8080 } })
    const v6 = [0x20, 0x01, 0x0d, 0xb8, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1]
    expect(parseSocksRequest(bytes(5, 1, 0, 4, ...v6, ...port(22)))).toMatchObject({ value: { host: '2001:db8:0:0:0:0:0:1', port: 22 } })
  })

  it('waits for the rest of a request that came in pieces', () => {
    const full = bytes(5, 1, 0, 3, 4, 0x68, 0x6f, 0x73, 0x74, ...port(80))
    for (let n = 0; n < full.length; n++) expect(parseSocksRequest(full.subarray(0, n)), String(n)).toEqual({ kind: 'more' })
    expect(parseSocksRequest(full)).toMatchObject({ kind: 'ok', value: { host: 'host', port: 80 } })
  })

  it('refuses BIND and UDP with "command not supported"', () => {
    expect(parseSocksRequest(bytes(5, 2, 0, 1, 1, 2, 3, 4, ...port(80)))).toEqual({ kind: 'fail', reply: socksReply(SOCKS_REPLY.commandNotSupported) })
    expect(parseSocksRequest(bytes(5, 3, 0, 1, 1, 2, 3, 4, ...port(80)))).toMatchObject({ kind: 'fail' })
  })

  it('refuses unknown address types, empty or odd names and port 0', () => {
    const unsupported = { kind: 'fail', reply: socksReply(SOCKS_REPLY.addressNotSupported) }
    expect(parseSocksRequest(bytes(5, 1, 0, 9, 1, 2, 3, 4, ...port(80)))).toEqual(unsupported)
    expect(parseSocksRequest(bytes(5, 1, 0, 3, 0, ...port(80)))).toEqual(unsupported)
    expect(parseSocksRequest(bytes(5, 1, 0, 3, 3, 0x61, 0x0a, 0x62, ...port(80)))).toEqual(unsupported)
    expect(parseSocksRequest(bytes(5, 1, 0, 1, 1, 2, 3, 4, 0, 0))).toEqual(unsupported)
  })

  it('refuses another protocol version at the first byte', () => {
    expect(parseSocksRequest(bytes(4))).toEqual({ kind: 'fail' })
  })
})

describe('replies', () => {
  it('have the fixed SOCKS5 layout', () => {
    expect(socksMethodReply(true)).toEqual(bytes(5, 0))
    expect(socksReply(SOCKS_REPLY.ok)).toEqual(bytes(5, 0, 0, 1, 0, 0, 0, 0, 0, 0))
    expect(socksReply(SOCKS_REPLY.hostUnreachable)[1]).toBe(4)
  })
})
