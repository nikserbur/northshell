import { execFileSync } from 'node:child_process'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { ImportedSession } from '@shared/sessionImport'
import type { SessionConfig } from '@shared/types'
import { IMPORTERS, ImportError, importFile, previewImport, validateImport, type Importer } from './index'
import { protectedDocument, sampleDocument } from './testDocument'

const royal = IMPORTERS['royal-tsx']
const dir = (): string => mkdtempSync(join(tmpdir(), 'import-'))

function written(name: string, data: Buffer): string {
  const path = join(dir(), name)
  writeFileSync(path, data)
  return path
}

async function errorOf(run: Promise<unknown>): Promise<string> {
  try {
    await run
  } catch (err) {
    if (err instanceof ImportError) return err.code
    throw err
  }
  return 'no error'
}

const session: ImportedSession = {
  name: 'box',
  host: 'box.example.com',
  port: 22,
  username: 'ops',
  auth: 'agent',
  keyPath: '',
  path: ['Lab'],
  needsPassword: false,
  embeddedKey: false
}

describe('importFile', () => {
  it('reads a document from disk', async () => {
    const result = await importFile(royal, written('sample.rtsz', sampleDocument))
    expect(result.sessions).toHaveLength(8)
    expect(result.skipped).toHaveLength(8)
  })

  it('refuses a file over the limit without reading it', async () => {
    const path = join(dir(), 'big.rtsz')
    writeFileSync(path, Buffer.alloc(4096, 0x20))
    let parsed = false
    const tiny: Importer = {
      ...royal,
      maxBytes: 4095,
      parse: () => {
        parsed = true
        return { sessions: [], skipped: [] }
      }
    }
    expect(await errorOf(importFile(tiny, path))).toBe('too-large')
    expect(parsed).toBe(false)
    expect(await errorOf(importFile({ ...tiny, maxBytes: 4096 }, path))).toBe('no error')
  })

  it('refuses what is not a readable file', async () => {
    const folder = dir()
    expect(await errorOf(importFile(royal, folder))).toBe('unreadable')
    expect(await errorOf(importFile(royal, join(folder, 'missing.rtsz')))).toBe('unreadable')
  })

  it('turns away a pipe without waiting for a writer', async () => {
    const path = join(dir(), 'pipe.rtsz')
    execFileSync('mkfifo', [path])
    const started = performance.now()
    expect(await errorOf(importFile(royal, path))).toBe('unreadable')
    expect(performance.now() - started).toBeLessThan(1000)
  })

  it('reads an empty file as not a document', async () => {
    const path = join(dir(), 'empty.rtsz')
    writeFileSync(path, '')
    expect(await errorOf(importFile(royal, path))).toBe('unrecognized')
  })

  it('passes the importer errors on', async () => {
    const path = join(dir(), 'notes.rtsz')
    writeFileSync(path, 'just some notes')
    expect(await errorOf(importFile(royal, path))).toBe('unrecognized')
    expect(await errorOf(importFile(royal, written('protected.rtsz', protectedDocument)))).toBe('encrypted')
  })
})

describe('validateImport', () => {
  it('keeps valid sessions and trims them', () => {
    const result = validateImport({ sessions: [{ ...session, name: '  box  ' }], skipped: [] })
    expect(result).toEqual({ sessions: [session], skipped: [] })
  })

  it('drops skipped items that are not what they should be', () => {
    const odd = [{ name: 'x', type: {}, reason: 'unsupported' }, { name: 'y', type: 'RDP', reason: 'because' }, { name: 'ok', type: 'VNC', reason: 'unsupported' }]
    const result = validateImport({ sessions: [], skipped: odd as never })
    expect(result.skipped).toEqual([{ name: 'ok', type: 'VNC', reason: 'unsupported' }])
  })

  it.each([
    ['a host with a space', { host: 'bad host' }],
    ['a host with shell characters', { host: 'h;rm -rf ~' }],
    ['an empty host', { host: '' }],
    ['a port out of range', { port: 0 }],
    ['an overlong user name', { username: 'u'.repeat(65) }],
    ['an overlong key path', { keyPath: `/${'k'.repeat(1024)}` }],
    ['an unknown auth method', { auth: 'kerberos' }],
    ['an empty name', { name: '   ' }]
  ])('moves %s to the skipped list', (_what, change) => {
    const bad = { ...session, ...change } as ImportedSession
    const result = validateImport({ sessions: [session, bad], skipped: [{ name: 'rdp', type: 'RDP', reason: 'unsupported' }] })
    expect(result.sessions).toEqual([session])
    expect(result.skipped).toEqual([
      { name: 'rdp', type: 'RDP', reason: 'unsupported' },
      { name: bad.name, type: 'SSH', reason: 'invalid' }
    ])
  })
})

describe('previewImport', () => {
  const sample = written('sample.rtsz', sampleDocument)
  const saved = (host: string, port: number, username: string, kind: SessionConfig['kind'] = 'ssh'): SessionConfig => ({
    id: `${host}:${port}`,
    kind,
    name: host,
    folder: '',
    host,
    port,
    username,
    auth: 'agent',
    keyPath: '',
    color: '#5eead4',
    startupCommand: '',
    monitoring: true,
    sftp: true,
    baseUrl: '',
    headers: '',
    insecure: false,
    hasSecret: false,
    createdAt: 0,
    lastUsedAt: 0,
    useCount: 0
  })

  it('marks sessions with the same host, port and user as an existing one', async () => {
    const existing = [
      saved('192.0.2.10', 2222, 'deploy'),
      saved('192.0.2.11', 22, 'someone-else'),
      saved('DB-01.example.com', 22, 'dbadmin'),
      saved('192.0.2.30', 2200, 'deploy'),
      saved('192.0.2.31', 22, 'tester', 'http')
    ]
    const result = await previewImport(royal, sample, existing, '')
    if (!result.ok) throw new Error(result.error)
    expect(result).toMatchObject({ source: 'royal-tsx', fileName: 'sample.rtsz' })
    expect(result.sessions.filter((s) => s.duplicate).map((s) => s.name)).toEqual(['web-01', 'db-01'])
    expect(result.skipped).toHaveLength(8)
  })

  it('fills in the default user where the document names none, also for the comparison', async () => {
    const result = await previewImport(royal, sample, [saved('bastion.example.org', 22, 'me')], 'me')
    if (!result.ok) throw new Error(result.error)
    expect(result.sessions.find((s) => s.name === 'no-login')).toMatchObject({ username: 'me', duplicate: true })
    expect(result.sessions.find((s) => s.name === 'web-01')).toMatchObject({ username: 'deploy', duplicate: false })
  })

  it('compares a saved session without a user as the default user it connects as', async () => {
    const existing = [saved('bastion.example.org', 22, ''), saved('[192.0.2.10]', 2222, 'deploy')]
    const result = await previewImport(royal, sample, existing, 'me')
    if (!result.ok) throw new Error(result.error)
    expect(result.sessions.filter((s) => s.duplicate).map((s) => s.name)).toEqual(['web-01', 'no-login'])
  })

  it('reports an importer that throws as a damaged file', async () => {
    const broken: Importer = { ...royal, parse: () => { throw new TypeError('bug') } }
    const quiet = console.error
    console.error = () => undefined
    try {
      expect(await previewImport(broken, sample, [], '')).toMatchObject({ ok: false, error: 'malformed' })
    } finally {
      console.error = quiet
    }
  })

  it('reports a file that cannot be imported instead of throwing', async () => {
    const protectedDoc = written('protected.rtsz', protectedDocument)
    expect(await previewImport(royal, protectedDoc, [], '')).toEqual({
      ok: false,
      source: 'royal-tsx',
      fileName: 'protected.rtsz',
      error: 'encrypted'
    })
    expect(await previewImport(royal, join(dir(), 'missing.rtsz'), [], '')).toMatchObject({ ok: false, error: 'unreadable' })
  })
})
