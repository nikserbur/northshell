import { describe, expect, it } from 'vitest'
import { connectionKey, folderOfPath, groupSkipped, MAX_FOLDER_LENGTH } from './sessionImport'

describe('folderOfPath', () => {
  it('joins nested folders into one name', () => {
    expect(folderOfPath(['Connections', 'Production', 'Web'])).toBe('Connections / Production / Web')
    expect(folderOfPath(['Lab'])).toBe('Lab')
    expect(folderOfPath([])).toBe('')
  })

  it('drops empty parts and outer spaces', () => {
    expect(folderOfPath(['  A ', '', '   ', 'B'])).toBe('A / B')
  })

  it('never exceeds what a session folder may hold', () => {
    const long = folderOfPath(['x'.repeat(60), 'y'.repeat(37), 'z'.repeat(40)])
    expect(long.length).toBeLessThanOrEqual(MAX_FOLDER_LENGTH)
    expect(long).toBe(long.trim())
  })
})

describe('connectionKey', () => {
  it('matches the same account on the same machine', () => {
    const key = connectionKey({ host: 'Web.Example.com', port: 22, username: 'root' })
    expect(connectionKey({ host: ' web.example.com ', port: 22, username: 'root' })).toBe(key)
    expect(connectionKey({ host: 'web.example.com', port: 2222, username: 'root' })).not.toBe(key)
    expect(connectionKey({ host: 'web.example.com', port: 22, username: 'Root' })).not.toBe(key)
    expect(connectionKey({ host: 'web2.example.com', port: 22, username: 'root' })).not.toBe(key)
    expect(connectionKey({ host: '[2001:db8::1]', port: 22, username: 'root' })).toBe(connectionKey({ host: '2001:DB8::1', port: 22, username: 'root' }))
  })
})

describe('groupSkipped', () => {
  it('counts per type and reason, the most frequent first', () => {
    const groups = groupSkipped([
      { name: 'a', type: 'VNC', reason: 'unsupported' },
      { name: 'b', type: 'RDP', reason: 'unsupported' },
      { name: 'c', type: 'RDP', reason: 'unsupported' },
      { name: 'd', type: 'SSH', reason: 'deleted' },
      { name: 'e', type: 'RDP', reason: 'deleted' },
      { name: 'f', type: 'RDP', reason: 'unsupported' }
    ])
    expect(groups).toEqual([
      { type: 'RDP', reason: 'unsupported', count: 3 },
      { type: 'RDP', reason: 'deleted', count: 1 },
      { type: 'SSH', reason: 'deleted', count: 1 },
      { type: 'VNC', reason: 'unsupported', count: 1 }
    ])
    expect(groupSkipped([])).toEqual([])
  })
})
