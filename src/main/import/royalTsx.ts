import { isIPv6 } from 'node:net'
import { MAX_IMPORT_SESSIONS, type ImportedSession, type SkippedItem } from '@shared/sessionImport'
import { ImportError, type ImportParseResult, type Importer } from './importer'
import { XmlError, parseXml, type XmlElement } from './xml'
import { ZipError, isZip, listZip, readZipEntry, type ZipLimits } from './zip'

/**
 * Royal TSX / Royal TS documents (.rtsz). The format is described in docs/import-formats/royal-tsx.md:
 * XML with a flat list of objects under `RTSZDocument`, linked by `ID` and `ParentID`.
 *
 * Only SSH connections become sessions. Passwords are never read: Royal stores them encrypted and
 * nothing here decrypts anything. A document protected with a password is refused as a whole.
 */

const MAX_FILE_BYTES = 16 * 1024 * 1024
const ZIP_LIMITS: ZipLimits = { maxEntries: 64, maxTotalBytes: 32 * 1024 * 1024 }
const ZIPPED_DOCUMENT = 'Document.rtsz'
const MAX_ANCESTORS = 64
/** A 16 MiB document cannot hold more real objects than this; it bounds the work and the skipped list. */
const MAX_OBJECTS = 50_000
const MAX_NAME = 100
const ZERO_ID = '00000000-0000-0000-0000-000000000000'

/** Objects that organise the document and are never reported as skipped. */
const STRUCTURAL = new Set(['RoyalDocument', 'RoyalFolder', 'RoyalTrash', 'RoyalCredential', 'RoyalApplicationSetting'])

const TYPE_LABELS = new Map(
  Object.entries({
    RoyalRDSConnection: 'RDP',
    RoyalVNCConnection: 'VNC',
    RoyalWebConnection: 'Web',
    RoyalFileTransferConnection: 'File transfer',
    RoyalTeamViewerConnection: 'TeamViewer',
    RoyalAppConnection: 'External application',
    RoyalPowerShellConnection: 'PowerShell',
    RoyalPerformanceConnection: 'Performance',
    RoyalWindowsEventsConnection: 'Windows Events',
    RoyalWindowsProcessesConnection: 'Windows Processes',
    RoyalWindowsServicesConnection: 'Windows Services',
    RoyalTerminalServicesConnection: 'Terminal Services',
    RoyalHyperVConnection: 'Hyper-V',
    RoyalVMwareConnection: 'VMware',
    RoyalDynamicFolder: 'Dynamic folder',
    RoyalDynamicCredential: 'Dynamic credential',
    RoyalInformation: 'Information',
    RoyalToDo: 'To-do',
    RoyalCommandTask: 'Command task',
    RoyalKeySequenceTask: 'Key sequence task',
    RoyalSecureGateway: 'Secure Gateway',
    RoyalRDSGateway: 'Remote Desktop Gateway',
    RoyalManagementEndpoint: 'Royal Server'
  })
)

interface RoyalObject {
  type: string
  id: string
  parentId: string
  props: Map<string, string>
}

interface Login {
  username: string
  keyPath: string
  hasPassword: boolean
  embeddedKey: boolean
}

const NO_LOGIN: Login = { username: '', keyPath: '', hasPassword: false, embeddedKey: false }

/** Control characters have no place in a name, a host or a path, wherever the document got them from. */
function clean(value: string | undefined): string {
  return (value ?? '').replace(/[\x00-\x1f\x7f]+/g, ' ').trim()
}

function typeLabel(type: string): string {
  return TYPE_LABELS.get(type) ?? (type.replace(/^Royal/, '').replace(/Connection$/, '') || type).slice(0, 40)
}

function toObject(element: XmlElement): RoyalObject {
  const props = new Map<string, string>()
  for (const child of element.children) {
    if (!props.has(child.name)) props.set(child.name, child.text.trim())
  }
  return { type: element.name, id: props.get('ID') ?? '', parentId: props.get('ParentID') ?? '', props }
}

function isTrue(value: string | undefined): boolean {
  return value?.toLowerCase() === 'true'
}

function validPort(value: string | undefined): number | undefined {
  if (!value || !/^\d{1,5}$/.test(value)) return undefined
  const port = Number(value)
  return port >= 1 && port <= 65535 ? port : undefined
}

/**
 * `URI` is normally a bare host; a scheme, a user, a port or a path around it are tolerated.
 * A password written into the address (`user:password@host`) is dropped like every other password.
 */
function parseTarget(uri: string): { host: string; port?: number; username: string } {
  let rest = uri.replace(/^[a-z][a-z0-9+.-]*:\/\//i, '')
  let username = ''
  const at = rest.lastIndexOf('@')
  if (at >= 0) {
    username = rest.slice(0, at).split(':')[0]
    rest = rest.slice(at + 1)
  }
  rest = rest.split(/[/?#]/)[0]
  const bracketed = /^\[([^\]]+)\](?::(\d+))?$/.exec(rest)
  if (bracketed) return { host: bracketed[1], port: validPort(bracketed[2]), username }
  const withPort = /^([^:]+):(\d+)$/.exec(rest)
  if (withPort) return { host: withPort[1], port: validPort(withPort[2]), username }
  return { host: rest, username }
}

/** A colon belongs in an IPv6 address and nowhere else; whatever else carries one was not understood. */
function plausibleHost(host: string): boolean {
  return !host.includes(':') || isIPv6(host)
}

class RoyalDocument {
  private readonly byId = new Map<string, RoyalObject>()
  private readonly credentialsByName = new Map<string, RoyalObject>()
  private readonly trashIds = new Set<string>()

  constructor(private readonly objects: RoyalObject[]) {
    for (const obj of objects) {
      if (obj.id && !this.byId.has(obj.id)) this.byId.set(obj.id, obj)
      if (obj.type === 'RoyalTrash' && obj.id) this.trashIds.add(obj.id)
      if (obj.type === 'RoyalCredential') {
        const name = obj.props.get('Name') ?? ''
        if (name && !this.credentialsByName.has(name)) this.credentialsByName.set(name, obj)
      }
    }
  }

  /** A document password leaves a hash on the document object; without one the element is empty or absent. */
  isProtected(): boolean {
    return this.objects.some(
      (obj) => obj.type === 'RoyalDocument' && Boolean(obj.props.get('PasswordHash') || obj.props.get('LockdownPasswordHash'))
    )
  }

  /**
   * Containers of an object from the top down. Stops at a broken or circular chain; `complete` is false
   * when the chain is longer than any real document nests, so that what lies above stays unknown.
   */
  private ancestors(obj: RoyalObject): { chain: RoyalObject[]; complete: boolean } {
    const chain: RoyalObject[] = []
    const seen = new Set<RoyalObject>([obj])
    let current = this.byId.get(obj.parentId)
    while (current && !seen.has(current)) {
      if (chain.length >= MAX_ANCESTORS) return { chain, complete: false }
      seen.add(current)
      chain.unshift(current)
      current = this.byId.get(current.parentId)
    }
    return { chain, complete: true }
  }

  private credential(obj: RoyalObject): Login {
    const embedded = obj.props.get('PrivateKeyMode') === '1' && Boolean(obj.props.get('PrivateKeyContent'))
    return {
      username: obj.props.get('UserName') ?? '',
      keyPath: embedded ? '' : (obj.props.get('PrivateKeyPath') ?? ''),
      hasPassword: Boolean(obj.props.get('Password')),
      embeddedKey: embedded
    }
  }

  /** Follows `CredentialMode`: nothing, the parent's login, a login of its own, or a shared credential. */
  private login(obj: RoyalObject, hops = 0): Login {
    const props = obj.props
    const mode = isTrue(props.get('CredentialFromParent')) ? '1' : (props.get('CredentialMode') ?? '0')
    if (mode === '1') {
      const parent = this.byId.get(obj.parentId)
      return parent && parent !== obj && hops < MAX_ANCESTORS ? this.login(parent, hops + 1) : NO_LOGIN
    }
    if (mode === '2') {
      const embedded = props.get('CredentialKeyMode') === '1' && Boolean(props.get('CredentialKeyContent'))
      return {
        username: props.get('CredentialUsername') ?? '',
        keyPath: embedded ? '' : (props.get('CredentialKeyFile') ?? ''),
        hasPassword: Boolean(props.get('CredentialPassword')),
        embeddedKey: embedded
      }
    }
    if (mode === '3') {
      const id = props.get('CredentialId') ?? ''
      const target = id && id !== ZERO_ID ? this.byId.get(id) : undefined
      return target?.type === 'RoyalCredential' ? this.credential(target) : NO_LOGIN
    }
    if (mode === '4') {
      const target = this.credentialsByName.get(props.get('CredentialName') ?? '')
      return target ? this.credential(target) : NO_LOGIN
    }
    return NO_LOGIN
  }

  read(): ImportParseResult {
    const sessions: { session: ImportedSession; order: number[] }[] = []
    const skipped: SkippedItem[] = []

    for (const obj of this.objects) {
      if (STRUCTURAL.has(obj.type)) continue
      const { chain, complete } = this.ancestors(obj)
      const name = clean(obj.props.get('Name'))
      const skip = (type: string, reason: SkippedItem['reason']): void => {
        skipped.push({ name: (name || clean(obj.props.get('URI')) || typeLabel(obj.type)).slice(0, MAX_NAME), type, reason })
      }

      if (chain.some((a) => this.trashIds.has(a.id))) {
        skip(obj.type === 'RoyalSSHConnection' ? 'SSH' : typeLabel(obj.type), 'deleted')
        continue
      }
      if (obj.type !== 'RoyalSSHConnection') {
        skip(typeLabel(obj.type), 'unsupported')
        continue
      }
      // Royal keeps Telnet and serial consoles in the same object type as SSH.
      const connectionType = (obj.props.get('ConnectionType') ?? '').toLowerCase()
      if (isTrue(obj.props.get('IsSerialPortConnection')) || connectionType.startsWith('serial')) {
        skip('Serial port', 'unsupported')
        continue
      }
      if (isTrue(obj.props.get('IsTelnetConnection')) || connectionType.startsWith('telnet')) {
        skip('Telnet', 'unsupported')
        continue
      }
      if (connectionType && !connectionType.startsWith('ssh')) {
        skip((obj.props.get('ConnectionType') ?? '').split(';').pop()?.slice(0, 40) || 'Terminal', 'unsupported')
        continue
      }
      if (isTrue(obj.props.get('IsConnectionTemplate'))) {
        skip('SSH', 'template')
        continue
      }
      const target = parseTarget(clean(obj.props.get('URI')))
      if (!target.host) {
        skip('SSH', 'no-host')
        continue
      }
      // Without the whole chain of folders nobody can tell whether the connection sits in the trash.
      if (!complete || !plausibleHost(target.host)) {
        skip('SSH', 'invalid')
        continue
      }

      const login = this.login(obj)
      const keyPath = clean(login.keyPath) || (login.embeddedKey ? '' : clean(obj.props.get('PrivateKeyPath')))
      const needsPassword = !keyPath && login.hasPassword
      sessions.push({
        session: {
          name: (name || target.host).slice(0, MAX_NAME),
          host: target.host,
          port: validPort(obj.props.get('Port')) ?? target.port ?? 22,
          username: clean(login.username) || clean(target.username),
          auth: keyPath ? 'key' : needsPassword ? 'password' : 'agent',
          keyPath,
          path: chain
            .filter((a) => a.type !== 'RoyalDocument')
            .map((a) => clean(a.props.get('Name')).slice(0, MAX_NAME).trim())
            .filter(Boolean),
          needsPassword,
          embeddedKey: login.embeddedKey && !keyPath
        },
        order: [...chain, obj].map((o) => Number(o.props.get('PositionNr')) || 0)
      })
      if (sessions.length > MAX_IMPORT_SESSIONS) throw new ImportError('too-large', 'The document holds too many connections')
    }

    // Royal shows siblings by PositionNr; the file usually has that order already, but nothing promises it.
    sessions.sort((a, b) => {
      for (let i = 0; i < Math.min(a.order.length, b.order.length); i++) {
        if (a.order[i] !== b.order[i]) return a.order[i] - b.order[i]
      }
      return a.order.length - b.order.length
    })
    return { sessions: sessions.map((s) => s.session), skipped }
  }
}

/** The XML itself, or the XML taken out of the zip archive some Royal versions write. */
function documentBytes(data: Buffer): Buffer {
  if (!isZip(data)) return data
  try {
    const entries = listZip(data, ZIP_LIMITS).filter((e) => !e.name.endsWith('/'))
    const entry = entries.find((e) => e.name === ZIPPED_DOCUMENT) ?? entries.find((e) => /\.rtsz$/i.test(e.name)) ?? entries[0]
    if (!entry) throw new ImportError('unrecognized', 'The archive is empty')
    return readZipEntry(data, entry, ZIP_LIMITS)
  } catch (err) {
    if (!(err instanceof ZipError)) throw err
    if (err.code === 'encrypted') throw new ImportError('encrypted', err.message)
    throw new ImportError(err.code === 'limit' ? 'too-large' : 'archive', err.message)
  }
}

function parse(data: Buffer): ImportParseResult {
  if (data.length > MAX_FILE_BYTES) throw new ImportError('too-large', 'The file is too large')
  const bytes = documentBytes(data)

  let text: string
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch {
    // Not text at all. A document saved with "Encrypt complete file" is expected to look like this.
    throw new ImportError('unrecognized', 'The file is not text')
  }
  if (!/^\s*</.test(text)) throw new ImportError('unrecognized', 'The file is not XML')

  let root: XmlElement
  try {
    root = parseXml(text)
  } catch (err) {
    if (err instanceof XmlError) throw new ImportError(err.code === 'limit' ? 'too-large' : 'malformed', err.message)
    throw err
  }
  if (root.name !== 'RTSZDocument') throw new ImportError('unrecognized', 'The root element is not RTSZDocument')

  if (root.children.length > MAX_OBJECTS) throw new ImportError('too-large', 'The document holds too many objects')
  const document = new RoyalDocument(root.children.map(toObject))
  if (document.isProtected()) throw new ImportError('encrypted', 'The document is protected with a password')
  return document.read()
}

export const royalTsxImporter: Importer = {
  id: 'royal-tsx',
  fileTypeName: 'Royal TSX',
  extensions: ['rtsz'],
  maxBytes: MAX_FILE_BYTES,
  parse
}
