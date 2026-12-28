import { describe, expect, it } from 'vitest'
import type { ImportErrorCode } from '@shared/sessionImport'
import { ImportError } from './importer'
import { royalTsxImporter } from './royalTsx'
import { doc, FILLER_PASSWORD, protectedDocument as encrypted, sampleDocument as sample } from './testDocument'
import { makeZip } from './testZip'

const parse = (data: Buffer | string) => royalTsxImporter.parse(typeof data === 'string' ? Buffer.from(data) : data)

function errorOf(data: Buffer | string): ImportErrorCode | 'no error' {
  try {
    parse(data)
  } catch (err) {
    if (err instanceof ImportError) return err.code
    throw err
  }
  return 'no error'
}

const ROOT = ['RoyalDocument', 'ID=doc', 'Name=Doc']

describe('Royal TSX importer — sample document', () => {
  const result = parse(sample)
  const byName = (name: string) => {
    const found = result.sessions.find((s) => s.name === name)
    if (!found) throw new Error(`no session ${name}`)
    return found
  }

  it('imports the SSH connections in the order Royal shows them', () => {
    expect(result.sessions.map((s) => s.name)).toEqual([
      'web-01',
      'web-02',
      'db-01',
      'lab-box',
      'lab-by-name',
      'lab-typed-login',
      'inherits',
      'no-login'
    ])
  })

  it('keeps nested folders as a path', () => {
    expect(byName('web-01').path).toEqual(['Connections', 'Production', 'Web'])
    expect(byName('db-01').path).toEqual(['Connections', 'Production'])
    expect(byName('inherits').path).toEqual(['Connections', 'Lab', 'Inherited'])
    expect(byName('no-login').path).toEqual(['Connections'])
  })

  it('reads host and port, also a port that is not 22', () => {
    expect(byName('web-01')).toMatchObject({ host: '192.0.2.10', port: 2222 })
    expect(byName('web-02')).toMatchObject({ host: '192.0.2.11', port: 22 })
    expect(byName('lab-box')).toMatchObject({ host: 'lab-box.example.net', port: 2200 })
  })

  it('takes user and key file from a shared credential used by two connections', () => {
    const shared = { username: 'deploy', auth: 'key', keyPath: '~/.ssh/id_deploy', needsPassword: false }
    expect(byName('web-01')).toMatchObject(shared)
    expect(byName('web-02')).toMatchObject(shared)
  })

  it('finds a shared credential by its name', () => {
    expect(byName('lab-by-name')).toMatchObject({ username: 'deploy', auth: 'key', keyPath: '~/.ssh/id_deploy' })
  })

  it('reads a login given on the connection itself', () => {
    expect(byName('lab-box')).toMatchObject({ username: 'ops', auth: 'key', keyPath: '~/.ssh/lab_ed25519' })
  })

  it('reads a login inherited from the folder', () => {
    expect(byName('inherits')).toMatchObject({ username: 'team', auth: 'key', keyPath: '~/.ssh/team_rsa' })
  })

  it('marks password logins and imports no password', () => {
    expect(byName('db-01')).toMatchObject({ username: 'dbadmin', auth: 'password', keyPath: '', needsPassword: true })
    expect(byName('lab-typed-login')).toMatchObject({ username: 'tester', auth: 'password', needsPassword: true })
    expect(result.sessions.filter((s) => s.needsPassword).map((s) => s.name)).toEqual(['db-01', 'lab-typed-login'])
    // The sample's stand-in for an encrypted password appears nowhere in the result.
    expect(sample.toString()).toContain(FILLER_PASSWORD)
    expect(JSON.stringify(result)).not.toContain(FILLER_PASSWORD)
  })

  it('falls back to the agent when the connection has no login', () => {
    expect(byName('no-login')).toMatchObject({ username: '', auth: 'agent', keyPath: '', needsPassword: false })
  })

  it('skips everything that is not SSH and says what it was', () => {
    expect(result.skipped).toEqual([
      { name: 'retired-host', type: 'SSH', reason: 'deleted' },
      { name: 'win-jump', type: 'RDP', reason: 'unsupported' },
      { name: 'lab-console', type: 'VNC', reason: 'unsupported' },
      { name: 'old-switch', type: 'Telnet', reason: 'unsupported' },
      { name: 'wiki', type: 'Web', reason: 'unsupported' },
      { name: 'ssh template', type: 'SSH', reason: 'template' },
      { name: 'console cable', type: 'Serial port', reason: 'unsupported' },
      { name: 'Ping', type: 'Command task', reason: 'unsupported' }
    ])
  })

  it('reads the same document from a zip archive', () => {
    expect(parse(makeZip([{ name: 'Document.rtsz', data: sample }]))).toEqual(result)
    const withOthers = makeZip([
      { name: 'notes.txt', data: Buffer.from('not the document') },
      { name: 'Document.rtsz', data: sample }
    ])
    expect(parse(withOthers)).toEqual(result)
  })

  it('reads a document written with CRLF and empty elements, as Royal TS for Windows does', () => {
    const windows = sample.toString().replace(/\n/g, '\r\n').replace('<RoyalTrash>', '<RoyalTrash>\r\n    <Description />')
    expect(parse(windows)).toEqual(result)
    expect(parse(sample.toString().replace('<SaveOption>2</SaveOption>', '<SaveOption>2</SaveOption><PasswordHash /><LockdownPasswordHash />'))).toEqual(
      result
    )
  })
})

describe('Royal TSX importer — protected documents', () => {
  it('refuses a document that carries a password hash', () => {
    expect(errorOf(encrypted)).toBe('encrypted')
    expect(errorOf(makeZip([{ name: 'Document.rtsz', data: encrypted }]))).toBe('encrypted')
  })

  it('refuses a document with a lockdown password', () => {
    expect(errorOf(doc([...ROOT, `LockdownPasswordHash=${FILLER_PASSWORD}`]))).toBe('encrypted')
  })

  it('refuses an encrypted archive entry', () => {
    expect(errorOf(makeZip([{ name: 'Document.rtsz', data: sample, flags: 1 }]))).toBe('encrypted')
  })

  it('does not take a file that is not text for a document', () => {
    const noise = Buffer.from(Array.from({ length: 4096 }, (_, i) => (i * 197 + 91) % 256))
    expect(errorOf(noise)).toBe('unrecognized')
  })
})

describe('Royal TSX importer — details of the mapping', () => {
  const ssh = (...props: string[]): string[] => ['RoyalSSHConnection', 'ID=c1', 'Name=box', 'ParentID=doc', ...props]
  const only = (...objects: string[][]) => {
    const result = parse(doc(ROOT, ...objects))
    expect(result.sessions).toHaveLength(1)
    return result.sessions[0]
  }

  it('uses the host as the name when there is none', () => {
    expect(only(['RoyalSSHConnection', 'ID=c1', 'ParentID=doc', 'URI=198.51.100.7']).name).toBe('198.51.100.7')
  })

  it('defaults to port 22 when the port is missing or not a port', () => {
    expect(only(ssh('URI=h.example.com')).port).toBe(22)
    expect(only(ssh('URI=h.example.com', 'Port=0')).port).toBe(22)
    expect(only(ssh('URI=h.example.com', 'Port=70000')).port).toBe(22)
    expect(only(ssh('URI=h.example.com', 'Port=abc')).port).toBe(22)
  })

  it('never takes a password out of the address', () => {
    const session = only(ssh(`URI=ssh://admin:${FILLER_PASSWORD}@h.example.com:2022/x`))
    expect(session).toMatchObject({ host: 'h.example.com', port: 2022, username: 'admin' })
    expect(JSON.stringify(session)).not.toContain(FILLER_PASSWORD)
    const slashed = only(ssh(`URI=ssh://u:${FILLER_PASSWORD}/${FILLER_PASSWORD}@h.example.com`))
    expect(slashed).toMatchObject({ host: 'h.example.com', username: 'u' })
    expect(JSON.stringify(slashed)).not.toContain(FILLER_PASSWORD)
  })

  it('skips an address it does not understand rather than guessing a host', () => {
    for (const uri of ['host:', 'h.example.com:abc', '[::1]:22x', 'ssh:host', 'a:b:c']) {
      const result = parse(doc(ROOT, ssh(`URI=${uri}`)))
      expect(result.sessions).toEqual([])
      expect(result.skipped).toEqual([{ name: 'box', type: 'SSH', reason: 'invalid' }])
    }
  })

  it('tolerates a scheme, a user, a port and a path around the host', () => {
    expect(only(ssh('URI=ssh://admin@h.example.com:2022/home'))).toMatchObject({ host: 'h.example.com', port: 2022, username: 'admin' })
    expect(only(ssh('URI=[2001:db8::1]:2022'))).toMatchObject({ host: '2001:db8::1', port: 2022 })
    expect(only(ssh('URI=2001:db8::1'))).toMatchObject({ host: '2001:db8::1', port: 22 })
    expect(only(ssh('URI=h.example.com:2022', 'Port=2023')).port).toBe(2023)
  })

  it('ignores a credential reference the mode does not ask for', () => {
    const cred = ['RoyalCredential', 'ID=k1', 'Name=key', 'UserName=deploy', 'PrivateKeyPath=~/.ssh/k']
    expect(only(ssh('URI=h', 'CredentialId=k1'), cred)).toMatchObject({ username: '', auth: 'agent' })
    expect(only(ssh('URI=h', 'CredentialId=k1', 'CredentialMode=0'), cred)).toMatchObject({ username: '', auth: 'agent' })
    expect(only(ssh('URI=h', 'CredentialId=k1', 'CredentialMode=3'), cred)).toMatchObject({ username: 'deploy', auth: 'key' })
  })

  it('survives references that lead nowhere', () => {
    expect(only(ssh('URI=h', 'CredentialMode=3', 'CredentialId=missing'))).toMatchObject({ username: '', auth: 'agent' })
    expect(only(ssh('URI=h', 'CredentialMode=3', 'CredentialId=00000000-0000-0000-0000-000000000000')).auth).toBe('agent')
    expect(only(ssh('URI=h', 'CredentialMode=4', 'CredentialName=missing')).auth).toBe('agent')
    expect(only(['RoyalSSHConnection', 'ID=c1', 'Name=box', 'ParentID=gone', 'URI=h', 'CredentialMode=1']).path).toEqual([])
  })

  it('does not follow a credential id to something that is not a credential', () => {
    expect(only(ssh('URI=h', 'CredentialMode=3', 'CredentialId=doc')).username).toBe('')
  })

  it('walks up through several folders for an inherited login', () => {
    const result = parse(
      doc(
        [...ROOT, 'CredentialMode=2', 'CredentialUsername=top'],
        ['RoyalFolder', 'ID=f1', 'Name=Outer', 'ParentID=doc', 'CredentialMode=1'],
        ['RoyalFolder', 'ID=f2', 'Name=Inner', 'ParentID=f1', 'CredentialFromParent=True'],
        ['RoyalSSHConnection', 'ID=c1', 'Name=box', 'ParentID=f2', 'URI=h', 'CredentialMode=1']
      )
    )
    expect(result.sessions[0]).toMatchObject({ username: 'top', path: ['Outer', 'Inner'] })
  })

  it('does not loop on folders that contain each other', () => {
    const result = parse(
      doc(
        ROOT,
        ['RoyalFolder', 'ID=f1', 'Name=A', 'ParentID=f2', 'CredentialMode=1'],
        ['RoyalFolder', 'ID=f2', 'Name=B', 'ParentID=f1', 'CredentialMode=1'],
        ['RoyalSSHConnection', 'ID=c1', 'Name=box', 'ParentID=f1', 'URI=h', 'CredentialMode=1'],
        ['RoyalSSHConnection', 'ID=c2', 'Name=self', 'ParentID=c2', 'URI=h', 'CredentialMode=1']
      )
    )
    expect(result.sessions.map((s) => [s.name, s.path, s.username])).toEqual([
      ['self', [], ''],
      ['box', ['B', 'A'], '']
    ])
  })

  it('reports a key that is embedded in the document instead of importing it', () => {
    const cred = ['RoyalCredential', 'ID=k1', 'Name=key', 'UserName=deploy', 'PrivateKeyMode=1', `PrivateKeyContent=${FILLER_PASSWORD}`, 'PrivateKeyPath=~/old']
    const session = only(ssh('URI=h', 'CredentialMode=3', 'CredentialId=k1'), cred)
    expect(session).toMatchObject({ username: 'deploy', auth: 'agent', keyPath: '', embeddedKey: true, needsPassword: false })
    expect(JSON.stringify(session)).not.toContain('AAAA')
  })

  it('prefers the key over the password when a login has both', () => {
    const cred = ['RoyalCredential', 'ID=k1', 'Name=key', 'UserName=deploy', 'PrivateKeyPath=~/.ssh/k', `Password=${FILLER_PASSWORD}`]
    expect(only(ssh('URI=h', 'CredentialMode=3', 'CredentialId=k1'), cred)).toMatchObject({ auth: 'key', needsPassword: false })
  })

  it('reads the key file set on the connection when the login has none', () => {
    expect(only(ssh('URI=h', 'PrivateKeyPath=~/.ssh/own'))).toMatchObject({ auth: 'key', keyPath: '~/.ssh/own' })
  })

  it('decodes XML entities in names', () => {
    expect(only(['RoyalSSHConnection', 'ID=c1', 'ParentID=doc', 'URI=h', 'Name=a &amp; b &lt;prod&gt;']).name).toBe('a & b <prod>')
  })

  it('removes control characters', () => {
    expect(only(['RoyalSSHConnection', 'ID=c1', 'ParentID=doc', 'URI=h', 'Name=one&#10;two&#9;three']).name).toBe('one two three')
  })

  it('skips a connection without a host, and anything under a deleted folder', () => {
    const result = parse(
      doc(
        ROOT,
        ['RoyalTrash', 'ID=trash', 'ParentID=doc'],
        ['RoyalFolder', 'ID=old', 'Name=Old', 'ParentID=trash'],
        ['RoyalSSHConnection', 'ID=c1', 'Name=gone', 'ParentID=old', 'URI=h'],
        ['RoyalRDSConnection', 'ID=c2', 'Name=gone too', 'ParentID=old', 'URI=h'],
        ['RoyalSSHConnection', 'ID=c3', 'Name=empty', 'ParentID=doc'],
        ['RoyalMadeUpConnection', 'ID=c4', 'Name=new kind', 'ParentID=doc']
      )
    )
    expect(result.sessions).toEqual([])
    expect(result.skipped).toEqual([
      { name: 'gone', type: 'SSH', reason: 'deleted' },
      { name: 'gone too', type: 'RDP', reason: 'deleted' },
      { name: 'empty', type: 'SSH', reason: 'no-host' },
      { name: 'new kind', type: 'MadeUp', reason: 'unsupported' }
    ])
  })

  it('keeps long folder names within what a session can hold', () => {
    const session = only(['RoyalFolder', 'ID=f1', `Name=${'F'.repeat(250)}`, 'ParentID=doc'], ['RoyalSSHConnection', 'ID=c1', 'Name=box', 'ParentID=f1', 'URI=h'])
    expect(session.path).toEqual(['F'.repeat(100)])
  })

  it('does not import what may sit in the trash above more folders than it follows', () => {
    const folders = Array.from({ length: 80 }, (_, i) => ['RoyalFolder', `ID=f${i}`, `Name=F${i}`, `ParentID=${i === 0 ? 'trash' : `f${i - 1}`}`])
    const result = parse(doc(ROOT, ['RoyalTrash', 'ID=trash', 'ParentID=doc'], ...folders, ['RoyalSSHConnection', 'ID=c1', 'Name=deep', 'ParentID=f79', 'URI=h']))
    expect(result.sessions).toEqual([])
    expect(result.skipped).toEqual([{ name: 'deep', type: 'SSH', reason: 'invalid' }])
  })

  it('treats element names that are also object properties as plain unknown types', () => {
    const result = parse(
      '<RTSZDocument><toString/><constructor><Name>x</Name></constructor><__proto__><Name>y</Name></__proto__><hasOwnProperty/></RTSZDocument>'
    )
    expect(result.sessions).toEqual([])
    expect(result.skipped).toEqual([
      { name: 'toString', type: 'toString', reason: 'unsupported' },
      { name: 'x', type: 'constructor', reason: 'unsupported' },
      { name: 'y', type: '__proto__', reason: 'unsupported' },
      { name: 'hasOwnProperty', type: 'hasOwnProperty', reason: 'unsupported' }
    ])
    expect(() => structuredClone(result)).not.toThrow()
  })

  it('returns nothing for a document without connections', () => {
    expect(parse(doc(ROOT))).toEqual({ sessions: [], skipped: [] })
    expect(parse('<RTSZDocument />')).toEqual({ sessions: [], skipped: [] })
  })
})

describe('Royal TSX importer — hostile and broken input', () => {
  it.each([
    ['an empty file', ''],
    ['plain text', 'Host web\n  HostName 192.0.2.1\n'],
    ['JSON', '{"Objects":[]}'],
    ['another XML document', '<?xml version="1.0"?><plist><dict/></plist>']
  ])('does not recognise %s', (_what, source) => {
    expect(errorOf(source)).toBe('unrecognized')
  })

  it('reports a truncated document as malformed', () => {
    expect(errorOf(sample.subarray(0, sample.length - 200))).toBe('malformed')
    expect(errorOf(sample.subarray(0, 500))).toBe('malformed')
  })

  it('refuses a document with a DTD', () => {
    const withDtd = sample.toString().replace('<RTSZDocument>', '<!DOCTYPE RTSZDocument [<!ENTITY x SYSTEM "file:///etc/passwd">]>\n<RTSZDocument>')
    expect(errorOf(withDtd)).toBe('malformed')
  })

  it('refuses a file over the size limit before parsing it', () => {
    expect(errorOf(Buffer.alloc(royalTsxImporter.maxBytes + 1, 0x20))).toBe('too-large')
  })

  it('refuses a zip bomb', () => {
    const bomb = makeZip([{ name: 'Document.rtsz', data: Buffer.alloc(40 * 1024 * 1024, 0x20), declaredSize: 1000 }])
    expect(bomb.length).toBeLessThan(64 * 1024)
    expect(errorOf(bomb)).toBe('too-large')
  })

  it('refuses an archive that declares more than the limit or holds too many files', () => {
    const big = Buffer.alloc(20 * 1024 * 1024, 0x20)
    expect(errorOf(makeZip([{ name: 'a.rtsz', data: big }, { name: 'b.rtsz', data: big }]))).toBe('too-large')
    expect(errorOf(makeZip(Array.from({ length: 65 }, (_, i) => ({ name: `${i}.rtsz`, data: Buffer.from('<RTSZDocument/>') }))))).toBe('too-large')
  })

  it('refuses a damaged or empty archive', () => {
    const zip = makeZip([{ name: 'Document.rtsz', data: sample }])
    expect(errorOf(zip.subarray(0, zip.length - 30))).toBe('archive')
    expect(errorOf(makeZip([]))).toBe('unrecognized')
  })

  it('refuses a document with more objects than a real one can hold', () => {
    expect(errorOf(`<RTSZDocument>${'<x/>'.repeat(50_001)}</RTSZDocument>`)).toBe('too-large')
    expect(errorOf(`<RTSZDocument>${'<x/>'.repeat(50_000)}</RTSZDocument>`)).toBe('no error')
  })

  it('refuses a flood of entity references, packed or not', () => {
    const flood = Buffer.from(`<RTSZDocument><RoyalFolder><Name>${'&lt;'.repeat(300_000)}</Name></RoyalFolder></RTSZDocument>`)
    expect(errorOf(flood)).toBe('too-large')
    expect(errorOf(makeZip([{ name: 'Document.rtsz', data: Buffer.concat([Buffer.from('<RTSZDocument>'), Buffer.alloc(30 * 1024 * 1024, '&')]) }]))).toBe(
      'malformed'
    )
  })

  it('refuses a document with more connections than can be imported', () => {
    const many = Array.from({ length: 5001 }, (_, i) => ['RoyalSSHConnection', `ID=c${i}`, `Name=n${i}`, 'ParentID=doc', `URI=h${i}.example.com`])
    expect(errorOf(doc(ROOT, ...many))).toBe('too-large')
  })
})
