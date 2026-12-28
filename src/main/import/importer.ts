import type { ImportErrorCode, ImportSource, ImportedSession, SkippedItem } from '@shared/sessionImport'

/** What an importer found in one file. */
export interface ImportParseResult {
  sessions: ImportedSession[]
  skipped: SkippedItem[]
}

/**
 * Reads the documents of one other program. An importer only turns bytes into sessions: it does not
 * open files, show dialogs or touch the session store, and it never imports a password.
 */
export interface Importer {
  readonly id: ImportSource
  /** Name of the file type in the open dialog. */
  readonly fileTypeName: string
  /** File extensions without the dot. */
  readonly extensions: readonly string[]
  /** Larger files are refused before they are read. */
  readonly maxBytes: number
  /** Throws ImportError when the bytes are not a document this importer can read. */
  parse(data: Buffer): ImportParseResult
}

export class ImportError extends Error {
  constructor(
    readonly code: ImportErrorCode,
    message: string
  ) {
    super(message)
    this.name = 'ImportError'
  }
}
