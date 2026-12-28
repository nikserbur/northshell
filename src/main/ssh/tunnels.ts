import { connect, createServer, type Server, type Socket } from 'node:net'
import type { Client, ClientChannel } from 'ssh2'
import { tunnelKey, type TunnelConfig, type TunnelErrorCode, type TunnelProblem, type TunnelState, type TunnelStatus } from '@shared/tunnels'
import { parseSocksGreeting, parseSocksRequest, socksMethodReply, socksReply, SOCKS_REPLY } from './socks'

/** Tunnels listen on loopback only: nobody else on the network can use them. */
const LOCAL_V4 = '127.0.0.1'
const LOCAL_V6 = '::1'
/** What OpenSSH sends for `-R port:…`: the server binds its own loopback. */
const REMOTE_BIND = 'localhost'
const PROBE_TIMEOUT_MS = 400
const SOCKS_HANDSHAKE_TIMEOUT_MS = 10_000
const SOCKS_HANDSHAKE_MAX_BYTES = 600
const EMIT_DELAY_MS = 80

/** Ports on this Mac held by tunnels of any tab, so a second tab says so instead of probing the first. */
const heldPorts = new Set<number>()

interface Link {
  close(): void
  /** Pipes the socket and the SSH channel into each other. */
  join(channel: ClientChannel): void
}

interface Entry {
  config: TunnelConfig
  state: TunnelState
  error?: TunnelProblem
  lastFailure?: TunnelProblem
  /** Closers of the connections that are open through this tunnel. */
  links: Set<() => void>
  servers: Server[]
  holdsPort: boolean
  /** The server was asked to listen (remote tunnels). */
  forwarded: boolean
  /** Bumped at every start and stop, so callbacks of an earlier run are ignored. */
  run: number
}

function errorCode(err: unknown): TunnelErrorCode {
  const code = (err as NodeJS.ErrnoException | undefined)?.code
  if (code === 'EADDRINUSE') return 'port-in-use'
  if (code === 'EACCES' || code === 'EPERM') return 'permission'
  return 'other'
}

const messageOf = (err: unknown): string => (err instanceof Error ? err.message : String(err))

/** Something already answers on this port of the Mac (it may listen on all addresses, which a bind would not notice). */
function isPortAnswering(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect({ port, host: LOCAL_V4 })
    const done = (busy: boolean): void => {
      socket.destroy()
      resolve(busy)
    }
    socket.setTimeout(PROBE_TIMEOUT_MS, () => done(false))
    socket.once('connect', () => done(true))
    socket.once('error', () => done(false))
  })
}

function listen(server: Server, port: number, host: string): Promise<void> {
  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, host, () => {
      server.removeListener('error', reject)
      resolve()
    })
  })
}

/**
 * The tunnels of one SSH connection. `apply` takes the saved list and starts, stops or restarts
 * whatever differs from what is running, so editing a connection takes effect without reconnecting.
 */
export class TunnelManager {
  private entries = new Map<string, Entry>()
  private order: string[] = []
  private emitTimer: NodeJS.Timeout | null = null
  private disposed = false

  constructor(
    private readonly client: Client,
    private readonly onChange: (tunnels: TunnelStatus[]) => void
  ) {
    client.on('tcp connection', this.onRemoteConnection)
  }

  statuses(): TunnelStatus[] {
    return this.order.flatMap((id) => {
      const e = this.entries.get(id)
      return e ? [{ config: e.config, state: e.state, error: e.error, lastFailure: e.lastFailure, connections: e.links.size }] : []
    })
  }

  apply(configs: TunnelConfig[]): void {
    if (this.disposed) return
    const wanted = new Map(configs.map((c) => [c.id, c]))
    for (const [id, entry] of this.entries) {
      const next = wanted.get(id)
      if (!next || tunnelKey(next) !== tunnelKey(entry.config)) {
        this.stop(entry)
        this.entries.delete(id)
      }
    }
    // Stops first: a port freed by one tunnel may be the port of another.
    for (const config of configs) {
      const entry = this.entries.get(config.id)
      if (!entry) {
        const created: Entry = { config, state: 'stopped', links: new Set(), servers: [], holdsPort: false, forwarded: false, run: 0 }
        this.entries.set(config.id, created)
        if (config.enabled) this.start(created)
      } else if (entry.config.enabled !== config.enabled) {
        entry.config = config
        if (config.enabled) this.start(entry)
        else this.stop(entry)
      } else {
        entry.config = config
      }
    }
    this.order = configs.map((c) => c.id)
    this.changed()
  }

  /** Starts or stops one tunnel for this connection only; the saved connection is not changed. */
  setEnabled(id: string, on: boolean): void {
    const entry = this.entries.get(id)
    if (!entry || this.disposed) return
    if (on) this.start(entry)
    else this.stop(entry)
    this.changed()
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.client.removeListener('tcp connection', this.onRemoteConnection)
    for (const entry of this.entries.values()) this.stop(entry)
    this.entries.clear()
    this.order = []
    if (this.emitTimer) clearTimeout(this.emitTimer)
    this.emitTimer = null
  }

  /** Connection counts change in bursts (a browser through a proxy), so updates are sent together. */
  private changed(): void {
    if (this.disposed || this.emitTimer) return
    this.emitTimer = setTimeout(() => {
      this.emitTimer = null
      if (!this.disposed) this.onChange(this.statuses())
    }, EMIT_DELAY_MS)
  }

  private isCurrent(entry: Entry, run: number): boolean {
    return !this.disposed && entry.run === run && this.entries.get(entry.config.id) === entry
  }

  private start(entry: Entry): void {
    this.stop(entry)
    const run = entry.run
    entry.state = 'starting'
    if (entry.config.type === 'remote') this.startRemote(entry, run)
    else void this.startListener(entry, run)
  }

  private stop(entry: Entry): void {
    entry.run++
    for (const close of [...entry.links]) close()
    entry.links.clear()
    for (const server of entry.servers) server.close()
    entry.servers = []
    if (entry.holdsPort) heldPorts.delete(entry.config.listenPort)
    entry.holdsPort = false
    if (entry.forwarded) this.unforward(entry.config.listenPort)
    entry.forwarded = false
    entry.state = 'stopped'
    entry.error = undefined
    entry.lastFailure = undefined
  }

  private fail(entry: Entry, code: TunnelErrorCode, message: string): void {
    this.stop(entry)
    entry.state = 'error'
    entry.error = { code, message }
    this.changed()
  }

  /** Local and dynamic tunnels: a listener on this Mac. */
  private async startListener(entry: Entry, run: number): Promise<void> {
    const port = entry.config.listenPort
    if (heldPorts.has(port)) return this.fail(entry, 'port-in-use', `Port ${port} is used by another tunnel`)
    heldPorts.add(port)
    entry.holdsPort = true
    if (await isPortAnswering(port)) {
      if (this.isCurrent(entry, run)) this.fail(entry, 'port-in-use', `Port ${port} is used by another program`)
      return
    }
    if (!this.isCurrent(entry, run)) return
    const onConnection = (socket: Socket): void =>
      entry.config.type === 'dynamic' ? this.acceptSocks(entry, run, socket) : this.acceptLocal(entry, run, socket)
    // A half-closed connection still gets its answer, as with ssh itself.
    const v4 = createServer({ allowHalfOpen: true }, onConnection)
    const v6 = createServer({ allowHalfOpen: true }, onConnection)
    /** Stopped while the port was being opened: `stop` could not close a listener that did not exist yet. */
    const abandoned = (): boolean => {
      if (this.isCurrent(entry, run)) return false
      v4.close()
      v6.close()
      return true
    }
    try {
      await listen(v4, port, LOCAL_V4)
    } catch (err) {
      if (!abandoned()) this.fail(entry, errorCode(err), messageOf(err))
      return
    }
    if (abandoned()) return
    try {
      // `localhost` is ::1 first for many programs; a Mac without IPv6 simply has no such listener.
      await listen(v6, port, LOCAL_V6)
    } catch (err) {
      if (errorCode(err) === 'port-in-use') {
        if (!abandoned()) {
          v4.close()
          this.fail(entry, 'port-in-use', messageOf(err))
        }
        return
      }
    }
    if (abandoned()) return
    for (const server of [v4, v6]) server.on('error', () => undefined)
    entry.servers = [v4, v6]
    entry.state = 'active'
    this.changed()
  }

  /** Remote tunnels: the server listens and hands every connection to `onRemoteConnection`. */
  private startRemote(entry: Entry, run: number): void {
    const port = entry.config.listenPort
    try {
      this.client.forwardIn(REMOTE_BIND, port, (err) => {
        if (!this.isCurrent(entry, run)) {
          // Stopped while the server was answering: give the port back.
          if (!err) this.unforward(port)
          return
        }
        if (err) return this.fail(entry, 'server-refused', err.message)
        entry.forwarded = true
        entry.state = 'active'
        this.changed()
      })
    } catch (err) {
      this.fail(entry, 'other', messageOf(err))
    }
  }

  /** Asks the server to stop listening. Throws nothing: a closed connection has dropped its forwardings already. */
  private unforward(port: number): void {
    try {
      // With a callback ssh2 also forgets the forwarding on its side.
      this.client.unforwardIn(REMOTE_BIND, port, () => undefined)
    } catch {
      /* not connected any more */
    }
  }

  /** Registers one connection of a tunnel. `close` shuts both of its ends, once. */
  private link(entry: Entry, socket: Socket): Link {
    let channel: ClientChannel | null = null
    let closed = false
    const close = (): void => {
      if (closed) return
      closed = true
      entry.links.delete(close)
      socket.destroy()
      channel?.destroy()
      this.changed()
    }
    entry.links.add(close)
    socket.on('error', close)
    socket.on('close', close)
    this.changed()
    return {
      close,
      join: (stream) => {
        channel = stream
        stream.on('error', close)
        stream.on('close', close)
        socket.pipe(stream)
        stream.pipe(socket)
      }
    }
  }

  private noteFailure(entry: Entry, run: number, problem: TunnelProblem | undefined): void {
    if (!this.isCurrent(entry, run) || entry.lastFailure?.message === problem?.message) return
    entry.lastFailure = problem
    this.changed()
  }

  /** Opens a channel from the server to `host:port` and joins it with the socket. */
  private forward(
    entry: Entry,
    run: number,
    link: Link,
    socket: Socket,
    host: string,
    port: number,
    hooks: { ready?: () => void; failed?: () => void } = {}
  ): void {
    const failed = (message: string): void => {
      this.noteFailure(entry, run, { code: 'target-unreachable', message })
      if (hooks.failed) hooks.failed()
      else link.close()
    }
    try {
      this.client.forwardOut(socket.remoteAddress ?? LOCAL_V4, socket.remotePort ?? 0, host, port, (err, stream) => {
        if (err) return failed(err.message)
        if (socket.destroyed || !this.isCurrent(entry, run)) {
          stream.destroy()
          link.close()
          return
        }
        this.noteFailure(entry, run, undefined)
        hooks.ready?.()
        link.join(stream)
      })
    } catch (err) {
      failed(messageOf(err))
    }
  }

  private acceptLocal(entry: Entry, run: number, socket: Socket): void {
    if (!this.isCurrent(entry, run)) return void socket.destroy()
    this.forward(entry, run, this.link(entry, socket), socket, entry.config.targetHost, entry.config.targetPort)
  }

  /** SOCKS5: the client says where to go, then the connection is forwarded like a local tunnel's. */
  private acceptSocks(entry: Entry, run: number, socket: Socket): void {
    if (!this.isCurrent(entry, run)) return void socket.destroy()
    const link = this.link(entry, socket)
    let buffer = Buffer.alloc(0)
    let greeted = false
    const reply = (bytes: Buffer | undefined): void => {
      if (bytes && socket.writable) socket.end(bytes, () => link.close())
      else link.close()
    }
    const timer = setTimeout(link.close, SOCKS_HANDSHAKE_TIMEOUT_MS)
    const done = (): void => {
      clearTimeout(timer)
      socket.removeListener('data', onData)
      socket.removeListener('close', done)
    }
    const tooLong = (): void => {
      if (buffer.length <= SOCKS_HANDSHAKE_MAX_BYTES) return
      done()
      link.close()
    }
    const onData = (chunk: Buffer): void => {
      buffer = Buffer.concat([buffer, chunk])
      if (!greeted) {
        const greeting = parseSocksGreeting(buffer)
        if (greeting.kind === 'more') return tooLong()
        if (greeting.kind === 'fail') {
          done()
          return reply(greeting.reply)
        }
        greeted = true
        buffer = buffer.subarray(greeting.used)
        socket.write(socksMethodReply(true))
      }
      const request = parseSocksRequest(buffer)
      if (request.kind === 'more') return tooLong()
      done()
      if (request.kind === 'fail') return reply(request.reply)
      const early = buffer.subarray(request.used)
      socket.pause()
      this.forward(entry, run, link, socket, request.value.host, request.value.port, {
        ready: () => {
          socket.write(socksReply(SOCKS_REPLY.ok))
          // Bytes sent ahead of the reply belong to the destination.
          if (early.length > 0) socket.unshift(early)
        },
        failed: () => reply(socksReply(SOCKS_REPLY.hostUnreachable))
      })
    }
    socket.on('close', done)
    socket.on('data', onData)
  }

  private onRemoteConnection = (info: { destPort: number }, accept: () => ClientChannel, reject: () => void): void => {
    const entry = [...this.entries.values()].find(
      (e) => e.config.type === 'remote' && e.state === 'active' && e.config.listenPort === info.destPort
    )
    if (!entry) return reject()
    const run = entry.run
    let answered = false
    const socket = connect({ host: entry.config.targetHost, port: entry.config.targetPort, allowHalfOpen: true })
    const link = this.link(entry, socket)
    socket.once('error', (err) => {
      if (!answered) this.noteFailure(entry, run, { code: 'target-unreachable', message: err.message })
    })
    // Also when the tunnel is stopped before the target answered: the server is still waiting for a yes or no.
    socket.once('close', () => {
      if (!answered) reject()
      answered = true
    })
    socket.once('connect', () => {
      if (answered || socket.destroyed) return
      answered = true
      this.noteFailure(entry, run, undefined)
      link.join(accept())
    })
  }
}
