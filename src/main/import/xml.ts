/**
 * A small XML reader for documents that come from other programs.
 *
 * It is deliberately narrow: no DTD, no entity declarations, no external anything. A document with a
 * `<!DOCTYPE` is refused, and only the five predefined entities and numeric character references are
 * expanded, so the text can never grow beyond what is in the file. Attributes are skipped, namespaces
 * are not interpreted.
 */

export interface XmlElement {
  name: string
  /** Character data directly inside this element, entities decoded. */
  text: string
  children: XmlElement[]
}

export type XmlErrorCode = 'doctype' | 'syntax' | 'limit'

export class XmlError extends Error {
  constructor(
    readonly code: XmlErrorCode,
    message: string
  ) {
    super(message)
    this.name = 'XmlError'
  }
}

export interface XmlLimits {
  /** Elements in the whole document. */
  maxElements: number
  maxDepth: number
  /** Entity and character references in the whole document. */
  maxReferences: number
}

export const DEFAULT_XML_LIMITS: XmlLimits = { maxElements: 500_000, maxDepth: 32, maxReferences: 200_000 }

const NAME_RE = /[^\s/>=<&"']+/y
const PREDEFINED = new Map([
  ['lt', '<'],
  ['gt', '>'],
  ['amp', '&'],
  ['quot', '"'],
  ['apos', "'"]
])
/** `&#x10FFFF;` is the longest reference there is. */
const MAX_REFERENCE_LENGTH = 10

function decodeReference(body: string): string {
  const known = PREDEFINED.get(body)
  if (known) return known
  const numeric = /^#(?:x([0-9a-fA-F]{1,6})|([0-9]{1,7}))$/.exec(body)
  if (!numeric) throw new XmlError('syntax', `Entity &${body}; is not defined`)
  const code = numeric[1] ? parseInt(numeric[1], 16) : Number(numeric[2])
  if (code === 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) throw new XmlError('syntax', 'Invalid character reference')
  return String.fromCodePoint(code)
}

/** Expands references one at a time, so the first bad one stops the work, and counts them against the limit. */
function decodeText(raw: string, count: { references: number }, limits: XmlLimits): string {
  let amp = raw.indexOf('&')
  if (amp < 0) return raw
  let out = ''
  let from = 0
  while (amp >= 0) {
    const semi = raw.indexOf(';', amp + 1)
    if (semi < 0 || semi - amp - 1 > MAX_REFERENCE_LENGTH) throw new XmlError('syntax', 'Unterminated entity reference')
    if (++count.references > limits.maxReferences) throw new XmlError('limit', 'Too many entity references')
    out += raw.slice(from, amp) + decodeReference(raw.slice(amp + 1, semi))
    from = semi + 1
    amp = raw.indexOf('&', from)
  }
  return out + raw.slice(from)
}

/** Parses a whole document and returns its root element. Throws XmlError. */
export function parseXml(source: string, limits: XmlLimits = DEFAULT_XML_LIMITS): XmlElement {
  const text = source.charCodeAt(0) === 0xfeff ? source.slice(1) : source
  const end = text.length
  const stack: XmlElement[] = []
  let root: XmlElement | null = null
  let elements = 0
  const count = { references: 0 }
  let pos = 0

  const fail = (message: string): never => {
    throw new XmlError('syntax', `${message} at offset ${pos}`)
  }
  const skipTo = (terminator: string, from: number): number => {
    const at = text.indexOf(terminator, from)
    if (at < 0) fail(`Missing ${terminator}`)
    return at + terminator.length
  }
  const addText = (raw: string, literal: boolean): void => {
    const top = stack[stack.length - 1]
    if (top) top.text += literal ? raw : decodeText(raw, count, limits)
    else if (raw.trim()) fail('Text outside the root element')
  }

  while (pos < end) {
    const lt = text.indexOf('<', pos)
    if (lt < 0) {
      addText(text.slice(pos), false)
      pos = end
      break
    }
    if (lt > pos) addText(text.slice(pos, lt), false)
    pos = lt

    if (text.startsWith('<!--', pos)) {
      pos = skipTo('-->', pos + 4)
    } else if (text.startsWith('<![CDATA[', pos)) {
      const close = skipTo(']]>', pos + 9)
      addText(text.slice(pos + 9, close - 3), true)
      pos = close
    } else if (text.startsWith('<?', pos)) {
      pos = skipTo('?>', pos + 2)
    } else if (text.startsWith('<!', pos)) {
      // <!DOCTYPE …>, <!ENTITY …> and friends: the only way to declare entities or reach outside the file.
      throw new XmlError('doctype', 'Documents with a DTD are not accepted')
    } else if (text.startsWith('</', pos)) {
      NAME_RE.lastIndex = pos + 2
      const name = NAME_RE.exec(text)?.[0] ?? fail('Missing element name')
      const top = stack.pop()
      if (!top || top.name !== name) fail(`Unexpected </${String(name).slice(0, 40)}>`)
      pos = skipTo('>', NAME_RE.lastIndex)
    } else {
      NAME_RE.lastIndex = pos + 1
      const name = NAME_RE.exec(text)?.[0] ?? fail('Missing element name')
      let at = NAME_RE.lastIndex
      // Attributes are not used by any format read here; step over them, minding quoted values.
      let quote = ''
      while (at < end) {
        const ch = text[at]
        if (quote) {
          if (ch === quote) quote = ''
        } else if (ch === '"' || ch === "'") quote = ch
        else if (ch === '>') break
        else if (ch === '<') fail('Unexpected <')
        at++
      }
      if (at >= end) fail('Unterminated tag')
      const selfClosing = text[at - 1] === '/'
      pos = at + 1

      if (++elements > limits.maxElements) throw new XmlError('limit', 'Too many elements')
      const element: XmlElement = { name, text: '', children: [] }
      const parent = stack[stack.length - 1]
      if (parent) parent.children.push(element)
      else if (root) fail('More than one root element')
      else root = element
      if (!selfClosing) {
        if (stack.length >= limits.maxDepth) throw new XmlError('limit', 'Elements are nested too deeply')
        stack.push(element)
      }
    }
  }

  if (stack.length > 0) fail(`Missing </${stack[stack.length - 1].name.slice(0, 40)}>`)
  if (!root) throw new XmlError('syntax', 'No root element')
  return root
}
