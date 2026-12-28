import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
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

describe('SessionStore — folders', () => {
  function withSessions(folders: Record<string, string>): { store: SessionStore; path: string; ids: Record<string, string> } {
    const { store, path } = setup()
    const ids: Record<string, string> = {}
    for (const [name, folder] of Object.entries(folders)) {
      ids[name] = store.save({ ...base, kind: 'ssh', name, folder, host: `${name}.example.com`, port: 22 }).id
    }
    return { store, path, ids }
  }
  const folders = (store: SessionStore): Record<string, string> => Object.fromEntries(store.list().map((s) => [s.name, s.folder]))

  it('saves a folder path in one spelling', () => {
    const { store } = withSessions({ a: 'prod/web', b: '  prod /  web / ', c: ' lab ', d: ' / ' })
    expect(folders(store)).toEqual({ a: 'prod / web', b: 'prod / web', c: 'lab', d: '' })
  })

  it('rejects a folder path that is too long once spelled out', () => {
    const { store } = setup()
    const save = (folder: string): unknown => store.save({ ...base, kind: 'ssh', name: 'x', folder, host: 'x.example.com', port: 22 })
    expect(() => save('x'.repeat(101))).toThrow()
    expect(() => save(`${'x'.repeat(49)}/${'y'.repeat(49)}`)).toThrow()
    expect(() => save(`${'x'.repeat(48)}/${'y'.repeat(49)}`)).not.toThrow()
  })

  it('reads a folder written by an older version in the same spelling', () => {
    const { store, path } = withSessions({ a: 'lab' })
    writeFileSync(path, readFileSync(path, 'utf8').replace('"lab"', '"prod/web"'))
    expect(folders(store)).toEqual({ a: 'prod / web' })
    expect(store.moveFolder('prod', 'live')).toBe(1)
    expect(folders(store)).toEqual({ a: 'live / web' })
  })

  it('puts sessions into a folder and takes them out again', () => {
    const { store, ids } = withSessions({ a: '', b: 'lab', c: 'prod' })
    expect(store.setFolder([ids.a, ids.b], 'prod/web')).toBe(2)
    expect(folders(store)).toEqual({ a: 'prod / web', b: 'prod / web', c: 'prod' })
    expect(store.setFolder([ids.a], '')).toBe(1)
    expect(folders(store)).toEqual({ a: '', b: 'prod / web', c: 'prod' })
  })

  it('counts only the sessions that really moved and ignores unknown ids', () => {
    const { store, ids } = withSessions({ a: 'lab', b: '' })
    expect(store.setFolder([ids.a, ids.b, 'nope'], 'lab')).toBe(1)
    expect(store.setFolder([ids.a, ids.b], 'lab')).toBe(0)
    expect(() => store.setFolder([ids.a], 'x'.repeat(101))).toThrow()
    expect(folders(store)).toEqual({ a: 'lab', b: 'lab' })
  })

  it('keeps everything else of a moved session, the secret included', () => {
    const { store } = setup()
    const saved = store.save({ ...base, kind: 'ssh', name: 'a', host: 'a.example.com', port: 2200, username: 'ops', secret: 'hunter2' })
    store.setFolder([saved.id], 'lab')
    expect(store.get(saved.id)).toMatchObject({ ...saved, folder: 'lab' })
    expect(store.getSecret(saved.id)).toBe('hunter2')
  })

  it('renames a folder with the folders below it', () => {
    const { store } = withSessions({ a: 'prod', b: 'prod / web', c: 'production', d: 'lab', e: '' })
    expect(store.moveFolder('prod', 'live')).toBe(2)
    expect(folders(store)).toEqual({ a: 'live', b: 'live / web', c: 'production', d: 'lab', e: '' })
  })

  it('moves a folder into another one and merges into a folder of the same name', () => {
    const { store } = withSessions({ a: 'web', b: 'web / eu', c: 'prod / web', d: 'prod' })
    expect(store.moveFolder('web', 'prod / web')).toBe(2)
    expect(folders(store)).toEqual({ a: 'prod / web', b: 'prod / web / eu', c: 'prod / web', d: 'prod' })
  })

  it('removes a level and leaves its sessions one level up', () => {
    const { store } = withSessions({ a: 'prod / web', b: 'prod / web / eu', c: 'prod', d: 'lab' })
    expect(store.moveFolder('prod / web', 'prod')).toBe(2)
    expect(folders(store)).toEqual({ a: 'prod', b: 'prod / eu', c: 'prod', d: 'lab' })
    expect(store.moveFolder('prod', '')).toBe(3)
    expect(folders(store)).toEqual({ a: '', b: 'eu', c: '', d: 'lab' })
  })

  it('changes nothing when a path would become too long', () => {
    const deep = `inner / ${'y'.repeat(60)}`
    const { store, path } = withSessions({ a: 'inner', b: deep })
    const before = readFileSync(path, 'utf8')
    expect(() => store.moveFolder('inner', `${'x'.repeat(40)} / inner`)).toThrow(/too long/)
    expect(readFileSync(path, 'utf8')).toBe(before)
    expect(folders(store)).toEqual({ a: 'inner', b: deep })
  })

  it('does nothing for a folder that does not exist or has no name', () => {
    const { store, path } = withSessions({ a: 'lab', b: '' })
    const before = readFileSync(path, 'utf8')
    expect(store.moveFolder('nope', 'x')).toBe(0)
    expect(store.moveFolder('', 'x')).toBe(0)
    expect(store.moveFolder(' / ', 'x')).toBe(0)
    expect(store.moveFolder('lab', 'lab')).toBe(0)
    expect(readFileSync(path, 'utf8')).toBe(before)
  })
})

describe('SessionStore — order within a folder', () => {
  function withSessions(folders: Record<string, string>): { store: SessionStore; path: string; ids: Record<string, string> } {
    const { store, path } = setup()
    const ids: Record<string, string> = {}
    for (const [name, folder] of Object.entries(folders)) {
      ids[name] = store.save({ ...base, kind: 'ssh', name, folder, host: `${name}.example.com`, port: 22 }).id
    }
    return { store, path, ids }
  }
  const places = (store: SessionStore): Record<string, string> =>
    Object.fromEntries(store.list().map((s) => [s.name, `${s.folder}#${s.order ?? '-'}`]))

  it('has no place for a session until it is given one', () => {
    const { store, path } = withSessions({ a: 'lab', b: '' })
    expect(places(store)).toEqual({ a: 'lab#-', b: '#-' })
    expect(readFileSync(path, 'utf8')).not.toContain('"order"')
  })

  it('gives the sessions of a folder the order of the list', () => {
    const { store, ids } = withSessions({ a: 'lab', b: 'lab', c: 'lab', d: 'prod' })
    expect(store.arrange('lab', [ids.c, ids.a, ids.b])).toBe(3)
    expect(places(store)).toEqual({ a: 'lab#1', b: 'lab#2', c: 'lab#0', d: 'prod#-' })
    expect(store.arrange('lab', [ids.c, ids.b, ids.a])).toBe(2)
    expect(places(store)).toEqual({ a: 'lab#2', b: 'lab#1', c: 'lab#0', d: 'prod#-' })
    expect(store.arrange('lab', [ids.c, ids.b, ids.a])).toBe(0)
  })

  it('moves a listed session in from another folder, at its place', () => {
    const { store, ids } = withSessions({ a: 'lab', b: 'lab', c: 'prod', d: '' })
    expect(store.arrange('lab', [ids.a, ids.c, ids.d, ids.b])).toBe(4)
    expect(places(store)).toEqual({ a: 'lab#0', b: 'lab#3', c: 'lab#1', d: 'lab#2' })
  })

  it('takes the place from a session of the folder that is not listed, and only of that folder', () => {
    const { store, ids } = withSessions({ a: 'lab', b: 'lab', c: 'prod' })
    store.arrange('lab', [ids.b, ids.a])
    store.arrange('prod', [ids.c])
    expect(store.arrange('lab', [ids.a])).toBe(2)
    expect(places(store)).toEqual({ a: 'lab#0', b: 'lab#-', c: 'prod#0' })
  })

  it('puts a folder back in name order for an empty list', () => {
    const { store, path, ids } = withSessions({ a: '', b: '', c: 'lab' })
    store.arrange('', [ids.b, ids.a])
    store.arrange('lab', [ids.c])
    expect(store.arrange('', [])).toBe(2)
    expect(places(store)).toEqual({ a: '#-', b: '#-', c: 'lab#0' })
    const before = readFileSync(path, 'utf8')
    expect(store.arrange('', [])).toBe(0)
    expect(readFileSync(path, 'utf8')).toBe(before)
  })

  it('ignores unknown ids and counts an id once', () => {
    const { store, ids } = withSessions({ a: 'lab', b: 'lab' })
    expect(store.arrange('lab', [ids.b, 'nope', ids.b, ids.a])).toBe(2)
    expect(places(store)).toEqual({ a: 'lab#1', b: 'lab#0' })
    expect(() => store.arrange('x'.repeat(101), [ids.a])).toThrow(/too long/)
  })

  it('keeps everything else of an arranged session, the secret included', () => {
    const { store } = setup()
    const saved = store.save({ ...base, kind: 'ssh', name: 'a', folder: 'lab', host: 'a.example.com', port: 2200, username: 'ops', secret: 'hunter2' })
    store.arrange('prod / web', [saved.id])
    expect(store.get(saved.id)).toMatchObject({ ...saved, folder: 'prod / web', order: 0 })
    expect(store.getSecret(saved.id)).toBe('hunter2')
  })

  it('keeps the place of an edited session, and drops it when the editor moves the session', () => {
    const { store, ids } = withSessions({ a: 'lab', b: 'lab' })
    store.arrange('lab', [ids.b, ids.a])
    const edit = (folder: string): unknown => store.save({ ...base, kind: 'ssh', id: ids.a, name: 'renamed', folder, host: 'a.example.com', port: 22 })
    edit('lab')
    expect(places(store)).toEqual({ renamed: 'lab#1', b: 'lab#0' })
    edit('prod')
    expect(places(store)).toEqual({ renamed: 'prod#-', b: 'lab#0' })
  })

  it('drops the place of a session that is moved to another folder', () => {
    const { store, ids } = withSessions({ a: 'lab', b: 'lab' })
    store.arrange('lab', [ids.b, ids.a])
    expect(store.setFolder([ids.a, ids.b], 'lab')).toBe(0)
    expect(store.setFolder([ids.a], 'prod')).toBe(1)
    expect(places(store)).toEqual({ a: 'prod#-', b: 'lab#0' })
  })

  it('keeps the order of a renamed folder', () => {
    const { store, ids } = withSessions({ a: 'lab', b: 'lab / eu' })
    store.arrange('lab', [ids.a])
    store.arrange('lab / eu', [ids.b])
    store.moveFolder('lab', 'test')
    expect(places(store)).toEqual({ a: 'test#0', b: 'test / eu#0' })
  })

  it('puts the placed sessions of a merged folder after the places of the folder it joins', () => {
    const { store, ids } = withSessions({ a0: 'a', a1: 'a', a2: 'a', b0: 'b', b1: 'b', bx: 'b' })
    store.arrange('a', [ids.a2, ids.a0, ids.a1])
    store.arrange('b', [ids.b1, ids.b0])
    expect(store.moveFolder('a', 'b')).toBe(3)
    expect(places(store)).toEqual({ a0: 'b#3', a1: 'b#4', a2: 'b#2', b0: 'b#1', b1: 'b#0', bx: 'b#-' })
  })

  it('gives up the places of sessions that join a folder kept in name order', () => {
    const { store, ids } = withSessions({ x: 'lab / eu', y: 'lab / eu', z: 'lab', w: 'lab / us' })
    store.arrange('lab / eu', [ids.y, ids.x])
    store.arrange('lab / us', [ids.w])
    expect(store.moveFolder('lab / eu', 'lab')).toBe(2)
    expect(places(store)).toEqual({ x: 'lab#-', y: 'lab#-', z: 'lab#-', w: 'lab / us#0' })
  })

  it('puts a copy at the place of the session it was made from', () => {
    const { store, ids } = withSessions({ a: 'lab', b: 'lab' })
    store.arrange('lab', [ids.b, ids.a])
    store.duplicate(ids.b)
    expect(places(store)).toEqual({ a: 'lab#1', b: 'lab#0', 'b copy': 'lab#0' })
  })

  it('reads a place that is not a number as none', () => {
    const { store, path, ids } = withSessions({ a: 'lab' })
    store.arrange('lab', [ids.a])
    writeFileSync(path, readFileSync(path, 'utf8').replace('"order": 0', '"order": "first"'))
    expect(store.list()[0].order).toBeUndefined()
  })
})
