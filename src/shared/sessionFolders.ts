/**
 * Session folders. A session keeps its folder as one string, and a slash separates the levels of a
 * nested folder: `Production / Web` is the folder `Web` inside `Production`. A folder exists as
 * long as a session is in it or below it.
 */

export const MAX_FOLDER_LENGTH = 100
const SEPARATOR = ' / '

/** Folder names from the top down. Spaces around a slash and empty levels do not count. */
export function splitFolder(folder: string): string[] {
  return folder
    .split('/')
    .map((part) => part.trim())
    .filter(Boolean)
}

export function joinFolder(parts: readonly string[]): string {
  return parts.join(SEPARATOR)
}

/** The one spelling of a folder path: `a/b`, `a / b` and ` a /b/ ` name the same folder. */
export function normalizeFolder(folder: string): string {
  return joinFolder(splitFolder(folder))
}

/** The folder a folder is in; empty for a folder at the top. */
export function parentFolder(folder: string): string {
  return joinFolder(splitFolder(folder).slice(0, -1))
}

/** The folder's own name, without the folders above it. */
export function folderName(folder: string): string {
  return splitFolder(folder).at(-1) ?? ''
}

/** The folder itself and every folder above it, from the top down. */
export function folderAncestry(folder: string): string[] {
  const parts = splitFolder(folder)
  return parts.map((_, i) => joinFolder(parts.slice(0, i + 1)))
}

/** True for `ancestor` itself and for every folder below it. Nothing is within the empty folder. */
export function isWithinFolder(folder: string, ancestor: string): boolean {
  const outer = splitFolder(ancestor)
  const inner = splitFolder(folder)
  return outer.length > 0 && outer.length <= inner.length && outer.every((part, i) => part === inner[i])
}

/**
 * Where `folder` ends up once the folder `from` has become `to`. Renaming, moving into another
 * folder and removing a level (`to` is then the parent) are all this one step. Folders outside
 * `from` stay as they are.
 */
export function rebaseFolder(folder: string, from: string, to: string): string {
  if (!isWithinFolder(folder, from)) return normalizeFolder(folder)
  return joinFolder([...splitFolder(to), ...splitFolder(folder).slice(splitFolder(from).length)])
}

/** Every folder the given sessions name, the folders above them included, in display order. */
export function listFolders(sessions: readonly { folder: string }[]): string[] {
  const all = new Set<string>()
  for (const s of sessions) for (const path of folderAncestry(s.folder)) all.add(path)
  return [...all].sort(compareFolders)
}

/** Orders folders level by level, so that a folder is followed by the folders inside it. */
export function compareFolders(a: string, b: string): number {
  const left = splitFolder(a)
  const right = splitFolder(b)
  for (let i = 0; i < Math.min(left.length, right.length); i++) {
    const order = left[i].localeCompare(right[i])
    if (order !== 0) return order
  }
  return left.length - right.length
}

/**
 * The order of the sessions of one folder. A session that was put in place by hand has an `order`
 * and comes first, by that number; the others follow by name.
 */
export function compareSessions(a: { name: string; order?: number }, b: { name: string; order?: number }): number {
  const left = a.order ?? Infinity
  const right = b.order ?? Infinity
  if (left !== right) return left < right ? -1 : 1
  return a.name.localeCompare(b.name)
}
