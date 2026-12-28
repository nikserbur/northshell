import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { SessionStore, type SecretCipher } from './sessionStore'

const cipher: SecretCipher = {
  isAvailable: () => true,
  encrypt: (plain) => `enc:${plain}`,
  decrypt: (c) => c.slice(4)
}

function setup(): { store: SessionStore; path: string } {
  const path = join(mkdtempSync(join(tmpdir(), 'sessions-')), 'sessions.json')
  return { store: new SessionStore(path, cipher), path }
}

const base = {
  name: 'api',
  folder: '',
  host: '',
  port: 443,
  username: '',
  auth: 'password' as const,
  keyPath: '',
  color: '#5eead4',
  startupCommand: '',
  monitoring: true,
  sftp: true,
  baseUrl: '',
  headers: '',
  insecure: false
}

describe('SessionStore — HTTP environments', () => {
  it('saves an HTTP environment with host and port taken from the base URL', () => {
    const { store } = setup()
    const saved = store.save({
      ...base,
      kind: 'http',
      baseUrl: 'https://api.example.com:8443/v1/',
      headers: 'Authorization: Bearer $TOKEN',
      secret: 'tok'
    })
    expect(saved).toMatchObject({
      kind: 'http',
      host: 'api.example.com',
      port: 8443,
      baseUrl: 'https://api.example.com:8443/v1',
      monitoring: false,
      sftp: false,
      hasSecret: true
    })
    expect(store.getSecret(saved.id)).toBe('tok')
  })

  it('rejects an HTTP environment without a valid base URL or with a bad header', () => {
    const { store } = setup()
    expect(() => store.save({ ...base, kind: 'http', baseUrl: 'ftp://x' })).toThrow()
    expect(() => store.save({ ...base, kind: 'http', baseUrl: 'https://x.org', headers: 'oops' })).toThrow()
  })

  it('still requires a host for SSH sessions', () => {
    const { store } = setup()
    expect(() => store.save({ ...base, kind: 'ssh' })).toThrow()
    expect(store.save({ ...base, kind: 'ssh', host: '10.0.0.1', port: 22, baseUrl: 'https://ignored' })).toMatchObject({
      kind: 'ssh',
      host: '10.0.0.1',
      baseUrl: ''
    })
  })

  it('reads sessions saved before HTTP environments existed as SSH', () => {
    const { store, path } = setup()
    writeFileSync(path, JSON.stringify({ version: 1, sessions: [{ id: 'old', name: 'web', host: 'h', port: 22 }] }))
    expect(store.list()[0]).toMatchObject({ kind: 'ssh', baseUrl: '', headers: '', insecure: false, hasSecret: false })
  })
})

describe('SessionStore — tunnels', () => {
  const ssh = { ...base, kind: 'ssh' as const, host: '10.0.0.1', port: 22 }
  const tunnel = { id: 't1', type: 'local' as const, listenPort: 5433, targetHost: 'localhost', targetPort: 5432, enabled: true }

  it('keeps the tunnels of an SSH session and drops the target of a SOCKS proxy', () => {
    const { store } = setup()
    const saved = store.save({
      ...ssh,
      tunnels: [tunnel, { id: 't2', type: 'dynamic', listenPort: 1080, targetHost: 'typed-before', targetPort: 99, enabled: false }]
    })
    expect(saved.tunnels).toEqual([tunnel, { id: 't2', type: 'dynamic', listenPort: 1080, targetHost: '', targetPort: 0, enabled: false }])
    expect(store.get(saved.id)?.tunnels).toEqual(saved.tunnels)
  })

  it('has no tunnels for sessions saved without them and for HTTP environments', () => {
    const { store } = setup()
    expect(store.save(ssh).tunnels).toEqual([])
    expect(store.save({ ...base, kind: 'http', baseUrl: 'https://x.org', tunnels: [tunnel] }).tunnels).toEqual([])
  })

  it('refuses two tunnels on one port of the same side, a bad host and a missing target', () => {
    const { store } = setup()
    expect(() => store.save({ ...ssh, tunnels: [tunnel, { ...tunnel, id: 't2', type: 'dynamic' }] })).toThrow()
    expect(() => store.save({ ...ssh, tunnels: [{ ...tunnel, targetHost: 'http://db' }] })).toThrow()
    expect(() => store.save({ ...ssh, tunnels: [{ ...tunnel, targetPort: 0 }] })).toThrow()
    // The same number on the server is another port.
    expect(store.save({ ...ssh, tunnels: [tunnel, { ...tunnel, id: 't2', type: 'remote' }] }).tunnels).toHaveLength(2)
  })

  it('leaves out entries of a hand-edited file that make no sense', () => {
    const { store, path } = setup()
    const stored = { id: 's', name: 'web', host: 'h', port: 22, tunnels: [tunnel, { ...tunnel, id: 'dup' }, { id: 'x', type: 'bogus', listenPort: 1 }, 'text'] }
    writeFileSync(path, JSON.stringify({ version: 1, sessions: [stored] }))
    expect(store.list()[0].tunnels).toEqual([tunnel])
  })

  it('gives a duplicate its own tunnel ids', () => {
    const { store } = setup()
    const saved = store.save({ ...ssh, tunnels: [tunnel] })
    const copy = store.duplicate(saved.id)
    expect(copy?.tunnels).toEqual([{ ...tunnel, id: expect.any(String) }])
    expect(copy?.tunnels[0].id).not.toBe('t1')
  })

  it('imports the forwardings of ~/.ssh/config hosts', () => {
    const { store } = setup()
    const host = { alias: 'db', host: 'db.internal', port: 22, username: 'me', identityFile: '' }
    store.importHosts([{ ...host, tunnels: [{ type: 'local', listenPort: 5433, targetHost: 'localhost', targetPort: 5432 }] }], '')
    expect(store.list()[0].tunnels).toEqual([{ id: expect.any(String), type: 'local', listenPort: 5433, targetHost: 'localhost', targetPort: 5432, enabled: true }])
  })
})
