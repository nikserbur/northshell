import { compareSessions, folderName, isWithinFolder, joinFolder, MAX_FOLDER_LENGTH, rebaseFolder, splitFolder } from '@shared/sessionFolders'

/** The sidebar's folder tree, what is collapsed in it, and where a dragged row may be dropped. */

export interface SessionFolder<S> {
  /** Full path: `Production / Web`. */
  path: string
  /** The folder's own name: `Web`. */
  name: string
  folders: SessionFolder<S>[]
  /** Sessions directly in this folder. */
  sessions: S[]
  /** Sessions in this folder and in every folder below it. */
  total: number
}

export interface SessionTree<S> {
  folders: SessionFolder<S>[]
  /** Sessions that are in no folder. */
  loose: S[]
}

interface Listed {
  name: string
  folder: string
  order?: number
}

const byName = (a: { name: string }, b: { name: string }): number => a.name.localeCompare(b.name)

function sortFolder<S extends Listed>(folder: SessionFolder<S>): number {
  folder.folders.sort(byName)
  folder.sessions.sort(compareSessions)
  folder.total = folder.sessions.length + folder.folders.reduce((sum, child) => sum + sortFolder(child), 0)
  return folder.total
}

/**
 * Groups sessions by folder path, folders first. Folders are in name order; so are sessions, except
 * the ones that were put in place by hand, which lead their folder in that order.
 */
export function buildSessionTree<S extends Listed>(sessions: readonly S[]): SessionTree<S> {
  const root: SessionFolder<S> = { path: '', name: '', folders: [], sessions: [], total: 0 }
  const index = new Map<string, SessionFolder<S>>([['', root]])
  for (const session of sessions) {
    let folder = root
    const parts = splitFolder(session.folder)
    parts.forEach((name, depth) => {
      const path = joinFolder(parts.slice(0, depth + 1))
      let next = index.get(path)
      if (!next) {
        next = { path, name, folders: [], sessions: [], total: 0 }
        index.set(path, next)
        folder.folders.push(next)
      }
      folder = next
    })
    folder.sessions.push(session)
  }
  sortFolder(root)
  return { folders: root.folders, loose: root.sessions }
}

/** The sessions without a folder are shown as a group of their own; this is its key among the collapsed ones. */
export const LOOSE = ''

const MAX_REMEMBERED = 2000

/** Reads the remembered collapsed folders; anything unexpected in storage means none. */
export function parseCollapsed(raw: string | null | undefined): Set<string> {
  if (!raw) return new Set()
  try {
    const value: unknown = JSON.parse(raw)
    if (!Array.isArray(value)) return new Set()
    return new Set(value.filter((v): v is string => typeof v === 'string' && v.length <= MAX_FOLDER_LENGTH).slice(0, MAX_REMEMBERED))
  } catch {
    return new Set()
  }
}

export function serializeCollapsed(collapsed: ReadonlySet<string>): string {
  return JSON.stringify([...collapsed].sort())
}

/** Forgets folders that are gone, so that a new folder of an old name starts out open. */
export function pruneCollapsed(collapsed: ReadonlySet<string>, existing: readonly string[]): Set<string> {
  const known = new Set([LOOSE, ...existing])
  return new Set([...collapsed].filter((path) => known.has(path)))
}

export function toggleCollapsed(collapsed: ReadonlySet<string>, path: string): Set<string> {
  const next = new Set(collapsed)
  if (!next.delete(path)) next.add(path)
  return next
}

/** A renamed or moved folder stays as it was — collapsed or open — and so do the folders below it. */
export function rebaseCollapsed(collapsed: ReadonlySet<string>, from: string, to: string): Set<string> {
  const next = new Set<string>()
  for (const path of collapsed) {
    if (path === LOOSE) next.add(path)
    else {
      const moved = rebaseFolder(path, from, to)
      if (moved) next.add(moved)
    }
  }
  return next
}

export type DragItem = { kind: 'session'; id: string; folder: string } | { kind: 'folder'; path: string }

/**
 * What dropping `item` on the folder `target` does (`target` empty: outside every folder).
 * A session gets `target` as its folder; a folder becomes a folder inside `target`. The result
 * is the session's new folder or the folder's new path; null when the drop would change nothing
 * or would put a folder into itself.
 */
export function dropResult(item: DragItem, target: string): string | null {
  if (item.kind === 'session') return target === item.folder ? null : target
  if (isWithinFolder(target, item.path)) return null
  const moved = joinFolder([...splitFolder(target), folderName(item.path)])
  return moved === item.path ? null : moved
}

/**
 * What dropping the session `id` just before or just after the session `targetId` does: the
 * target's folder and the ids of all its sessions in their new order, the dropped one among them.
 * Null when that leaves everything where it is. `sessions` are all of them, not only the ones a
 * search shows: a hidden session keeps its place between its neighbours.
 */
export function placeSession<S extends Listed & { id: string }>(
  sessions: readonly S[],
  id: string,
  targetId: string,
  after: boolean
): { folder: string; ids: string[] } | null {
  const moving = sessions.find((s) => s.id === id)
  const target = sessions.find((s) => s.id === targetId)
  if (!moving || !target || moving === target) return null
  const before = sessions.filter((s) => s.folder === target.folder).sort(compareSessions)
  const ids = before.filter((s) => s !== moving).map((s) => s.id)
  ids.splice(ids.indexOf(targetId) + (after ? 1 : 0), 0, id)
  if (moving.folder === target.folder && ids.every((x, i) => x === before[i].id)) return null
  return { folder: target.folder, ids }
}

/** False when turning the folder `from` into `to` would make some folder path too long to save. */
export function folderMoveFits(folders: readonly string[], from: string, to: string): boolean {
  return folders.every((path) => rebaseFolder(path, from, to).length <= MAX_FOLDER_LENGTH)
}
