import { describe, expect, it } from 'vitest'
import {
  compareFolders,
  compareSessions,
  folderAncestry,
  folderName,
  isWithinFolder,
  listFolders,
  normalizeFolder,
  parentFolder,
  rebaseFolder,
  splitFolder
} from './sessionFolders'

describe('folder paths', () => {
  it('reads a slash as a level, however it is spaced', () => {
    expect(splitFolder('Production / Web')).toEqual(['Production', 'Web'])
    expect(splitFolder('Production/Web')).toEqual(['Production', 'Web'])
    expect(splitFolder('  Production  /Web / ')).toEqual(['Production', 'Web'])
    expect(splitFolder('prod')).toEqual(['prod'])
  })

  it('has no levels for an empty name or for slashes alone', () => {
    expect(splitFolder('')).toEqual([])
    expect(splitFolder('   ')).toEqual([])
    expect(splitFolder(' / // ')).toEqual([])
  })

  it('spells the same folder the same way', () => {
    expect(normalizeFolder('a/b')).toBe('a / b')
    expect(normalizeFolder(' a /  b/')).toBe('a / b')
    expect(normalizeFolder('a / b')).toBe('a / b')
    expect(normalizeFolder('ssh config')).toBe('ssh config')
    expect(normalizeFolder(' // ')).toBe('')
  })

  it('names the parent, the folder itself and the folders above it', () => {
    expect(parentFolder('a / b / c')).toBe('a / b')
    expect(parentFolder('a')).toBe('')
    expect(parentFolder('')).toBe('')
    expect(folderName('a / b / c')).toBe('c')
    expect(folderName('')).toBe('')
    expect(folderAncestry('a/b/c')).toEqual(['a', 'a / b', 'a / b / c'])
    expect(folderAncestry('')).toEqual([])
  })

  it('tells what is inside a folder by whole levels, not by prefix', () => {
    expect(isWithinFolder('prod / web', 'prod')).toBe(true)
    expect(isWithinFolder('prod', 'prod')).toBe(true)
    expect(isWithinFolder('production', 'prod')).toBe(false)
    expect(isWithinFolder('prod', 'prod / web')).toBe(false)
    expect(isWithinFolder('Prod / web', 'prod')).toBe(false)
    expect(isWithinFolder('prod', '')).toBe(false)
    expect(isWithinFolder('', '')).toBe(false)
  })
})

describe('rebaseFolder', () => {
  it('renames a folder and takes the folders below it along', () => {
    expect(rebaseFolder('prod', 'prod', 'live')).toBe('live')
    expect(rebaseFolder('prod / web', 'prod', 'live')).toBe('live / web')
    expect(rebaseFolder('prod / web / eu', 'prod / web', 'prod / www')).toBe('prod / www / eu')
  })

  it('moves a folder into another one or out to the top', () => {
    expect(rebaseFolder('web / eu', 'web', 'prod / web')).toBe('prod / web / eu')
    expect(rebaseFolder('prod / web / eu', 'prod / web', 'web')).toBe('web / eu')
  })

  it('removes a level when the target is the parent', () => {
    expect(rebaseFolder('prod / web', 'prod / web', 'prod')).toBe('prod')
    expect(rebaseFolder('prod / web / eu', 'prod / web', 'prod')).toBe('prod / eu')
    expect(rebaseFolder('prod', 'prod', '')).toBe('')
    expect(rebaseFolder('prod / web', 'prod', '')).toBe('web')
  })

  it('leaves other folders alone, similar names included', () => {
    expect(rebaseFolder('production', 'prod', 'live')).toBe('production')
    expect(rebaseFolder('lab', 'prod', 'live')).toBe('lab')
    expect(rebaseFolder('', 'prod', 'live')).toBe('')
    expect(rebaseFolder('lab/x', 'prod', 'live')).toBe('lab / x')
  })

  it('wraps a folder into a new one of the same name', () => {
    expect(rebaseFolder('a', 'a', 'a / a')).toBe('a / a')
    expect(rebaseFolder('a / b', 'a', 'a / a')).toBe('a / a / b')
  })
})

describe('listFolders', () => {
  it('lists every folder once, the ones that hold only folders included', () => {
    const sessions = [{ folder: 'prod / web' }, { folder: 'lab' }, { folder: '' }, { folder: 'prod/web' }, { folder: 'prod / db' }]
    expect(listFolders(sessions)).toEqual(['lab', 'prod', 'prod / db', 'prod / web'])
  })

  it('puts a folder right before its own subfolders', () => {
    expect(['a b', 'a / z', 'a', 'a / b'].sort(compareFolders)).toEqual(['a', 'a / b', 'a / z', 'a b'])
  })
})

describe('compareSessions', () => {
  const names = (list: { name: string; order?: number }[]): string[] => [...list].sort(compareSessions).map((s) => s.name)

  it('orders sessions by name when none was put in place by hand', () => {
    expect(names([{ name: 'web' }, { name: 'api' }, { name: 'db' }])).toEqual(['api', 'db', 'web'])
  })

  it('puts the placed ones first, in their order, and the others after them by name', () => {
    expect(names([{ name: 'new' }, { name: 'web', order: 0 }, { name: 'added' }, { name: 'api', order: 1 }])).toEqual(['web', 'api', 'added', 'new'])
  })

  it('falls back to the name for two sessions at the same place', () => {
    expect(names([{ name: 'web copy', order: 2 }, { name: 'api', order: 3 }, { name: 'web', order: 2 }])).toEqual(['web', 'web copy', 'api'])
  })
})
