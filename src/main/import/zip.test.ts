import { describe, expect, it } from 'vitest'
import { makeZip } from './testZip'
import { ZipError, isZip, listZip, readZipEntry, type ZipLimits } from './zip'

const LIMITS: ZipLimits = { maxEntries: 8, maxTotalBytes: 64 * 1024 }

function codeOf(run: () => unknown): string {
  try {
    run()
  } catch (err) {
    if (err instanceof ZipError) return err.code
    throw err
  }
  return 'no error'
}

describe('zip reader', () => {
  it('recognises an archive by its first bytes', () => {
    expect(isZip(makeZip([{ name: 'a.txt', data: Buffer.from('a') }]))).toBe(true)
    expect(isZip(makeZip([]))).toBe(true)
    expect(isZip(Buffer.from('<?xml version="1.0"?>'))).toBe(false)
    expect(isZip(Buffer.from('PK'))).toBe(false)
  })

  it('lists and unpacks deflated and stored entries', () => {
    const text = 'hello '.repeat(500)
    const zip = makeZip([
      { name: 'packed.txt', data: Buffer.from(text) },
      { name: 'plain.txt', data: Buffer.from('as is'), stored: true }
    ])
    const entries = listZip(zip, LIMITS)
    expect(entries.map((e) => [e.name, e.size])).toEqual([
      ['packed.txt', text.length],
      ['plain.txt', 5]
    ])
    expect(readZipEntry(zip, entries[0], LIMITS).toString()).toBe(text)
    expect(readZipEntry(zip, entries[1], LIMITS).toString()).toBe('as is')
  })

  it('refuses an archive with too many entries', () => {
    const zip = makeZip(Array.from({ length: 9 }, (_, i) => ({ name: `${i}.txt`, data: Buffer.from('x') })))
    expect(codeOf(() => listZip(zip, LIMITS))).toBe('limit')
  })

  it('refuses an archive whose entries add up to more than the limit', () => {
    const half = Buffer.alloc(40 * 1024, 'a')
    const zip = makeZip([
      { name: 'one', data: half },
      { name: 'two', data: half }
    ])
    expect(zip.length).toBeLessThan(1024)
    expect(codeOf(() => listZip(zip, LIMITS))).toBe('limit')
  })

  it('stops a zip bomb that declares a small size', () => {
    const bomb = makeZip([{ name: 'bomb', data: Buffer.alloc(8 * 1024 * 1024, 0), declaredSize: 100 }])
    expect(bomb.length).toBeLessThan(16 * 1024)
    const [entry] = listZip(bomb, LIMITS)
    expect(entry.size).toBe(100)
    expect(codeOf(() => readZipEntry(bomb, entry, LIMITS))).toBe('limit')
  })

  it('refuses encrypted entries', () => {
    const zip = makeZip([{ name: 'secret', data: Buffer.from('x'), flags: 1 }])
    const [entry] = listZip(zip, LIMITS)
    expect(codeOf(() => readZipEntry(zip, entry, LIMITS))).toBe('encrypted')
  })

  it('refuses damaged archives', () => {
    const zip = makeZip([{ name: 'a.txt', data: Buffer.from('some text to pack, some text to pack') }])
    expect(codeOf(() => listZip(zip.subarray(0, zip.length - 10), LIMITS))).toBe('invalid')
    expect(codeOf(() => listZip(Buffer.from('PK\x03\x04 not really an archive at all'), LIMITS))).toBe('invalid')

    const [entry] = listZip(zip, LIMITS)
    expect(codeOf(() => readZipEntry(zip, { ...entry, headerOffset: zip.length }, LIMITS))).toBe('invalid')
    expect(codeOf(() => readZipEntry(zip, { ...entry, compressedSize: zip.length }, LIMITS))).toBe('invalid')
    expect(codeOf(() => readZipEntry(zip, { ...entry, method: 14 }, LIMITS))).toBe('unsupported')

    const garbled = Buffer.from(zip)
    garbled.fill(0xff, 30 + 5, 30 + 5 + 8)
    expect(codeOf(() => readZipEntry(garbled, listZip(garbled, LIMITS)[0], LIMITS))).toBe('invalid')
  })
})
