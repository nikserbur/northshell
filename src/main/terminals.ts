import { homedir } from 'node:os'
import * as pty from 'node-pty'
import type { Client, ClientChannel } from 'ssh2'
import { APP_NAME } from '@shared/brand'
import type { AppSettings, MonitorSnapshot, OpenTarget, SessionConfig, TabStatusEvent } from '@shared/types'
import { parseHeaders } from '@shared/httpEnv'
import type { TunnelConfig, TunnelStatus } from '@shared/tunnels'
import { DataBatcher } from './dataBatcher'
import type { HttpEnvironment } from './http/httpRunner'
import { prepareHttpShell } from './http/httpShell'
import { RemoteMonitor } from './monitor/remoteMonitor'
import type { PromptBroker } from './prompts'
import { ConnectCancelled, connectSsh } from './ssh/connect'
import { CwdFollower } from './ssh/cwdFollow'
import { TunnelManager } from './ssh/tunnels'
import type { KnownHostsStore } from './store/knownHosts'
import type { SessionStore } from './store/sessionStore'

interface Backend {
  write(data: string): void
  resize(cols: number, rows: number): void
  dispose(): void
}

interface ShellOptions {
  env?: Record<string, string>
  /** Shown in the tab and status bar; defaults to the shell path. */
  endpoint?: string
  startupCommand?: string
  /** Runs once when the shell exits or the tab is closed. */
  cleanup?: () => void
  /** Extra details for the "connected" status event. */
  status?: Pick<TabStatusEvent, 'tokenUnreadable'>
}

export interface TerminalDeps {
  sessions: SessionStore
  knownHosts: KnownHostsStore
  prompts: PromptBroker
  settings: () => AppSettings
  sendData: (tabId: string, data: Uint8Array) => void
  sendStatus: (event: TabStatusEvent) => void
  sendMonitor: (tabId: string, snapshot: MonitorSnapshot) => void
  /** Working directory of a tab's remote shell, for the SFTP panel to follow `cd`. */
  sendCwd: (tabId: string, dir: string) => void
  /** Tunnels of a tab as they are now; an empty list once its connection is gone. */
  sendTunnels: (tabId: string, tunnels: TunnelStatus[]) => void
  onSshClosed: (tabId: string) => void
}

function clampSize(cols: number, rows: number): [number, number] {
  const c = Number.isFinite(cols) ? Math.min(1000, Math.max(2, Math.floor(cols))) : 80
  const r = Number.isFinite(rows) ? Math.min(500, Math.max(1, Math.floor(rows))) : 24
  return [c, r]
}

function loginEnv(): Record<string, string> {
  const env: Record<string, string> = {}
  for (const [k, v] of Object.entries(process.env)) if (typeof v === 'string') env[k] = v
  env.TERM = 'xterm-256color'
  env.COLORTERM = 'truecolor'
  env.TERM_PROGRAM = APP_NAME
  if (!env.LANG) env.LANG = 'en_US.UTF-8'
  return env
}

export class TerminalService {
  private backends = new Map<string, Backend>()
  private clients = new Map<string, Client>()
  private monitors = new Map<string, RemoteMonitor>()
  private detailTabs = new Set<string>()
  /** Port forwardings of connected tabs that were opened from a saved session. */
  private tunnels = new Map<string, { sessionId: string; manager: TunnelManager }>()
  private generation = new Map<string, number>()
  /** Aborts for SSH attempts still connecting (host-key / password prompts may be open). */
  private connecting = new Map<string, () => void>()
  /** HTTP environment tabs: what the request panel needs to send requests like the tab's curl. */
  private httpEnvs = new Map<string, HttpEnvironment>()
  private batcher: DataBatcher

  constructor(private readonly deps: TerminalDeps) {
    this.batcher = new DataBatcher((id, data) => deps.sendData(id, data))
  }

  private status(event: TabStatusEvent): void {
    this.batcher.flushNow(event.tabId)
    this.deps.sendStatus(event)
  }

  /** The monitor panel is open on this tab: collect the full process list. Survives a reconnect. */
  setMonitorDetail(tabId: string, on: boolean): void {
    if (on) this.detailTabs.add(tabId)
    else this.detailTabs.delete(tabId)
    this.monitors.get(tabId)?.setDetail(on)
  }

  clientFor(tabId: string): Client | undefined {
    return this.clients.get(tabId)
  }

  /** Starts or stops one tunnel of a tab until it is closed; the saved session keeps its setting. */
  setTunnel(tabId: string, tunnelId: string, on: boolean): void {
    this.tunnels.get(tabId)?.manager.setEnabled(tunnelId, on)
  }

  /** A session was saved: its open tabs get the tunnels as they are now, without reconnecting. */
  syncTunnels(sessionId: string): void {
    const session = this.deps.sessions.get(sessionId)
    if (!session) return
    for (const { sessionId: owner, manager } of this.tunnels.values()) if (owner === sessionId) manager.apply(session.tunnels)
  }

  private dropTunnels(tabId: string): void {
    const held = this.tunnels.get(tabId)
    if (!held) return
    held.manager.dispose()
    this.tunnels.delete(tabId)
    this.deps.sendTunnels(tabId, [])
  }

  httpEnvironmentFor(tabId: string): HttpEnvironment | undefined {
    return this.httpEnvs.get(tabId)
  }

  write(tabId: string, data: string): void {
    this.backends.get(tabId)?.write(data)
  }

  resize(tabId: string, cols: number, rows: number): void {
    const [c, r] = clampSize(cols, rows)
    this.backends.get(tabId)?.resize(c, r)
  }

  close(tabId: string): void {
    this.generation.set(tabId, (this.generation.get(tabId) ?? 0) + 1)
    this.connecting.get(tabId)?.()
    this.connecting.delete(tabId)
    this.deps.prompts.cancelOwner(tabId)
    this.backends.get(tabId)?.dispose()
    this.backends.delete(tabId)
    this.clients.delete(tabId)
    this.batcher.discard(tabId)
  }

  closeAll(): void {
    for (const id of new Set([...this.backends.keys(), ...this.connecting.keys()])) this.close(id)
  }

  private isCurrent(tabId: string, gen: number): boolean {
    return (this.generation.get(tabId) ?? 0) === gen
  }

  async open(tabId: string, target: OpenTarget, cols: number, rows: number): Promise<void> {
    this.close(tabId)
    const gen = this.generation.get(tabId) ?? 0
    const [c, r] = clampSize(cols, rows)
    if (target.kind === 'local') return this.spawnShell(tabId, gen, c, r)
    const session = target.kind === 'session' ? this.deps.sessions.get(target.sessionId) : undefined
    if (session?.kind === 'http') return this.openHttp(tabId, gen, session, c, r)
    return this.openSsh(tabId, gen, target, c, r)
  }

  private spawnShell(tabId: string, gen: number, cols: number, rows: number, opts: ShellOptions = {}): void {
    const settings = this.deps.settings()
    const shell = settings.localShell || process.env.SHELL || '/bin/zsh'
    let proc: pty.IPty
    try {
      proc = pty.spawn(shell, ['-l'], { name: 'xterm-256color', cols, rows, cwd: homedir(), env: { ...loginEnv(), ...opts.env } })
    } catch (err) {
      opts.cleanup?.()
      throw err
    }
    let disposed = false
    proc.onData((d) => {
      if (!disposed && this.isCurrent(tabId, gen)) this.batcher.push(tabId, d)
    })
    proc.onExit(({ exitCode }) => {
      opts.cleanup?.()
      if (disposed) return
      this.backends.delete(tabId)
      this.status({ tabId, status: 'closed', message: `Process exited with code ${exitCode}` })
    })
    this.backends.set(tabId, {
      write: (d) => proc.write(d),
      resize: (c, r) => proc.resize(c, r),
      dispose: () => {
        disposed = true
        opts.cleanup?.()
        try {
          proc.kill()
        } catch {
          /* already exited */
        }
      }
    })
    this.status({ tabId, status: 'connected', endpoint: opts.endpoint ?? shell, ...opts.status })
    if (opts.startupCommand?.trim()) proc.write(`${opts.startupCommand.trim()}\r`)
  }

  /** HTTP environment: no remote connection, just a local shell with $BASE_URL, $TOKEN and curl headers. */
  private openHttp(tabId: string, gen: number, session: SessionConfig, cols: number, rows: number): void {
    const token = this.deps.sessions.getSecret(session.id)
    const http = prepareHttpShell(session, token)
    const environment: HttpEnvironment = {
      env: http.env,
      baseUrl: http.endpoint,
      token,
      defaultHeaderNames: parseHeaders(session.headers).headers.map((h) => h.name),
      sessionId: session.id
    }
    const cleanup = (): void => {
      // A reconnect may already have registered the next shell of this tab.
      if (this.httpEnvs.get(tabId) === environment) this.httpEnvs.delete(tabId)
      http.dispose()
    }
    try {
      this.deps.sessions.touch(session.id)
      this.httpEnvs.set(tabId, environment)
      this.spawnShell(tabId, gen, cols, rows, {
        env: http.env,
        endpoint: http.endpoint,
        startupCommand: session.startupCommand,
        cleanup,
        status: session.hasSecret && !token ? { tokenUnreadable: true } : undefined
      })
    } catch (err) {
      cleanup()
      throw err
    }
  }

  private async openSsh(
    tabId: string,
    gen: number,
    target: Exclude<OpenTarget, { kind: 'local' }>,
    cols: number,
    rows: number
  ): Promise<void> {
    const settings = this.deps.settings()
    const session = target.kind === 'session' ? this.deps.sessions.get(target.sessionId) : undefined
    if (target.kind === 'session' && !session) {
      this.status({ tabId, status: 'error', message: 'Session not found' })
      return
    }
    const host = session?.host ?? (target.kind === 'quick' ? target.target.host : '')
    const port = session?.port ?? (target.kind === 'quick' ? target.target.port : 22)
    const username =
      session?.username || (target.kind === 'quick' ? target.target.username : '') || settings.defaultUsername || 'root'
    const endpoint = `${username}@${host}:${port}`
    this.status({ tabId, status: 'connecting', endpoint })

    try {
      const { client, rememberSecret } = await connectSsh({
        host,
        port,
        username,
        auth: session?.auth ?? 'agent',
        keyPath: session?.keyPath ?? '',
        secret: session ? this.deps.sessions.getSecret(session.id) : undefined,
        canRemember: Boolean(session),
        timeoutSec: settings.connectTimeout,
        keepaliveSec: settings.keepaliveInterval,
        prompts: this.deps.prompts,
        knownHosts: this.deps.knownHosts,
        owner: tabId,
        onCancelable: (cancel) => this.connecting.set(tabId, cancel)
      })
      if (this.isCurrent(tabId, gen)) this.connecting.delete(tabId)
      if (this.generation.get(tabId) !== gen) {
        client.end()
        return
      }
      if (session) {
        if (rememberSecret) this.deps.sessions.setSecret(session.id, rememberSecret)
        this.deps.sessions.touch(session.id)
      }
      const stream = await new Promise<ClientChannel>((res, rej) =>
        client.shell({ term: 'xterm-256color', cols, rows }, (err, ch) => (err ? rej(err) : res(ch)))
      )
      if (this.generation.get(tabId) !== gen) {
        client.end()
        return
      }
      this.attachSsh(tabId, gen, client, stream, endpoint, session?.startupCommand ?? '', session?.monitoring ?? true, session?.sftp ?? true, session)
    } catch (err) {
      if (this.isCurrent(tabId, gen)) this.connecting.delete(tabId)
      if (this.generation.get(tabId) !== gen) return
      if (err instanceof ConnectCancelled) {
        this.status({ tabId, status: 'closed', message: err.message, endpoint })
      } else {
        this.status({ tabId, status: 'error', message: err instanceof Error ? err.message : String(err), endpoint })
      }
    }
  }

  private attachSsh(
    tabId: string,
    gen: number,
    client: Client,
    stream: ClientChannel,
    endpoint: string,
    startupCommand: string,
    monitoring: boolean,
    sftp: boolean,
    session: { id: string; tunnels: TunnelConfig[] } | undefined
  ): void {
    const settings = this.deps.settings()
    let monitor: RemoteMonitor | null = null
    if (monitoring && settings.monitorEnabled) {
      monitor = new RemoteMonitor(client, settings.monitorInterval, (snap) => this.deps.sendMonitor(tabId, snap), this.detailTabs.has(tabId))
      monitor.start()
      this.monitors.set(tabId, monitor)
    }
    const follower = sftp ? new CwdFollower(client, (dir) => this.isCurrent(tabId, gen) && this.deps.sendCwd(tabId, dir)) : null
    follower?.start()
    let tunnels: TunnelManager | null = null
    if (session) {
      tunnels = new TunnelManager(client, (list) => this.isCurrent(tabId, gen) && this.deps.sendTunnels(tabId, list))
      this.tunnels.set(tabId, { sessionId: session.id, manager: tunnels })
      tunnels.apply(session.tunnels)
    }
    let finished = false
    const finish = (message: string): void => {
      monitor?.stop()
      follower?.stop()
      // Local listeners must not outlive the connection, whoever replaced this tab's shell since.
      tunnels?.dispose()
      if (finished || this.generation.get(tabId) !== gen) return
      finished = true
      this.backends.delete(tabId)
      this.clients.delete(tabId)
      this.monitors.delete(tabId)
      this.dropTunnels(tabId)
      this.deps.onSshClosed(tabId)
      this.status({ tabId, status: 'closed', message, endpoint })
    }
    const push = (d: Buffer): void => {
      if (!finished && this.isCurrent(tabId, gen)) this.batcher.push(tabId, d)
    }
    stream.on('data', push)
    stream.stderr.on('data', push)
    stream.on('close', () => {
      finish('Session closed')
      client.end()
    })
    client.on('error', (err: Error) => finish(err.message))
    client.on('close', () => finish('Connection closed'))

    this.clients.set(tabId, client)
    this.backends.set(tabId, {
      write: (d) => stream.write(d),
      resize: (c, r) => stream.setWindow(r, c, 0, 0),
      dispose: () => {
        monitor?.stop()
        follower?.stop()
        this.monitors.delete(tabId)
        this.dropTunnels(tabId)
        this.deps.onSshClosed(tabId)
        client.end()
      }
    })
    this.status({ tabId, status: 'connected', endpoint })
    if (startupCommand.trim()) stream.write(`${startupCommand.trim()}\n`)
  }
}
