import { connect, createServer, type AddressInfo, type Server as NetServer, type Socket } from 'node:net'
import { Client, Server as SshServer, utils, type Connection } from 'ssh2'
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import type { TunnelConfig, TunnelStatus } from '@shared/tunnels'
import { TunnelManager } from './tunnels'

/**
 * A real SSH server in this process: it connects wherever a client asks (`direct-tcpip`) and listens
 * where a client asks (`tcpip-forward`), which is all sshd does for tunnels.
 */
function startSshServer(hostKey: string, opts: { refuseForwardIn?: boolean } = {}): Promise<{ port: number; close: () => void }> {
  const sockets = new Set<Socket>()
  const listeners = new Map<number, NetServer>()
  const server = new SshServer({ hostKeys: [hostKey] }, (client: Connection) => {
    client.on('authentication', (ctx) => ctx.accept())
    client.on('error', () => undefined)
    client.on('ready', () => {
      client.on('tcpip', (accept, reject, info) => {
        const out = connect({ host: info.destIP, port: info.destPort, allowHalfOpen: true })
        sockets.add(out)
        out.once('error', () => reject())
        out.once('connect', () => {
          out.removeAllListeners('error')
          out.on('error', () => undefined)
          const channel = accept()
          channel.on('error', () => undefined)
          channel.pipe(out).pipe(channel)
        })
      })
      client.on('request', (accept, reject, name, info) => {
        if (name === 'tcpip-forward') {
          if (opts.refuseForwardIn) return reject?.()
          const listener = createServer({ allowHalfOpen: true }, (socket) => {
            sockets.add(socket)
            socket.on('error', () => undefined)
            client.forwardOut(info.bindAddr, info.bindPort, socket.remoteAddress ?? '', socket.remotePort ?? 0, (err, channel) => {
              if (err) return void socket.destroy()
              channel.on('error', () => undefined)
              socket.pipe(channel).pipe(socket)
            })
          })
          listener.once('error', () => reject?.())
          listener.listen(info.bindPort, '127.0.0.1', () => {
            listeners.set(info.bindPort, listener)
            accept?.()
          })
        } else if (name === 'cancel-tcpip-forward') {
          listeners.get(info.bindPort)?.close()
          listeners.delete(info.bindPort)
          accept?.()
        } else reject?.()
      })
    })
  })
  server.on('connection', (c) => c.on('error', () => undefined))
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () =>
      resolve({
        port: (server.address() as AddressInfo).port,
        close: () => {
          for (const l of listeners.values()) l.close()
          for (const s of sockets) s.destroy()
          server.close()
        }
      })
    )
  })
}

function connectClient(port: number): Promise<Client> {
  return new Promise((resolve, reject) => {
    const client = new Client()
    client.on('ready', () => resolve(client))
    client.on('error', reject)
    client.connect({ host: '127.0.0.1', port, username: 'test', password: 'x' })
  })
}

/** Answers every connection with `prefix` followed by what it received. */
function startEcho(prefix: string): Promise<{ port: number; close: () => void }> {
  const sockets = new Set<Socket>()
  const server = createServer((socket) => {
    sockets.add(socket)
    socket.on('error', () => undefined)
    socket.on('data', (d) => socket.write(`${prefix}${d.toString()}`))
  })
  return new Promise((resolve) =>
    server.listen(0, '127.0.0.1', () =>
      resolve({
        port: (server.address() as AddressInfo).port,
        close: () => {
          for (const s of sockets) s.destroy()
          server.close()
        }
      })
    )
  )
}

function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const server = createServer()
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as AddressInfo
      server.close(() => resolve(port))
    })
  })
}

/** Sends `text` to a port of this machine and resolves with the first answer, or rejects when the connection fails. */
function ask(port: number, text: string, host = '127.0.0.1'): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = connect({ port, host })
    const timer = setTimeout(() => {
      socket.destroy()
      reject(new Error('no answer'))
    }, 3000)
    const finish = (fn: () => void): void => {
      clearTimeout(timer)
      socket.destroy()
      fn()
    }
    socket.once('connect', () => socket.write(text))
    socket.once('data', (d) => finish(() => resolve(d.toString())))
    socket.once('error', (err) => finish(() => reject(err)))
    socket.once('close', () => finish(() => reject(new Error('closed without an answer'))))
  })
}

async function until(check: () => boolean, what: string, timeout = 4000): Promise<void> {
  const end = Date.now() + timeout
  while (!check()) {
    if (Date.now() > end) throw new Error(`Timed out waiting for ${what}`)
    await new Promise((r) => setTimeout(r, 15))
  }
}

const tunnel = (patch: Partial<TunnelConfig>): TunnelConfig => ({
  id: 'a',
  type: 'local',
  listenPort: 0,
  targetHost: '127.0.0.1',
  targetPort: 0,
  enabled: true,
  ...patch
})

describe('TunnelManager', () => {
  let hostKey = ''
  let ssh: { port: number; close: () => void }
  let echo: { port: number; close: () => void }
  let client: Client
  let manager: TunnelManager
  let latest: TunnelStatus[] = []
  const state = (id = 'a'): TunnelStatus | undefined => latest.find((t) => t.config.id === id)
  const waitFor = (id: string, wanted: TunnelStatus['state']): Promise<void> => until(() => state(id)?.state === wanted, `${id} to be ${wanted}`)

  beforeAll(() => {
    hostKey = utils.generateKeyPairSync('ed25519').private
  })

  beforeEach(async () => {
    latest = []
    ssh = await startSshServer(hostKey)
    echo = await startEcho('echo:')
    client = await connectClient(ssh.port)
    manager = new TunnelManager(client, (list) => (latest = list))
  })

  afterEach(() => {
    manager.dispose()
    client.end()
    echo.close()
    ssh.close()
  })

  it('forwards a port of this machine to a host the server can reach', async () => {
    const port = await freePort()
    manager.apply([tunnel({ listenPort: port, targetPort: echo.port })])
    await waitFor('a', 'active')
    expect(await ask(port, 'hi')).toBe('echo:hi')
    expect(await ask(port, 'again')).toBe('echo:again')
    await until(() => state()?.connections === 0, 'connections to close')
    expect(state()?.lastFailure).toBeUndefined()
  })

  it('also listens on the IPv6 loopback, where `localhost` often points first', async () => {
    const port = await freePort()
    manager.apply([tunnel({ listenPort: port, targetPort: echo.port })])
    await waitFor('a', 'active')
    expect(await ask(port, 'six', '::1')).toBe('echo:six')
  })

  it('counts open connections', async () => {
    const port = await freePort()
    manager.apply([tunnel({ listenPort: port, targetPort: echo.port })])
    await waitFor('a', 'active')
    const socket = connect({ port, host: '127.0.0.1' })
    socket.on('error', () => undefined)
    await until(() => state()?.connections === 1, 'one connection')
    socket.destroy()
    await until(() => state()?.connections === 0, 'no connections')
  })

  it('stays open and says why when the target cannot be reached', async () => {
    const port = await freePort()
    const dead = await freePort()
    manager.apply([tunnel({ listenPort: port, targetPort: dead })])
    await waitFor('a', 'active')
    await expect(ask(port, 'hi')).rejects.toThrow()
    await until(() => state()?.lastFailure?.code === 'target-unreachable', 'the failure to be noted')
    expect(state()?.state).toBe('active')
  })

  it('forgets an earlier failure once a connection gets through', async () => {
    const port = await freePort()
    const targetPort = await freePort()
    manager.apply([tunnel({ listenPort: port, targetPort })])
    await waitFor('a', 'active')
    await expect(ask(port, 'hi')).rejects.toThrow()
    await until(() => Boolean(state()?.lastFailure), 'the failure to be noted')
    const late = createServer((s) => s.on('data', (d) => s.write(`late:${d.toString()}`)))
    await new Promise<void>((r) => late.listen(targetPort, '127.0.0.1', r))
    try {
      expect(await ask(port, 'hi')).toBe('late:hi')
      await until(() => !state()?.lastFailure, 'the failure to be cleared')
    } finally {
      late.close()
    }
  })

  it('refuses a port another program is listening on, even on all addresses', async () => {
    const other = createServer()
    await new Promise<void>((r) => other.listen(0, r))
    const port = (other.address() as AddressInfo).port
    try {
      manager.apply([tunnel({ listenPort: port, targetPort: echo.port })])
      await waitFor('a', 'error')
      expect(state()?.error?.code).toBe('port-in-use')
    } finally {
      other.close()
    }
  })

  it('refuses a port held by a tunnel of another connection, and takes it once that one stops', async () => {
    const port = await freePort()
    const otherClient = await connectClient(ssh.port)
    let otherLatest: TunnelStatus[] = []
    const other = new TunnelManager(otherClient, (list) => (otherLatest = list))
    try {
      manager.apply([tunnel({ listenPort: port, targetPort: echo.port })])
      await waitFor('a', 'active')
      other.apply([tunnel({ listenPort: port, targetPort: echo.port })])
      await until(() => otherLatest[0]?.state === 'error', 'the second tunnel to fail')
      expect(otherLatest[0].error?.code).toBe('port-in-use')
      manager.setEnabled('a', false)
      await waitFor('a', 'stopped')
      other.setEnabled('a', true)
      await until(() => otherLatest[0]?.state === 'active', 'the second tunnel to start')
      expect(await ask(port, 'hi')).toBe('echo:hi')
    } finally {
      other.dispose()
      otherClient.end()
    }
  })

  it('does not start a tunnel that is switched off, and starts and stops it on request', async () => {
    const port = await freePort()
    manager.apply([tunnel({ listenPort: port, targetPort: echo.port, enabled: false })])
    await waitFor('a', 'stopped')
    await expect(ask(port, 'hi')).rejects.toThrow()
    manager.setEnabled('a', true)
    await waitFor('a', 'active')
    expect(await ask(port, 'hi')).toBe('echo:hi')
    manager.setEnabled('a', false)
    await waitFor('a', 'stopped')
    await expect(ask(port, 'hi')).rejects.toThrow()
  })

  it('closes open connections when a tunnel stops', async () => {
    const port = await freePort()
    manager.apply([tunnel({ listenPort: port, targetPort: echo.port })])
    await waitFor('a', 'active')
    const socket = connect({ port, host: '127.0.0.1' })
    socket.on('error', () => undefined)
    const closed = new Promise<void>((r) => socket.once('close', () => r()))
    await until(() => state()?.connections === 1, 'one connection')
    manager.setEnabled('a', false)
    await closed
  })

  it('applies an edited list: restarts what changed, keeps what did not, drops what is gone', async () => {
    const [p1, p2, p3] = [await freePort(), await freePort(), await freePort()]
    const other = await startEcho('other:')
    try {
      manager.apply([tunnel({ id: 'a', listenPort: p1, targetPort: echo.port }), tunnel({ id: 'b', listenPort: p2, targetPort: echo.port })])
      await waitFor('a', 'active')
      await waitFor('b', 'active')
      const kept = connect({ port: p1, host: '127.0.0.1' })
      kept.on('error', () => undefined)
      await until(() => state('a')?.connections === 1, 'a connection through the kept tunnel')

      manager.apply([tunnel({ id: 'a', listenPort: p1, targetPort: echo.port }), tunnel({ id: 'c', listenPort: p3, targetPort: other.port })])
      await waitFor('c', 'active')
      expect(latest.map((t) => t.config.id)).toEqual(['a', 'c'])
      expect(state('a')?.connections).toBe(1)
      expect(await ask(p3, 'hi')).toBe('other:hi')
      await expect(ask(p2, 'hi')).rejects.toThrow()

      // Same id, another target: the tunnel is reopened to the new place.
      manager.apply([tunnel({ id: 'a', listenPort: p1, targetPort: other.port })])
      await until(() => state('a')?.state === 'active' && state('a')?.config.targetPort === other.port, 'the tunnel to restart')
      expect(await ask(p1, 'hi')).toBe('other:hi')
      kept.destroy()
    } finally {
      other.close()
    }
  })

  it('follows the saved switch but leaves a tunnel alone when nothing about it changed', async () => {
    const port = await freePort()
    const config = tunnel({ listenPort: port, targetPort: echo.port })
    manager.apply([config])
    await waitFor('a', 'active')
    manager.setEnabled('a', false)
    await waitFor('a', 'stopped')
    // Saving the connection again without touching this tunnel does not undo the manual stop.
    manager.apply([config])
    await new Promise((r) => setTimeout(r, 150))
    expect(state()?.state).toBe('stopped')
    manager.apply([{ ...config, enabled: false }])
    manager.apply([{ ...config, enabled: true }])
    await waitFor('a', 'active')
  })

  it('frees its ports when disposed', async () => {
    const port = await freePort()
    manager.apply([tunnel({ listenPort: port, targetPort: echo.port })])
    await waitFor('a', 'active')
    manager.dispose()
    await expect(ask(port, 'hi')).rejects.toThrow()
    const again = createServer()
    await new Promise<void>((resolve, reject) => {
      again.once('error', reject)
      again.listen(port, '127.0.0.1', () => resolve())
    })
    again.close()
  })

  it('does not leave a listener behind when stopped while the port is being opened', async () => {
    const port = await freePort()
    manager.apply([tunnel({ listenPort: port, targetPort: echo.port })])
    manager.setEnabled('a', false)
    await new Promise((r) => setTimeout(r, 300))
    expect(state()?.state).toBe('stopped')
    await expect(ask(port, 'hi')).rejects.toThrow()
  })

  describe('SOCKS proxy', () => {
    const socksConnect = (port: number, host: string, targetPort: number): Promise<{ socket: Socket; reply: Buffer }> =>
      new Promise((resolve, reject) => {
        const socket = connect({ port, host: '127.0.0.1' })
        let stage = 0
        socket.once('error', reject)
        socket.once('connect', () => socket.write(Buffer.from([5, 1, 0])))
        socket.on('data', function onData(d: Buffer) {
          if (stage === 0) {
            stage = 1
            if (d[0] !== 5 || d[1] !== 0) return reject(new Error('greeting refused'))
            const name = Buffer.from(host)
            socket.write(Buffer.concat([Buffer.from([5, 1, 0, 3, name.length]), name, Buffer.from([targetPort >> 8, targetPort & 0xff])]))
          } else {
            socket.removeListener('data', onData)
            resolve({ socket, reply: d })
          }
        })
      })

    it('connects wherever the client asks, through the server', async () => {
      const port = await freePort()
      manager.apply([tunnel({ type: 'dynamic', listenPort: port, targetHost: '', targetPort: 0 })])
      await waitFor('a', 'active')
      const { socket, reply } = await socksConnect(port, '127.0.0.1', echo.port)
      expect(reply[1]).toBe(0)
      const answer = new Promise<string>((r) => socket.once('data', (d) => r(d.toString())))
      socket.write('via socks')
      expect(await answer).toBe('echo:via socks')
      socket.destroy()
    })

    it('answers "host unreachable" when the server cannot connect', async () => {
      const port = await freePort()
      const dead = await freePort()
      manager.apply([tunnel({ type: 'dynamic', listenPort: port, targetHost: '', targetPort: 0 })])
      await waitFor('a', 'active')
      const { socket, reply } = await socksConnect(port, '127.0.0.1', dead)
      expect(reply[1]).toBe(4)
      socket.destroy()
      await until(() => state()?.lastFailure?.code === 'target-unreachable', 'the failure to be noted')
    })

    it('hangs up on a client that speaks HTTP to it', async () => {
      const port = await freePort()
      manager.apply([tunnel({ type: 'dynamic', listenPort: port, targetHost: '', targetPort: 0 })])
      await waitFor('a', 'active')
      await expect(ask(port, 'GET / HTTP/1.1\r\n\r\n')).rejects.toThrow()
      await until(() => state()?.connections === 0, 'the connection to close')
    })
  })

  describe('remote tunnels', () => {
    it('forwards a port of the server to a host this machine can reach', async () => {
      const port = await freePort()
      manager.apply([tunnel({ type: 'remote', listenPort: port, targetPort: echo.port })])
      await waitFor('a', 'active')
      // The test server listens on this machine, so its port is reachable right here.
      expect(await ask(port, 'back')).toBe('echo:back')
      await until(() => state()?.connections === 0, 'connections to close')
    })

    it('asks the server to stop listening when the tunnel stops', async () => {
      const port = await freePort()
      let closed = false
      manager.apply([tunnel({ type: 'remote', listenPort: port, targetPort: echo.port })])
      await waitFor('a', 'active')
      manager.setEnabled('a', false)
      await waitFor('a', 'stopped')
      // The server closes its listener a moment after it is asked to.
      await until(() => {
        void ask(port, 'hi').catch(() => (closed = true))
        return closed
      }, 'the server to close the port')
    })

    it('says so when the target on this machine is not there', async () => {
      const port = await freePort()
      const dead = await freePort()
      manager.apply([tunnel({ type: 'remote', listenPort: port, targetPort: dead })])
      await waitFor('a', 'active')
      await expect(ask(port, 'hi')).rejects.toThrow()
      await until(() => state()?.lastFailure?.code === 'target-unreachable', 'the failure to be noted')
    })

    it('reports a server that refuses to listen', async () => {
      const strict = await startSshServer(hostKey, { refuseForwardIn: true })
      const strictClient = await connectClient(strict.port)
      let list: TunnelStatus[] = []
      const strictManager = new TunnelManager(strictClient, (l) => (list = l))
      try {
        strictManager.apply([tunnel({ type: 'remote', listenPort: await freePort(), targetPort: echo.port })])
        await until(() => list[0]?.state === 'error', 'the refusal')
        expect(list[0].error?.code).toBe('server-refused')
      } finally {
        strictManager.dispose()
        strictClient.end()
        strict.close()
      }
    })
  })
})
