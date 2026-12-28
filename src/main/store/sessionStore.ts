import { randomUUID } from 'node:crypto'
import { SESSION_COLORS } from '@shared/defaults'
import { endpointOf, normalizeBaseUrl } from '@shared/httpEnv'
import { compareSessions, MAX_FOLDER_LENGTH, normalizeFolder, rebaseFolder } from '@shared/sessionFolders'
import type { SessionConfig, SessionInput } from '@shared/types'
import type { SshConfigHost } from '../ssh/sshConfig'
import { JsonFile } from './jsonFile'
import { sessionInputSchema } from './schemas'

export interface SecretCipher {
  isAvailable(): boolean
  encrypt(plain: string): string
  decrypt(cipher: string): string
}

type StoredSession = Omit<SessionConfig, 'hasSecret' | 'kind' | 'baseUrl' | 'headers' | 'insecure'> &
  Partial<Pick<SessionConfig, 'kind' | 'baseUrl' | 'headers' | 'insecure'>> & { secret?: string }

interface SessionsFile {
  version: 1
  sessions: StoredSession[]
}

/** Folders written before they could be nested may be spelled differently: `a/b` is `a / b`. */
function folderOf(s: Pick<StoredSession, 'folder'>): string {
  return typeof s.folder === 'string' ? normalizeFolder(s.folder) : ''
}

/** The place a session was given by hand, if the file holds a usable one. */
function orderOf(s: Pick<StoredSession, 'order'>): number | undefined {
  return typeof s.order === 'number' && Number.isFinite(s.order) ? s.order : undefined
}

function withoutOrder({ order: _order, ...rest }: StoredSession): StoredSession {
  return rest
}

/** Sessions saved before HTTP environments existed have no kind and are SSH. */
function toPublic({ secret, ...rest }: StoredSession): SessionConfig {
  return {
    ...rest,
    folder: folderOf(rest),
    order: orderOf(rest),
    kind: rest.kind ?? 'ssh',
    baseUrl: rest.baseUrl ?? '',
    headers: rest.headers ?? '',
    insecure: rest.insecure ?? false,
    hasSecret: Boolean(secret)
  }
}

/** HTTP environments take host and port from the base URL; SSH-only options are switched off. */
function connectionFields(input: SessionInput): Pick<
  StoredSession,
  'kind' | 'host' | 'port' | 'username' | 'auth' | 'keyPath' | 'monitoring' | 'sftp' | 'baseUrl' | 'headers' | 'insecure'
> {
  if (input.kind === 'http') {
    const baseUrl = normalizeBaseUrl(input.baseUrl) ?? input.baseUrl
    const endpoint = endpointOf(baseUrl)
    return {
      kind: 'http',
      host: endpoint?.host ?? '',
      port: endpoint?.port ?? 443,
      username: '',
      auth: 'password',
      keyPath: '',
      monitoring: false,
      sftp: false,
      baseUrl,
      headers: input.headers,
      insecure: input.insecure
    }
  }
  return {
    kind: 'ssh',
    host: input.host,
    port: input.port,
    username: input.username,
    auth: input.auth,
    keyPath: input.keyPath,
    monitoring: input.monitoring,
    sftp: input.sftp,
    baseUrl: '',
    headers: '',
    insecure: false
  }
}

export class SessionStore {
  private file: JsonFile<SessionsFile>

  constructor(
    path: string,
    private readonly cipher: SecretCipher
  ) {
    this.file = new JsonFile(path, () => ({ version: 1, sessions: [] }))
  }

  private all(): StoredSession[] {
    const data = this.file.read()
    return Array.isArray(data.sessions) ? data.sessions : []
  }

  private persist(sessions: StoredSession[]): void {
    this.file.write({ version: 1, sessions })
  }

  list(): SessionConfig[] {
    return this.all().map(toPublic)
  }

  get(id: string): SessionConfig | undefined {
    const s = this.all().find((x) => x.id === id)
    return s ? toPublic(s) : undefined
  }

  getSecret(id: string): string | undefined {
    const s = this.all().find((x) => x.id === id)
    if (!s?.secret) return undefined
    try {
      return this.cipher.decrypt(s.secret)
    } catch (err) {
      console.error('[sessions] cannot decrypt stored secret', err)
      return undefined
    }
  }

  private encrypt(secret: string): string {
    if (!this.cipher.isAvailable()) throw new Error('Secure storage (Keychain) is not available')
    return this.cipher.encrypt(secret)
  }

  save(raw: unknown): SessionConfig {
    const input: SessionInput = sessionInputSchema.parse(raw)
    const sessions = this.all()
    const existing = input.id ? sessions.find((s) => s.id === input.id) : undefined
    const now = Date.now()

    let secret = existing?.secret
    if (input.clearSecret) secret = undefined
    if (input.secret) secret = this.encrypt(input.secret)

    // An edited session keeps its place; one that the editor put into another folder goes to that folder's end.
    const order = existing && folderOf(existing) === input.folder ? orderOf(existing) : undefined

    const next: StoredSession = {
      id: existing?.id ?? randomUUID(),
      name: input.name,
      folder: input.folder,
      ...(order === undefined ? {} : { order }),
      ...connectionFields(input),
      color: input.color,
      startupCommand: input.startupCommand,
      createdAt: existing?.createdAt ?? now,
      lastUsedAt: existing?.lastUsedAt ?? 0,
      useCount: existing?.useCount ?? 0,
      ...(secret ? { secret } : {})
    }
    const updated = existing ? sessions.map((s) => (s.id === next.id ? next : s)) : [...sessions, next]
    this.persist(updated)
    return toPublic(next)
  }

  setSecret(id: string, secret: string): void {
    const encrypted = this.encrypt(secret)
    this.persist(this.all().map((s) => (s.id === id ? { ...s, secret: encrypted } : s)))
  }

  remove(id: string): void {
    this.persist(this.all().filter((s) => s.id !== id))
  }

  duplicate(id: string): SessionConfig | undefined {
    const sessions = this.all()
    const src = sessions.find((s) => s.id === id)
    if (!src) return undefined
    const copy: StoredSession = {
      ...src,
      id: randomUUID(),
      name: `${src.name} copy`,
      createdAt: Date.now(),
      lastUsedAt: 0,
      useCount: 0
    }
    this.persist([...sessions, copy])
    return toPublic(copy)
  }

  touch(id: string): void {
    const now = Date.now()
    this.persist(this.all().map((s) => (s.id === id ? { ...s, lastUsedAt: now, useCount: s.useCount + 1 } : s)))
  }

  /**
   * Puts sessions into a folder; an empty folder takes them out of theirs. A moved session comes
   * after the ones that have a place in the new folder. Returns how many moved.
   */
  setFolder(ids: readonly string[], folder: string): number {
    const target = normalizeFolder(folder)
    if (target.length > MAX_FOLDER_LENGTH) throw new Error('The folder path is too long')
    const wanted = new Set(ids)
    let moved = 0
    const next = this.all().map((s) => {
      if (!wanted.has(s.id) || folderOf(s) === target) return s
      moved++
      return { ...withoutOrder(s), folder: target }
    })
    if (moved > 0) this.persist(next)
    return moved
  }

  /**
   * Gives the sessions of a folder the order of `ids`; a listed session that is elsewhere moves in.
   * A session of the folder that is not listed loses its place and follows the listed ones by
   * name, so an empty list puts the folder back in name order. Returns how many sessions changed.
   */
  arrange(folder: string, ids: readonly string[]): number {
    const target = normalizeFolder(folder)
    if (target.length > MAX_FOLDER_LENGTH) throw new Error('The folder path is too long')
    const sessions = this.all()
    const known = new Set(sessions.map((s) => s.id))
    const places = new Map<string, number>()
    for (const id of ids) if (known.has(id) && !places.has(id)) places.set(id, places.size)
    let changed = 0
    const next = sessions.map((s) => {
      const place = places.get(s.id)
      if (place === undefined) {
        if (folderOf(s) !== target || s.order === undefined) return s
        changed++
        return withoutOrder(s)
      }
      if (folderOf(s) === target && s.order === place) return s
      changed++
      return { ...s, folder: target, order: place }
    })
    if (changed > 0) this.persist(next)
    return changed
  }

  /**
   * Turns the folder `from` into `to` together with the folders below it: a rename, a move into
   * another folder, or — when `to` is its parent — the removal of that level, which leaves the
   * sessions one level up. Nothing changes when a path would become too long. Returns how many
   * sessions moved.
   *
   * Sessions that land in a folder which already has sessions of its own come after those: placed
   * by hand after the ones placed there, in the order they had; or, where nothing in that folder
   * was placed, in name order like the rest of it. A folder that is new to them keeps their places.
   */
  moveFolder(from: string, to: string): number {
    const source = normalizeFolder(from)
    if (!source) return 0
    const sessions = this.all()
    const moves = new Map<StoredSession, string>()
    for (const s of sessions) {
      const current = folderOf(s)
      const folder = rebaseFolder(current, source, to)
      if (folder === current) continue
      if (folder.length > MAX_FOLDER_LENGTH) throw new Error('The folder path is too long')
      moves.set(s, folder)
    }
    if (moves.size === 0) return 0

    const occupied = new Set<string>()
    const lastPlace = new Map<string, number>()
    for (const s of sessions) {
      if (moves.has(s)) continue
      const folder = folderOf(s)
      occupied.add(folder)
      const order = orderOf(s)
      if (order !== undefined) lastPlace.set(folder, Math.max(order, lastPlace.get(folder) ?? order))
    }
    // The new place of each placed session that joins an occupied folder; undefined drops its place.
    const places = new Map<StoredSession, number | undefined>()
    const nextPlace = new Map<string, number>()
    const byPlace = (a: StoredSession, b: StoredSession): number =>
      compareSessions({ name: a.name, order: orderOf(a) }, { name: b.name, order: orderOf(b) })
    const joining = [...moves.keys()].filter((s) => occupied.has(moves.get(s)!) && orderOf(s) !== undefined).sort(byPlace)
    for (const s of joining) {
      const folder = moves.get(s)!
      const last = lastPlace.get(folder)
      if (last === undefined) {
        places.set(s, undefined)
        continue
      }
      const place = nextPlace.get(folder) ?? last + 1
      places.set(s, place)
      nextPlace.set(folder, place + 1)
    }

    this.persist(
      sessions.map((s) => {
        const folder = moves.get(s)
        if (folder === undefined) return s
        if (!places.has(s)) return { ...s, folder }
        const order = places.get(s)
        return order === undefined ? { ...withoutOrder(s), folder } : { ...s, folder, order }
      })
    )
    return moves.size
  }

  importHosts(hosts: SshConfigHost[], defaultUser: string): number {
    const sessions = this.all()
    const known = new Set(sessions.map((s) => `${s.host}:${s.port}:${s.username}`))
    const now = Date.now()
    const added: StoredSession[] = []
    hosts.forEach((h, i) => {
      const username = h.username || defaultUser
      const key = `${h.host}:${h.port}:${username}`
      if (known.has(key)) return
      known.add(key)
      added.push({
        id: randomUUID(),
        kind: 'ssh',
        name: h.alias,
        folder: 'ssh config',
        host: h.host,
        port: h.port,
        username,
        auth: h.identityFile ? 'key' : 'agent',
        keyPath: h.identityFile,
        color: SESSION_COLORS[i % SESSION_COLORS.length],
        startupCommand: '',
        monitoring: true,
        sftp: true,
        createdAt: now,
        lastUsedAt: 0,
        useCount: 0
      })
    })
    if (added.length > 0) this.persist([...sessions, ...added])
    return added.length
  }
}
