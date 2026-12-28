import { constants } from 'node:fs'
import { open, stat } from 'node:fs/promises'
import { basename } from 'node:path'
import { connectionKey, type ImportFileResult, type ImportSource, type SkippedItem } from '@shared/sessionImport'
import type { SessionConfig } from '@shared/types'
import { importedSessionSchema, skippedItemSchema } from '../store/schemas'
import { ImportError, type ImportParseResult, type Importer } from './importer'
import { royalTsxImporter } from './royalTsx'

export { ImportError, type ImportParseResult, type Importer } from './importer'

/** One importer per program. A new format is a new file here and a new entry in IMPORT_SOURCES. */
export const IMPORTERS: Record<ImportSource, Importer> = {
  'royal-tsx': royalTsxImporter
}

/** Reads a file into memory, refusing anything that is not a regular file within the importer's size limit. */
async function readLimited(path: string, maxBytes: number): Promise<Buffer> {
  let handle
  try {
    // Opening a pipe or a device can block for good, so those are turned away before and during the open.
    if (!(await stat(path)).isFile()) throw new ImportError('unreadable', 'Not a regular file')
    handle = await open(path, constants.O_RDONLY | constants.O_NONBLOCK)
  } catch (err) {
    if (err instanceof ImportError) throw err
    throw new ImportError('unreadable', 'The file cannot be opened')
  }
  try {
    const info = await handle.stat()
    if (!info.isFile()) throw new ImportError('unreadable', 'Not a regular file')
    if (info.size > maxBytes) throw new ImportError('too-large', 'The file is too large')
    // The size was checked on this very handle, and no more than that is read even if the file grows meanwhile.
    const data = Buffer.alloc(info.size)
    let filled = 0
    while (filled < data.length) {
      const { bytesRead } = await handle.read(data, filled, data.length - filled, filled)
      if (bytesRead === 0) break
      filled += bytesRead
    }
    return data.subarray(0, filled)
  } catch (err) {
    if (err instanceof ImportError) throw err
    throw new ImportError('unreadable', 'The file cannot be read')
  } finally {
    await handle.close().catch(() => undefined)
  }
}

/** Whatever an importer returns is checked like any other outside input; what does not pass is reported, not saved. */
export function validateImport(result: ImportParseResult): ImportParseResult {
  const skipped: SkippedItem[] = result.skipped.flatMap((raw) => {
    const parsed = skippedItemSchema.safeParse(raw)
    return parsed.success ? [parsed.data] : []
  })
  const sessions = result.sessions.flatMap((raw) => {
    const parsed = importedSessionSchema.safeParse(raw)
    if (parsed.success) return [parsed.data]
    skipped.push({ name: String(raw.name ?? '').slice(0, 100), type: 'SSH', reason: 'invalid' })
    return []
  })
  return { sessions, skipped }
}

/** Reads and parses one document. Throws ImportError; never writes anything. */
export async function importFile(importer: Importer, path: string): Promise<ImportParseResult> {
  return validateImport(importer.parse(await readLimited(path, importer.maxBytes)))
}

/**
 * What the preview shows for one chosen file: the sessions it holds, which of them are already saved,
 * and what was left out. A file that cannot be imported comes back as an error code, not as a throw.
 */
export async function previewImport(
  importer: Importer,
  path: string,
  existing: readonly SessionConfig[],
  defaultUser: string
): Promise<ImportFileResult> {
  const fileName = basename(path).slice(0, 255)
  try {
    const { sessions, skipped } = await importFile(importer, path)
    // A saved session without a user connects as the default user, so it is compared as that user.
    const known = new Set(existing.filter((s) => s.kind === 'ssh').map((s) => connectionKey({ ...s, username: s.username || defaultUser })))
    return {
      ok: true,
      source: importer.id,
      fileName,
      sessions: sessions.map((s) => {
        const username = s.username || defaultUser
        return { ...s, username, duplicate: known.has(connectionKey({ ...s, username })) }
      }),
      skipped
    }
  } catch (err) {
    if (err instanceof ImportError) return { ok: false, source: importer.id, fileName, error: err.code }
    // A bug in an importer must not take the import down with a raw exception; the file is simply not readable.
    console.error(`[import] ${importer.id} failed`, err)
    return { ok: false, source: importer.id, fileName, error: 'malformed' }
  }
}
