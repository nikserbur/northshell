import { inflateRawSync } from 'node:zlib'

/**
 * Reads one entry of a zip archive that is already in memory. Nothing is written to disk and no entry
 * name is ever used as a path. Sizes are checked twice: against what the archive declares, and again
 * while inflating, so an archive that lies about its sizes still cannot expand past the limit.
 */

export type ZipErrorCode = 'invalid' | 'limit' | 'encrypted' | 'unsupported'

export class ZipError extends Error {
  constructor(
    readonly code: ZipErrorCode,
    message: string
  ) {
    super(message)
    this.name = 'ZipError'
  }
}

export interface ZipLimits {
  maxEntries: number
  /** Declared uncompressed size of all entries together, and the most one entry may inflate to. */
  maxTotalBytes: number
}

export interface ZipEntry {
  name: string
  compressedSize: number
  size: number
  method: number
  encrypted: boolean
  headerOffset: number
}

const LOCAL_SIGNATURE = 0x04034b50
const CENTRAL_SIGNATURE = 0x02014b50
const END_SIGNATURE = 0x06054b50
const END_SIZE = 22
const MAX_COMMENT = 0xffff
const STORED = 0
const DEFLATED = 8

export function isZip(data: Buffer): boolean {
  if (data.length < 4 || data[0] !== 0x50 || data[1] !== 0x4b) return false
  // `PK\x03\x04` opens the first file; `PK\x05\x06` is all there is to an empty archive.
  return (data[2] === 0x03 && data[3] === 0x04) || (data[2] === 0x05 && data[3] === 0x06)
}

function findEnd(data: Buffer): number {
  const lowest = Math.max(0, data.length - END_SIZE - MAX_COMMENT)
  for (let at = data.length - END_SIZE; at >= lowest; at--) {
    if (data.readUInt32LE(at) === END_SIGNATURE) return at
  }
  throw new ZipError('invalid', 'Not a zip archive: no end record')
}

/** Lists the archive's entries from its central directory. */
export function listZip(data: Buffer, limits: ZipLimits): ZipEntry[] {
  if (data.length < END_SIZE) throw new ZipError('invalid', 'Not a zip archive: too short')
  const end = findEnd(data)
  const disk = data.readUInt16LE(end + 4)
  const count = data.readUInt16LE(end + 10)
  const directorySize = data.readUInt32LE(end + 12)
  const directoryOffset = data.readUInt32LE(end + 16)
  if (disk !== 0 || count !== data.readUInt16LE(end + 8)) throw new ZipError('unsupported', 'Multi-part archives are not supported')
  if (count === 0xffff || directoryOffset === 0xffffffff) throw new ZipError('unsupported', 'Zip64 archives are not supported')
  if (count > limits.maxEntries) throw new ZipError('limit', 'The archive holds too many files')
  if (directoryOffset + directorySize > end) throw new ZipError('invalid', 'Central directory is out of bounds')

  const entries: ZipEntry[] = []
  let total = 0
  let at = directoryOffset
  for (let i = 0; i < count; i++) {
    if (at + 46 > end || data.readUInt32LE(at) !== CENTRAL_SIGNATURE) throw new ZipError('invalid', 'Broken central directory')
    const flags = data.readUInt16LE(at + 8)
    const nameLength = data.readUInt16LE(at + 28)
    const next = at + 46 + nameLength + data.readUInt16LE(at + 30) + data.readUInt16LE(at + 32)
    if (next > end) throw new ZipError('invalid', 'Broken central directory')
    const entry: ZipEntry = {
      name: data.toString('utf8', at + 46, at + 46 + nameLength),
      method: data.readUInt16LE(at + 10),
      compressedSize: data.readUInt32LE(at + 20),
      size: data.readUInt32LE(at + 24),
      encrypted: (flags & 0x41) !== 0,
      headerOffset: data.readUInt32LE(at + 42)
    }
    total += entry.size
    if (total > limits.maxTotalBytes) throw new ZipError('limit', 'The archive unpacks to too much data')
    entries.push(entry)
    at = next
  }
  return entries
}

/** Unpacks one entry into memory. */
export function readZipEntry(data: Buffer, entry: ZipEntry, limits: ZipLimits): Buffer {
  if (entry.encrypted) throw new ZipError('encrypted', 'The archive entry is encrypted')
  if (entry.size > limits.maxTotalBytes) throw new ZipError('limit', 'The archive unpacks to too much data')
  const header = entry.headerOffset
  if (header + 30 > data.length || data.readUInt32LE(header) !== LOCAL_SIGNATURE) throw new ZipError('invalid', 'Broken file header')
  const start = header + 30 + data.readUInt16LE(header + 26) + data.readUInt16LE(header + 28)
  const stop = start + entry.compressedSize
  if (stop > data.length) throw new ZipError('invalid', 'File data is out of bounds')
  const packed = data.subarray(start, stop)

  if (entry.method === STORED) {
    if (packed.length > limits.maxTotalBytes) throw new ZipError('limit', 'The archive unpacks to too much data')
    return packed
  }
  if (entry.method !== DEFLATED) throw new ZipError('unsupported', `Compression method ${entry.method} is not supported`)
  try {
    // maxOutputLength stops inflation at the limit whatever size the archive declared.
    return inflateRawSync(packed, { maxOutputLength: limits.maxTotalBytes })
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code
    if (code === 'ERR_BUFFER_TOO_LARGE') throw new ZipError('limit', 'The archive unpacks to too much data')
    throw new ZipError('invalid', 'The archive data is damaged')
  }
}
