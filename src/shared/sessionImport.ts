import type { AuthMethod } from './types'

/** Programs whose documents can be imported as sessions. */
export const IMPORT_SOURCES = ['royal-tsx'] as const
export type ImportSource = (typeof IMPORT_SOURCES)[number]

/** Product names are not translated. */
export const IMPORT_SOURCE_NAMES: Record<ImportSource, string> = { 'royal-tsx': 'Royal TSX' }

export const MAX_IMPORT_SESSIONS = 5000
export const MAX_FOLDER_LENGTH = 100
const FOLDER_SEPARATOR = ' / '

/** One connection read from a foreign document, already in Northshell terms. */
export interface ImportedSession {
  name: string
  host: string
  port: number
  /** Empty when the document names no user. */
  username: string
  auth: AuthMethod
  keyPath: string
  /** Folders from the top down; empty for a connection at the top of the document. */
  path: string[]
  /** The document holds a password for this connection. It is not imported: the first connect asks for it. */
  needsPassword: boolean
  /** The private key is stored inside the document and could not be taken over. */
  embeddedKey: boolean
}

export type SkipReason = 'unsupported' | 'deleted' | 'template' | 'no-host' | 'invalid'

/** Something in the document that does not become a session. */
export interface SkippedItem {
  name: string
  /** Short technical name of what it is: RDP, VNC, Telnet, SSH… */
  type: string
  reason: SkipReason
}

export type ImportErrorCode = 'too-large' | 'encrypted' | 'unrecognized' | 'malformed' | 'archive' | 'unreadable'

export interface ImportCandidate extends ImportedSession {
  /** Same host, port and user as a session that is already saved. */
  duplicate: boolean
}

/** What a chosen file turned out to hold. */
export type ImportFileResult =
  | { ok: true; source: ImportSource; fileName: string; sessions: ImportCandidate[]; skipped: SkippedItem[] }
  | { ok: false; source: ImportSource; fileName: string; error: ImportErrorCode }

/** Northshell keeps one folder name per session, so a nested path becomes `Outer / Inner`. */
export function folderOfPath(path: readonly string[]): string {
  return path
    .map((part) => part.trim())
    .filter(Boolean)
    .join(FOLDER_SEPARATOR)
    .slice(0, MAX_FOLDER_LENGTH)
    .trim()
}

/** Two sessions with the same key reach the same account on the same machine. */
export function connectionKey(s: { host: string; port: number; username: string }): string {
  const host = s.host.trim().toLowerCase().replace(/^\[(.*)\]$/, '$1')
  return `${host}:${s.port}:${s.username.trim()}`
}

export interface SkippedGroup {
  type: string
  reason: SkipReason
  count: number
}

/** Skipped items counted per type and reason, most frequent first. */
export function groupSkipped(skipped: readonly SkippedItem[]): SkippedGroup[] {
  const groups = new Map<string, SkippedGroup>()
  for (const item of skipped) {
    const key = `${item.reason}\0${item.type}`
    const group = groups.get(key)
    if (group) group.count++
    else groups.set(key, { type: item.type, reason: item.reason, count: 1 })
  }
  return [...groups.values()].sort((a, b) => b.count - a.count || a.type.localeCompare(b.type))
}
