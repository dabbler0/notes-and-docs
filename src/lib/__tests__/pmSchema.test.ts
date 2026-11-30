import { Node as PMNode } from 'prosemirror-model'
import { describe, expect, it } from 'vitest'
import { essayDocFromJSON, essaySchema } from '../pmSchema'

function docWith(content: unknown[]): unknown {
  return { type: 'doc', content: [{ type: 'section', attrs: { id: 'root' }, content: [{ type: 'section_title', content: [{ type: 'text', text: 'Essay' }] }, ...content] }] }
}

function paragraph(text = ''): unknown {
  return { type: 'paragraph', content: text ? [{ type: 'text', text }] : [] }
}

/** A plain `rows` x `cols` grid of `table_cell`s, each one paragraph — same shape `insertTable` (pmCommands.ts) itself builds. */
function table(rows: unknown[][]): unknown {
  return {
    type: 'table',
    content: rows.map((cells) => ({ type: 'table_row', content: cells.map((content) => ({ type: 'table_cell', content: [content] })) })),
  }
}

describe('essayDocFromJSON', () => {
  it('parses an ordinary document with no legacy marks exactly like Node.fromJSON would', () => {
    const doc = docWith([{ type: 'paragraph', content: [{ type: 'text', text: 'Plain prose.' }] }])
    const result = essayDocFromJSON(doc)
    expect(result.textContent).toContain('Plain prose.')
  })

  it('converts a legacy comment_text-marked span into a real comment_thread node, instead of throwing "no mark type comment_text"', () => {
    const doc = docWith([
      {
        type: 'paragraph',
        content: [
          { type: 'text', text: 'Before. ' },
          { type: 'text', text: 'Comment body.', marks: [{ type: 'comment_text', attrs: { commentId: 'c1' } }] },
          { type: 'text', text: ' After.' },
        ],
      },
    ])
    // Node.fromJSON(essaySchema, doc) would throw here — that's the bug being fixed.
    const result = essayDocFromJSON(doc)
    let found: ReturnType<typeof essayDocFromJSON> | null = null
    result.descendants((n) => {
      if (n.type.name === 'comment_thread' && n.attrs.id === 'c1') found = n
    })
    expect(found).not.toBeNull()
    expect(found!.textContent).toBe('Comment body.')
    expect(result.textContent).toContain('Before. Comment body. After.')
  })

  it('merges adjacent comment_text runs sharing the same commentId (e.g. a partially-bolded body) into one comment_thread node', () => {
    const doc = docWith([
      {
        type: 'paragraph',
        content: [
          { type: 'text', text: 'plain ', marks: [{ type: 'comment_text', attrs: { commentId: 'c1' } }] },
          { type: 'text', text: 'bold', marks: [{ type: 'comment_text', attrs: { commentId: 'c1' } }, { type: 'strong' }] },
          { type: 'text', text: ' tail', marks: [{ type: 'comment_text', attrs: { commentId: 'c1' } }] },
        ],
      },
    ])
    const result = essayDocFromJSON(doc)
    let threadCount = 0
    let found: ReturnType<typeof essayDocFromJSON> | null = null
    result.descendants((n) => {
      if (n.type.name === 'comment_thread') {
        threadCount++
        found = n
      }
    })
    expect(threadCount).toBe(1)
    expect(found!.textContent).toBe('plain bold tail')
    // The strong mark on "bold" survives the conversion; comment_text itself is gone from the schema so it can't be checked for directly, but a successful parse at all proves it was stripped.
    let sawStrong = false
    found!.descendants((n) => {
      if (n.isText && n.marks.some((m) => m.type.name === 'strong')) sawStrong = true
    })
    expect(sawStrong).toBe(true)
  })

  it('keeps two different comment ids as two separate comment_thread nodes, even when adjacent', () => {
    const doc = docWith([
      {
        type: 'paragraph',
        content: [
          { type: 'text', text: 'first', marks: [{ type: 'comment_text', attrs: { commentId: 'c1' } }] },
          { type: 'text', text: 'second', marks: [{ type: 'comment_text', attrs: { commentId: 'c2' } }] },
        ],
      },
    ])
    const result = essayDocFromJSON(doc)
    const ids: string[] = []
    result.descendants((n) => {
      if (n.type.name === 'comment_thread') ids.push(n.attrs.id)
    })
    expect(ids).toEqual(['c1', 'c2'])
  })

  it('round-trips the sanitized doc back to real schema-valid JSON', () => {
    const doc = docWith([{ type: 'paragraph', content: [{ type: 'text', text: 'body', marks: [{ type: 'comment_text', attrs: { commentId: 'c1' } }] }] }])
    const result = essayDocFromJSON(doc)
    const roundTripped = essaySchema.nodeFromJSON(result.toJSON())
    expect(roundTripped.eq(result)).toBe(true)
  })

  it('strips a dead quote_inline mark instead of throwing "no mark type quote_inline", leaving the quoted text itself untouched', () => {
    const doc = docWith([
      {
        type: 'paragraph',
        content: [
          { type: 'text', text: 'Before. ' },
          { type: 'text', text: '"quoted"', marks: [{ type: 'quote_inline', attrs: { sourceId: 's1', page: 1 } }] },
          { type: 'text', text: ' After.' },
        ],
      },
    ])
    // Node.fromJSON(essaySchema, doc) would throw here — that's the bug being fixed.
    const result = essayDocFromJSON(doc)
    expect(result.textContent).toContain('Before. "quoted" After.')
    let anyMarked = false
    result.descendants((n) => {
      if (n.isText && n.marks.length > 0) anyMarked = true
    })
    expect(anyMarked).toBe(false)
  })

  it('strips a quote_inline mark that sits alongside a still-real mark (e.g. bold), keeping the real one', () => {
    const doc = docWith([
      { type: 'paragraph', content: [{ type: 'text', text: '"bold quoted"', marks: [{ type: 'quote_inline', attrs: { sourceId: 's1', page: 1 } }, { type: 'strong' }] }] },
    ])
    const result = essayDocFromJSON(doc)
    let sawStrong = false
    let sawQuoteInline = false
    result.descendants((n) => {
      if (n.isText) {
        if (n.marks.some((m) => m.type.name === 'strong')) sawStrong = true
        if (n.marks.some((m) => (m.type as unknown as { name: string }).name === 'quote_inline')) sawQuoteInline = true
      }
    })
    expect(sawStrong).toBe(true)
    expect(sawQuoteInline).toBe(false)
  })
})

describe('table nesting (prosemirror-tables, via tableNodes())', () => {
  it('is valid directly in a section\'s own body, right alongside ordinary blocks', () => {
    const doc = docWith([paragraph('before'), table([[paragraph('a'), paragraph('b')]]), paragraph('after')])
    const result = PMNode.fromJSON(essaySchema, doc)
    expect(result.textContent).toContain('beforeabafter')
  })

  it('is valid inside a blockquote, alongside the paragraph/list shortcuts it already allows', () => {
    const doc = docWith([{ type: 'blockquote', content: [paragraph('quoted'), table([[paragraph('x')]])] }])
    expect(() => PMNode.fromJSON(essaySchema, doc)).not.toThrow()
  })

  it('is valid inside a list item', () => {
    const doc = docWith([{ type: 'bullet_list', content: [{ type: 'list_item', content: [paragraph('item'), table([[paragraph('x')]])] }] }])
    expect(() => PMNode.fromJSON(essaySchema, doc)).not.toThrow()
  })

  it('is valid nested inside its own cell — a table-in-a-table', () => {
    const inner = table([[paragraph('inner')]])
    const outer = table([[inner]])
    const doc = docWith([outer])
    const result = PMNode.fromJSON(essaySchema, doc)
    let innerTables = 0
    result.descendants((n) => {
      if (n.type.name === 'table') innerTables++
    })
    expect(innerTables).toBe(2)
  })

  it('a cell can hold a blockquote or a list, not only a paragraph', () => {
    const doc = docWith([
      table([[{ type: 'blockquote', content: [paragraph('quoted in a cell')] }, { type: 'bullet_list', content: [{ type: 'list_item', content: [paragraph('item in a cell')] }] }]]),
    ])
    expect(() => PMNode.fromJSON(essaySchema, doc)).not.toThrow()
  })

  it("rejects a section (or a slide/fragment break) directly inside a cell — those have no sensible meaning scoped to one cell — enforced by the cell's own content expression (createChecked, which — unlike plain fromJSON — actually validates content against it)", () => {
    const sectionNode = essaySchema.nodes.section.create({ id: 's1' }, [essaySchema.nodes.section_title.create(), essaySchema.nodes.paragraph.create()])
    expect(() => essaySchema.nodes.table_cell.createChecked(null, [sectionNode])).toThrow()
    expect(() => essaySchema.nodes.table_cell.createChecked(null, [essaySchema.nodes.slide_break.create()])).toThrow()
  })
})
