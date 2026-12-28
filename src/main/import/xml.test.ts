import { describe, expect, it } from 'vitest'
import { DEFAULT_XML_LIMITS, XmlError, parseXml } from './xml'

const limits = (change: Partial<typeof DEFAULT_XML_LIMITS>) => ({ ...DEFAULT_XML_LIMITS, ...change })

function codeOf(run: () => unknown): string {
  try {
    run()
  } catch (err) {
    if (err instanceof XmlError) return err.code
    throw err
  }
  return 'no error'
}

describe('parseXml', () => {
  it('reads nested elements and their text', () => {
    const root = parseXml('<?xml version="1.0" encoding="utf-8"?>\n<a>\n  <b>one</b>\n  <c><d>two</d></c>\n</a>')
    expect(root.name).toBe('a')
    expect(root.children.map((c) => c.name)).toEqual(['b', 'c'])
    expect(root.children[0].text).toBe('one')
    expect(root.children[1].children[0].text).toBe('two')
  })

  it('accepts a byte order mark, CRLF, comments and processing instructions', () => {
    const root = parseXml('﻿<?xml version="1.0"?>\r\n<!-- note -->\r\n<a>\r\n<?keep going?><b>x</b><!-- <c>no</c> -->\r\n</a>\r\n')
    expect(root.children).toHaveLength(1)
    expect(root.children[0].text).toBe('x')
  })

  it('reads self-closing and empty elements as empty text', () => {
    const root = parseXml('<a><b /><c/><d></d></a>')
    expect(root.children.map((c) => [c.name, c.text])).toEqual([
      ['b', ''],
      ['c', ''],
      ['d', '']
    ])
  })

  it('steps over attributes, also when a value holds > or /', () => {
    const root = parseXml(`<a x="1 > 0" y='/'><b z="/"/><c q="a/">in</c></a>`)
    expect(root.children.map((c) => [c.name, c.text])).toEqual([
      ['b', ''],
      ['c', 'in']
    ])
  })

  it('decodes the predefined entities and character references', () => {
    expect(parseXml('<a>&lt;b&gt; &amp; &quot;c&quot; &apos;d&apos; &#65;&#x42;&#x1F600;</a>').text).toBe(`<b> & "c" 'd' AB😀`)
  })

  it('keeps CDATA as it is', () => {
    expect(parseXml('<a><![CDATA[<b>&amp;</b>]]></a>').text).toBe('<b>&amp;</b>')
  })

  it('refuses a DTD, and with it every declared or external entity', () => {
    const bomb = '<!DOCTYPE a [<!ENTITY x "xxxxxxxxxx"><!ENTITY y "&x;&x;&x;&x;&x;&x;&x;&x;">]><a>&y;</a>'
    const external = '<!DOCTYPE a [<!ENTITY ext SYSTEM "file:///etc/passwd">]><a>&ext;</a>'
    const remote = '<!DOCTYPE a SYSTEM "http://example.com/a.dtd"><a/>'
    expect(codeOf(() => parseXml(bomb))).toBe('doctype')
    expect(codeOf(() => parseXml(external))).toBe('doctype')
    expect(codeOf(() => parseXml(remote))).toBe('doctype')
    expect(codeOf(() => parseXml('<a><!ENTITY x "y"></a>'))).toBe('doctype')
  })

  it('refuses entities that XML does not define', () => {
    expect(codeOf(() => parseXml('<a>&ext;</a>'))).toBe('syntax')
    expect(codeOf(() => parseXml('<a>&#0;</a>'))).toBe('syntax')
    expect(codeOf(() => parseXml('<a>&#xD800;</a>'))).toBe('syntax')
    expect(codeOf(() => parseXml('<a>fish & chips</a>'))).toBe('syntax')
  })

  it.each([
    ['nothing', ''],
    ['text only', 'hello'],
    ['an unclosed element', '<a><b>'],
    ['a truncated document', '<a><b>one</b><c>tw'],
    ['a truncated tag', '<a><b attr="x'],
    ['mismatched tags', '<a><b></a></b>'],
    ['a stray closing tag', '</a>'],
    ['two roots', '<a/><b/>'],
    ['text after the root', '<a/>tail'],
    ['an unclosed comment', '<a><!-- </a>'],
    ['an unclosed CDATA section', '<a><![CDATA[x</a>']
  ])('refuses %s', (_what, source) => {
    expect(codeOf(() => parseXml(source))).toBe('syntax')
  })

  it('stops at the depth limit without recursing', () => {
    const deep = '<a>'.repeat(100_000)
    expect(codeOf(() => parseXml(deep))).toBe('limit')
    expect(codeOf(() => parseXml('<a><b><c/></b></a>', limits({ maxDepth: 2 })))).toBe('no error')
    expect(codeOf(() => parseXml('<a><b><c>x</c></b></a>', limits({ maxDepth: 2 })))).toBe('limit')
  })

  it('does not take inherited object properties for entities', () => {
    for (const name of ['constructor', '__proto__', 'valueOf', 'toString', 'hasOwnProperty']) {
      expect(codeOf(() => parseXml(`<a>&${name};</a>`))).toBe('syntax')
    }
  })

  it('gives up at the first bad reference instead of scanning the rest', () => {
    const flood = `<a>${'&'.repeat(8 * 1024 * 1024)}</a>`
    const started = performance.now()
    expect(codeOf(() => parseXml(flood))).toBe('syntax')
    expect(performance.now() - started).toBeLessThan(500)
    expect(codeOf(() => parseXml('<a>&amp</a>'))).toBe('syntax')
    expect(codeOf(() => parseXml('<a>&aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa;</a>'))).toBe('syntax')
  })

  it('stops at the reference limit', () => {
    expect(codeOf(() => parseXml(`<a>${'&lt;'.repeat(11)}</a>`, limits({ maxReferences: 10 })))).toBe('limit')
    expect(codeOf(() => parseXml(`<a>${'&lt;'.repeat(5)}<b>${'&#65;'.repeat(5)}</b></a>`, limits({ maxReferences: 10 })))).toBe('no error')
    expect(codeOf(() => parseXml(`<a>${'&lt;'.repeat(4 * 1024 * 1024)}</a>`))).toBe('limit')
  })

  it('stops at the element limit', () => {
    expect(codeOf(() => parseXml(`<a>${'<b/>'.repeat(10)}</a>`, limits({ maxElements: 10 })))).toBe('limit')
    expect(codeOf(() => parseXml(`<a>${'<b/>'.repeat(9)}</a>`, limits({ maxElements: 10 })))).toBe('no error')
  })
})
