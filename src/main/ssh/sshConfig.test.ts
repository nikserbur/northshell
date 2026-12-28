import { describe, expect, it } from 'vitest'
import { parseSshConfig } from './sshConfig'

const sample = `
# comment
Host *
  ServerAliveInterval 30

Host web prod-web
  HostName 10.0.0.10
  User deploy
  Port 2222
  IdentityFile ~/.ssh/id_web

Host db
    hostname=db.internal
    user = postgres

Host bastion-?
  User root

Match host foo
  User nobody

Host plain
`

describe('parseSshConfig', () => {
  const hosts = parseSshConfig(sample, '/Users/me')

  it('skips wildcard and match blocks', () => {
    expect(hosts.map((h) => h.alias)).toEqual(['web', 'db', 'plain'])
  })

  it('reads host details and expands ~ in IdentityFile', () => {
    expect(hosts[0]).toEqual({ alias: 'web', host: '10.0.0.10', port: 2222, username: 'deploy', identityFile: '/Users/me/.ssh/id_web', tunnels: [] })
  })

  it('supports = separators and case-insensitive keys', () => {
    expect(hosts[1]).toEqual({ alias: 'db', host: 'db.internal', port: 22, username: 'postgres', identityFile: '', tunnels: [] })
  })

  it('uses the alias as host name when HostName is missing', () => {
    expect(hosts[2]).toEqual({ alias: 'plain', host: 'plain', port: 22, username: '', identityFile: '', tunnels: [] })
  })

  it('ignores invalid ports', () => {
    expect(parseSshConfig('Host x\n Port 99999\n', '/h')[0].port).toBe(22)
  })

  it('reads LocalForward, RemoteForward and DynamicForward as tunnels', () => {
    const text = [
      'Host db',
      '  LocalForward 5433 localhost:5432',
      '  LocalForward 127.0.0.1:8080 [::1]:80',
      '  RemoteForward 9000 localhost:3000',
      '  DynamicForward 1080',
      '  LocalForward /tmp/app.sock localhost:80',
      '  LocalForward 0 localhost:80'
    ].join('\n')
    expect(parseSshConfig(text, '/h')[0].tunnels).toEqual([
      { type: 'local', listenPort: 5433, targetHost: 'localhost', targetPort: 5432 },
      { type: 'local', listenPort: 8080, targetHost: '::1', targetPort: 80 },
      { type: 'remote', listenPort: 9000, targetHost: 'localhost', targetPort: 3000 },
      { type: 'dynamic', listenPort: 1080, targetHost: '', targetPort: 0 }
    ])
  })
})
