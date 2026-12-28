/** The folder tree of an import preview and the rules of its checkboxes. Sessions are referred to by index. */

export interface ImportTreeFolder {
  name: string
  /** Unique within the tree. */
  key: string
  folders: ImportTreeFolder[]
  /** Sessions directly in this folder. */
  items: number[]
}

interface Listed {
  path: readonly string[]
  duplicate: boolean
}

/** Groups sessions by their folder path. The root folder holds the sessions without one. */
export function buildImportTree(sessions: readonly Pick<Listed, 'path'>[]): ImportTreeFolder {
  const root: ImportTreeFolder = { name: '', key: '', folders: [], items: [] }
  sessions.forEach((session, index) => {
    let folder = root
    for (const name of session.path) {
      let next = folder.folders.find((f) => f.name === name)
      if (!next) {
        next = { name, key: `${folder.key}/${folder.folders.length}`, folders: [], items: [] }
        folder.folders.push(next)
      }
      folder = next
    }
    folder.items.push(index)
  })
  return root
}

export function indicesUnder(folder: ImportTreeFolder): number[] {
  return [...folder.items, ...folder.folders.flatMap(indicesUnder)]
}

/** Everything is ticked at first, except what is already saved. */
export function defaultSelection(sessions: readonly Listed[]): Set<number> {
  return new Set(sessions.flatMap((s, i) => (s.duplicate ? [] : [i])))
}

export type GroupState = 'all' | 'some' | 'none' | 'empty'

/**
 * State of a checkbox that stands for many sessions. Duplicates do not count: such a checkbox never
 * ticks them, so that importing a whole folder cannot add a session twice. They are ticked one by one.
 */
export function groupState(indices: readonly number[], selected: ReadonlySet<number>, sessions: readonly Listed[]): GroupState {
  const fresh = indices.filter((i) => !sessions[i].duplicate)
  if (fresh.length === 0) return 'empty'
  const on = fresh.filter((i) => selected.has(i)).length
  return on === 0 ? 'none' : on === fresh.length ? 'all' : 'some'
}

/** Ticks every new session of the group, or clears the group — duplicates included — when all were ticked. */
export function toggleGroup(indices: readonly number[], selected: ReadonlySet<number>, sessions: readonly Listed[]): Set<number> {
  const next = new Set(selected)
  if (groupState(indices, selected, sessions) === 'all') indices.forEach((i) => next.delete(i))
  else indices.forEach((i) => !sessions[i].duplicate && next.add(i))
  return next
}

export function toggleOne(index: number, selected: ReadonlySet<number>): Set<number> {
  const next = new Set(selected)
  if (!next.delete(index)) next.add(index)
  return next
}
