import { describe, expect, it } from 'vitest'
import {
  findTunnelProblem,
  isValidTunnelHost,
  parseForwardSpec,
  splitHostPort,
  tunnelKey,
  tunnelTarget,
  unprivilegedPort,
  validateTunnelDrafts,
  type TunnelConfig,
  type TunnelDraft
} from './tunnels'

const tunnel = (patch: Partial<TunnelConfig> = {}): TunnelConfig => ({
  id: 'a',
  type: 'local',
  listenPort: 8080,
  targetHost: 'localhost',
  targetPort: 80,
  enabled: true,
  ...patch
})

const draft = (patch: Partial<TunnelDraft> = {}): TunnelDraft => ({
  type: 'local',
  listenPort: '8080',
  targetHost: 'localhost',
  targetPort: '80',
  ...patch
})

describe('parseForwardSpec', () => {
  it('reads the ssh -L form, with or without the flag', () => {
    expect(parseForwardSpec('8080:localhost:80')).toEqual({ type: undefined, listenPort: 8080, targetHost: 'localhost', targetPort: 80 })
    expect(parseForwardSpec('-L 5433:db.internal:5432')).toEqual({ type: 'local', listenPort: 5433, targetHost: 'db.internal', targetPort: 5432 })
    expect(parseForwardSpec('-L5433:db.internal:5432')?.listenPort).toBe(5433)
    expect(parseForwardSpec('  ssh -R 9000:localhost:3000 ')).toEqual({ type: 'remote', listenPort: 9000, targetHost: 'localhost', targetPort: 3000 })
  })

  it('drops a bind address and keeps IPv6 targets whole', () => {
    expect(parseForwardSpec('127.0.0.1:8080:10.0.0.5:80')).toMatchObject({ listenPort: 8080, targetHost: '10.0.0.5', targetPort: 80 })
    expect(parseForwardSpec('-L [::1]:8080:[fe80::1]:80')).toMatchObject({ listenPort: 8080, targetHost: 'fe80::1', targetPort: 80 })
  })

  it('reads SOCKS proxies', () => {
    expect(parseForwardSpec('-D 1080')).toEqual({ type: 'dynamic', listenPort: 1080, targetHost: '', targetPort: 0 })
    expect(parseForwardSpec('DynamicForward localhost:1080')).toMatchObject({ type: 'dynamic', listenPort: 1080 })
  })

  it('reads the ssh config form', () => {
    expect(parseForwardSpec('LocalForward 8080 db:5432')).toEqual({ type: 'local', listenPort: 8080, targetHost: 'db', targetPort: 5432 })
    expect(parseForwardSpec('remoteforward=localhost:9000 127.0.0.1:3000')).toEqual({ type: 'remote', listenPort: 9000, targetHost: '127.0.0.1', targetPort: 3000 })
  })

  it('returns null for anything that is not a forwarding', () => {
    for (const text of ['', '8080', 'localhost:80', '8080:localhost', 'a:b:c', '0:localhost:80', '8080:localhost:70000', '-D', '-L 8080 db', '1:2:3:4:5', '8080:bad host:80', '/tmp/sock localhost:80']) {
      expect(parseForwardSpec(text), text).toBeNull()
    }
  })
})

describe('splitHostPort', () => {
  it('takes the port out of what was pasted', () => {
    expect(splitHostPort('db.internal:5432')).toEqual({ host: 'db.internal', port: 5432 })
    expect(splitHostPort(' http://10.0.0.5:8080/admin?x=1 ')).toEqual({ host: '10.0.0.5', port: 8080 })
    expect(splitHostPort('postgres://user:pw@db:5432/app')).toEqual({ host: 'db', port: 5432 })
    expect(splitHostPort('[::1]:80')).toEqual({ host: '::1', port: 80 })
  })

  it('leaves a bare host alone', () => {
    expect(splitHostPort('localhost')).toEqual({ host: 'localhost', port: null })
    expect(splitHostPort('https://example.com/')).toEqual({ host: 'example.com', port: null })
    expect(splitHostPort('::1')).toEqual({ host: '::1', port: null })
    expect(splitHostPort('host:notaport')).toEqual({ host: 'host:notaport', port: null })
  })
})

describe('isValidTunnelHost', () => {
  it('accepts names and addresses, nothing with a scheme, a space or a path', () => {
    for (const host of ['localhost', 'db.internal', '10.0.0.5', '::1', 'fe80::1%en0', 'my_host-1']) expect(isValidTunnelHost(host), host).toBe(true)
    for (const host of ['', 'http://db', 'db/path', 'two words', 'a'.repeat(256), 'db;rm']) expect(isValidTunnelHost(host), host).toBe(false)
  })
})

describe('validateTunnelDrafts', () => {
  it('passes complete tunnels', () => {
    expect(validateTunnelDrafts([draft(), draft({ type: 'dynamic', listenPort: '1080', targetHost: '', targetPort: '' })])).toEqual([{}, {}])
  })

  it('names what is missing or wrong, per field', () => {
    expect(validateTunnelDrafts([draft({ listenPort: '', targetHost: ' ', targetPort: '' })])).toEqual([
      { listenPort: 'required', targetHost: 'required', targetPort: 'required' }
    ])
    expect(validateTunnelDrafts([draft({ listenPort: '70000', targetHost: 'http://x', targetPort: '0' })])).toEqual([
      { listenPort: 'invalid-port', targetHost: 'invalid-host', targetPort: 'invalid-port' }
    ])
  })

  it('does not ask a SOCKS proxy for a target', () => {
    expect(validateTunnelDrafts([draft({ type: 'dynamic', targetHost: '', targetPort: '' })])).toEqual([{}])
  })

  it('refuses ports below 1024 on this Mac, where macOS would, and offers one that works', () => {
    expect(validateTunnelDrafts([draft({ listenPort: '80' })])).toEqual([{ listenPort: 'privileged-port' }])
    expect(validateTunnelDrafts([draft({ type: 'dynamic', listenPort: '1023' })])).toEqual([{ listenPort: 'privileged-port' }])
    expect(validateTunnelDrafts([draft({ type: 'remote', listenPort: '80' }), draft({ listenPort: '1024' })])).toEqual([{}, {}])
    expect([80, 443, 22, 5432].map(unprivilegedPort)).toEqual([8080, 8443, 8022, 5432])
  })

  it('finds two tunnels on one port of the same side', () => {
    const both = { listenPort: 'duplicate-port' }
    expect(validateTunnelDrafts([draft(), draft({ type: 'dynamic' })])).toEqual([both, both])
    expect(validateTunnelDrafts([draft(), draft({ type: 'remote' })])).toEqual([{}, {}])
    expect(validateTunnelDrafts([draft({ type: 'remote' }), draft({ type: 'remote', listenPort: ' 8080 ' })])).toEqual([both, both])
  })
})

describe('findTunnelProblem', () => {
  it('accepts a sound list', () => {
    expect(findTunnelProblem([tunnel(), tunnel({ id: 'b', type: 'remote' }), tunnel({ id: 'c', type: 'dynamic', listenPort: 1080, targetHost: '', targetPort: 0 })])).toBeNull()
  })

  it('reports clashes and bad values', () => {
    expect(findTunnelProblem([tunnel(), tunnel()])).toMatch(/id/)
    expect(findTunnelProblem([tunnel(), tunnel({ id: 'b', targetPort: 81 })])).toMatch(/8080/)
    expect(findTunnelProblem([tunnel({ targetHost: '' })])).toMatch(/host/)
    expect(findTunnelProblem([tunnel({ targetPort: 0 })])).toMatch(/port/i)
    expect(findTunnelProblem([tunnel({ listenPort: 0 })])).toMatch(/port/i)
    expect(findTunnelProblem(Array.from({ length: 21 }, (_, i) => tunnel({ id: String(i), listenPort: 2000 + i })))).toMatch(/20/)
  })
})

describe('tunnelKey and tunnelTarget', () => {
  it('changes with what the tunnel does, not with its id or switch', () => {
    expect(tunnelKey(tunnel())).toBe(tunnelKey(tunnel({ id: 'z', enabled: false })))
    expect(tunnelKey(tunnel())).not.toBe(tunnelKey(tunnel({ targetPort: 81 })))
    expect(tunnelKey(tunnel({ type: 'dynamic' }))).toBe(tunnelKey(tunnel({ type: 'dynamic', targetHost: 'x', targetPort: 1 })))
  })

  it('brackets IPv6 targets', () => {
    expect(tunnelTarget(tunnel({ targetHost: '::1' }))).toBe('[::1]:80')
    expect(tunnelTarget(tunnel({ type: 'dynamic' }))).toBe('')
  })
})
