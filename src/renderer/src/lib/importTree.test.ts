import { describe, expect, it } from 'vitest'
import { buildImportTree, defaultSelection, groupState, indicesUnder, toggleGroup, toggleOne } from './importTree'

const sessions = [
  { path: ['Connections', 'Prod', 'Web'], duplicate: false },
  { path: ['Connections', 'Prod', 'Web'], duplicate: true },
  { path: ['Connections', 'Prod'], duplicate: false },
  { path: ['Connections', 'Lab'], duplicate: true },
  { path: [], duplicate: false },
  { path: ['Connections'], duplicate: false }
]
const all = sessions.map((_, i) => i)

describe('import preview tree', () => {
  const tree = buildImportTree(sessions)

  it('nests folders by path and keeps the order of the document', () => {
    expect(tree.items).toEqual([4])
    expect(tree.folders.map((f) => f.name)).toEqual(['Connections'])
    const connections = tree.folders[0]
    expect(connections.items).toEqual([5])
    expect(connections.folders.map((f) => [f.name, f.items])).toEqual([
      ['Prod', [2]],
      ['Lab', [3]]
    ])
    expect(connections.folders[0].folders[0]).toMatchObject({ name: 'Web', items: [0, 1] })
  })

  it('gives every folder its own key, also when names repeat', () => {
    const repeated = buildImportTree([{ path: ['A', 'X'] }, { path: ['B', 'X'] }, { path: ['X'] }])
    const keys = [repeated, ...repeated.folders, ...repeated.folders.flatMap((f) => f.folders)].map((f) => f.key)
    expect(new Set(keys).size).toBe(keys.length)
  })

  it('collects the sessions under a folder', () => {
    expect(indicesUnder(tree).sort()).toEqual(all)
    expect(indicesUnder(tree.folders[0].folders[0]).sort()).toEqual([0, 1, 2])
  })

  it('ticks everything but the duplicates at first', () => {
    expect([...defaultSelection(sessions)]).toEqual([0, 2, 4, 5])
  })

  it('judges a group by its new sessions only', () => {
    const initial = defaultSelection(sessions)
    expect(groupState(all, initial, sessions)).toBe('all')
    expect(groupState(all, new Set([0]), sessions)).toBe('some')
    expect(groupState(all, new Set([1, 3]), sessions)).toBe('none')
    expect(groupState([3], initial, sessions)).toBe('empty')
    expect(groupState([], initial, sessions)).toBe('empty')
  })

  it('never ticks a duplicate through a group, and clears it with the group', () => {
    const none = toggleGroup(all, defaultSelection(sessions), sessions)
    expect([...none]).toEqual([])
    expect([...toggleGroup(all, none, sessions)].sort()).toEqual([0, 2, 4, 5])
    expect([...toggleGroup([0, 1], new Set([1]), sessions)].sort()).toEqual([0, 1])
    expect([...toggleGroup([0, 1], new Set([0, 1]), sessions)]).toEqual([])
    expect([...toggleGroup([3], new Set(), sessions)]).toEqual([])
  })

  it('ticks a single session, duplicate or not', () => {
    expect([...toggleOne(1, new Set([0]))].sort()).toEqual([0, 1])
    expect([...toggleOne(0, new Set([0]))]).toEqual([])
  })
})
