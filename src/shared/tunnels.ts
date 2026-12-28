/**
 * SSH tunnels (port forwarding) of a saved connection.
 * `local`   — a port on this Mac leads to a host the server can reach (ssh -L).
 * `remote`  — a port on the server leads to a host this Mac can reach (ssh -R).
 * `dynamic` — a SOCKS5 proxy on this Mac whose traffic leaves through the server (ssh -D).
 */
export type TunnelType = 'local' | 'remote' | 'dynamic'

export const TUNNEL_TYPES = ['local', 'remote', 'dynamic'] as const

export interface TunnelConfig {
  id: string
  type: TunnelType
  /** The port that is opened: on this Mac for `local` and `dynamic`, on the server for `remote`. */
  listenPort: number
  /** Where connections end up; empty and 0 for `dynamic`. */
  targetHost: string
  targetPort: number
  /** Starts together with the connection. */
  enabled: boolean
}

export type TunnelState = 'starting' | 'active' | 'stopped' | 'error'

/** Why a tunnel could not start, or why its last connection failed. */
export type TunnelErrorCode = 'port-in-use' | 'permission' | 'server-refused' | 'target-unreachable' | 'other'

export interface TunnelProblem {
  code: TunnelErrorCode
  /** The system's own words, shown as a detail. */
  message: string
}

/** A tunnel of one open tab, as it is right now. */
export interface TunnelStatus {
  config: TunnelConfig
  state: TunnelState
  /** Set while `state` is `error`. */
  error?: TunnelProblem
  /** The tunnel is open but its latest connection did not get through (wrong target, usually). */
  lastFailure?: TunnelProblem
  /** Connections open right now. */
  connections: number
}

export interface TunnelEvent {
  tabId: string
  tunnels: TunnelStatus[]
}

export const MAX_TUNNELS = 20
/** macOS refuses ports below this to ordinary apps when they listen on localhost. */
export const PRIVILEGED_PORT_LIMIT = 1024

const HOST_RE = /^[A-Za-z0-9._-]+$/
const IPV6_RE = /^[0-9A-Fa-f:.]+(%[A-Za-z0-9._-]+)?$/

export function isValidPort(port: number): boolean {
  return Number.isInteger(port) && port >= 1 && port <= 65535
}

/** A host name, an IPv4 address or an IPv6 address without brackets. */
export function isValidTunnelHost(host: string): boolean {
  if (!host || host.length > 255) return false
  return host.includes(':') ? IPV6_RE.test(host) : HOST_RE.test(host)
}

/** Where the tunnel's port is opened: two tunnels on the same side cannot share a port. */
export function listenSide(type: TunnelType): 'mac' | 'server' {
  return type === 'remote' ? 'server' : 'mac'
}

/** Identity of what a tunnel does: a running tunnel is restarted only when this changes. */
export function tunnelKey(t: Pick<TunnelConfig, 'type' | 'listenPort' | 'targetHost' | 'targetPort'>): string {
  return t.type === 'dynamic' ? `dynamic|${t.listenPort}` : `${t.type}|${t.listenPort}|${t.targetHost}|${t.targetPort}`
}

/** `::1` → `[::1]`, so a port can follow it. */
export function bracketHost(host: string): string {
  return host.includes(':') ? `[${host}]` : host
}

/** The address people type to use the tunnel, e.g. `localhost:8080`. */
export function tunnelAddress(t: Pick<TunnelConfig, 'listenPort'>): string {
  return `localhost:${t.listenPort}`
}

/** `host:port` the tunnel leads to; empty for a SOCKS proxy. */
export function tunnelTarget(t: Pick<TunnelConfig, 'type' | 'targetHost' | 'targetPort'>): string {
  return t.type === 'dynamic' ? '' : `${bracketHost(t.targetHost)}:${t.targetPort}`
}

/** Splits on colons that are not inside `[...]`, so IPv6 addresses stay whole. */
function splitColons(text: string): string[] {
  const parts: string[] = []
  let depth = 0
  let current = ''
  for (const ch of text) {
    if (ch === '[') depth++
    else if (ch === ']') depth = Math.max(0, depth - 1)
    if (ch === ':' && depth === 0) {
      parts.push(current)
      current = ''
    } else current += ch
  }
  parts.push(current)
  return parts
}

const unbracket = (host: string): string => host.replace(/^\[(.*)\]$/, '$1')

function toPort(text: string): number | null {
  if (!/^\d{1,5}$/.test(text)) return null
  const port = Number(text)
  return isValidPort(port) ? port : null
}

/**
 * Takes a host as people paste it — `db.internal:5432`, `http://10.0.0.5:8080/admin`, `[::1]:80` —
 * and returns the bare host with the port, when one was given.
 */
export function splitHostPort(text: string): { host: string; port: number | null } {
  let rest = text.trim().replace(/^[a-z][a-z0-9+.-]*:\/\//i, '')
  rest = rest.replace(/^[^@/]*@/, '').replace(/[/?#].*$/, '')
  const parts = splitColons(rest)
  if (parts.length === 2) {
    const port = toPort(parts[1])
    if (port !== null) return { host: unbracket(parts[0]), port }
  }
  return { host: unbracket(rest), port: null }
}

export interface ForwardSpec {
  /** Missing when the text has no `-L` / `-R` / `-D` or keyword that tells. */
  type?: TunnelType
  listenPort: number
  targetHost: string
  targetPort: number
}

const FLAG_TYPES: Record<string, TunnelType> = {
  '-l': 'local',
  '-r': 'remote',
  '-d': 'dynamic',
  localforward: 'local',
  remoteforward: 'remote',
  dynamicforward: 'dynamic'
}

/**
 * Reads a forwarding the way ssh writes it: `8080:localhost:80`, `-L 8080:db:5432`, `-R 9000:localhost:3000`,
 * `-D 1080`, or the ssh config form `LocalForward 8080 db:5432`. A bind address in front is dropped:
 * tunnels here always listen on localhost. Returns null for anything else, a bare number included.
 */
export function parseForwardSpec(text: string): ForwardSpec | null {
  let rest = text.trim().replace(/^ssh\s+/i, '')
  let type: TunnelType | undefined
  const flag = /^(-[LRD]|localforward|remoteforward|dynamicforward)(?:\s*=\s*|\s+|(?=\S))/i.exec(rest)
  if (flag) {
    type = FLAG_TYPES[flag[1].toLowerCase()]
    rest = rest.slice(flag[0].length).trim()
  }
  const args = rest.split(/\s+/).filter(Boolean)
  if (args.length === 0 || args.length > 2) return null

  if (type === 'dynamic') {
    if (args.length !== 1) return null
    const listen = splitColons(args[0])
    const port = toPort(listen[listen.length - 1])
    return port === null || listen.length > 2 ? null : { type, listenPort: port, targetHost: '', targetPort: 0 }
  }

  let listen: string
  let target: string[]
  if (args.length === 2) {
    // ssh config: `[bind_address:]port host:hostport`
    const first = splitColons(args[0])
    if (first.length > 2) return null
    listen = first[first.length - 1]
    target = splitColons(args[1])
  } else {
    const parts = splitColons(args[0])
    if (parts.length !== 3 && parts.length !== 4) return null
    listen = parts[parts.length - 3]
    target = parts.slice(-2)
  }
  if (target.length !== 2) return null
  const listenPort = toPort(listen)
  const targetPort = toPort(target[1])
  const targetHost = unbracket(target[0])
  if (listenPort === null || targetPort === null || !isValidTunnelHost(targetHost)) return null
  return { type, listenPort, targetHost, targetPort }
}

export type TunnelField = 'listenPort' | 'targetHost' | 'targetPort'
/** `privileged-port`: macOS does not let an app listen on localhost below 1024. */
export type TunnelIssue = 'required' | 'invalid-port' | 'invalid-host' | 'duplicate-port' | 'privileged-port'

/** What is wrong with one tunnel, per field; an empty object means it can be saved. */
export type TunnelIssues = Partial<Record<TunnelField, TunnelIssue>>

/** A tunnel as it is being typed: ports are still text. */
export interface TunnelDraft {
  type: TunnelType
  listenPort: string
  targetHost: string
  targetPort: string
}

/** Checks tunnels as typed in the form. The result has one entry per draft, in the same order. */
export function validateTunnelDrafts(drafts: TunnelDraft[]): TunnelIssues[] {
  const seen = new Map<string, number>()
  for (const d of drafts) {
    const port = toPort(d.listenPort.trim())
    if (port === null) continue
    const key = `${listenSide(d.type)}:${port}`
    seen.set(key, (seen.get(key) ?? 0) + 1)
  }
  return drafts.map((d) => {
    const issues: TunnelIssues = {}
    const listen = d.listenPort.trim()
    const port = toPort(listen)
    if (!listen) issues.listenPort = 'required'
    else if (port === null) issues.listenPort = 'invalid-port'
    else if ((seen.get(`${listenSide(d.type)}:${port}`) ?? 0) > 1) issues.listenPort = 'duplicate-port'
    else if (listenSide(d.type) === 'mac' && port < PRIVILEGED_PORT_LIMIT) issues.listenPort = 'privileged-port'
    if (d.type === 'dynamic') return issues
    const host = d.targetHost.trim()
    if (!host) issues.targetHost = 'required'
    else if (!isValidTunnelHost(host)) issues.targetHost = 'invalid-host'
    const target = d.targetPort.trim()
    if (!target) issues.targetPort = 'required'
    else if (toPort(target) === null) issues.targetPort = 'invalid-port'
    return issues
  })
}

/** A port this Mac will allow in place of a privileged one: 80 → 8080, 443 → 8443, 22 → 8022. */
export function unprivilegedPort(port: number): number {
  return port < PRIVILEGED_PORT_LIMIT ? 8000 + port : port
}

/** Checks stored tunnels (a save request, a hand-edited file). Returns the first problem, or null. */
export function findTunnelProblem(tunnels: TunnelConfig[]): string | null {
  if (tunnels.length > MAX_TUNNELS) return `No more than ${MAX_TUNNELS} tunnels per connection`
  const ids = new Set<string>()
  const ports = new Set<string>()
  for (const t of tunnels) {
    if (ids.has(t.id)) return 'Two tunnels share an id'
    ids.add(t.id)
    if (!isValidPort(t.listenPort)) return `Invalid port ${t.listenPort}`
    const key = `${listenSide(t.type)}:${t.listenPort}`
    if (ports.has(key)) return `Port ${t.listenPort} is used by two tunnels`
    ports.add(key)
    if (t.type === 'dynamic') continue
    if (!isValidTunnelHost(t.targetHost)) return `Invalid tunnel host "${t.targetHost}"`
    if (!isValidPort(t.targetPort)) return `Invalid port ${t.targetPort}`
  }
  return null
}

/** A SOCKS proxy has no target; whatever was typed there is not kept. */
export function normalizeTunnel(t: TunnelConfig): TunnelConfig {
  return t.type === 'dynamic' ? { ...t, targetHost: '', targetPort: 0 } : { ...t, targetHost: t.targetHost.trim() }
}
