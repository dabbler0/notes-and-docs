import { describe, expect, it } from 'vitest'
import { Node as PMNode } from 'prosemirror-model'
import { EditorState, TextSelection } from 'prosemirror-state'
import type { Transaction } from 'prosemirror-state'
import type { EditorView } from 'prosemirror-view'
import { essaySchema } from '../../../lib/pmSchema'
import { insertTable } from '../pmCommands'

function paragraph(text: string) {
  return { type: 'paragraph', content: text ? [{ type: 'text', text }] : [] }
}

function section(id: string, title: string, children: unknown[]) {
  return { type: 'section', attrs: { id }, content: [{ type: 'section_title', content: [{ type: 'text', text: title }] }, ...children] }
}

function parse(json: unknown): PMNode {
  return PMNode.fromJSON(essaySchema, json)
}

/** Same minimal `EditorView` stand-in `insertQuoteBlock.test.ts` already uses. */
function fakeView(doc: PMNode, selectionFrom: number): { view: EditorView; getTransaction: () => Transaction } {
  const state = EditorState.create({ doc, selection: TextSelection.create(doc, selectionFrom, selectionFrom) })
  let tr: Transaction | null = null
  const view = {
    get state() {
      return tr ? state.apply(tr) : state
    },
    dispatch(t: Transaction) {
      tr = t
    },
    focus() {},
  } as unknown as EditorView
  return { view, getTransaction: () => tr! }
}

function findTable(doc: PMNode): PMNode | null {
  let found: PMNode | null = null
  doc.descendants((node) => {
    if (found) return false
    if (node.type.name === 'table') {
      found = node
      return false
    }
    return true
  })
  return found
}

describe('insertTable', () => {
  it('inserts a 3x3 table of plain table_cells, each one empty paragraph, by default', () => {
    const doc = parse({ type: 'doc', content: [section('root', 'Essay', [paragraph('before')])] })
    const pos = doc.content.size - 1
    const { view, getTransaction } = fakeView(doc, pos)
    insertTable(view)
    const result = getTransaction().doc

    const table = findTable(result)!
    expect(table.childCount).toBe(3)
    table.forEach((row) => {
      expect(row.type.name).toBe('table_row')
      expect(row.childCount).toBe(3)
      row.forEach((cell) => {
        expect(cell.type.name).toBe('table_cell')
        expect(cell.childCount).toBe(1)
        expect(cell.firstChild!.type.name).toBe('paragraph')
        expect(cell.firstChild!.textContent).toBe('')
      })
    })
  })

  it('honors an explicit rows/cols size', () => {
    const doc = parse({ type: 'doc', content: [section('root', 'Essay', [paragraph('before')])] })
    const pos = doc.content.size - 1
    const { view, getTransaction } = fakeView(doc, pos)
    insertTable(view, 2, 4)
    const result = getTransaction().doc

    const table = findTable(result)!
    expect(table.childCount).toBe(2)
    table.forEach((row) => expect(row.childCount).toBe(4))
  })

  it('leaves the rest of the document (the paragraph it was inserted after) untouched', () => {
    const doc = parse({ type: 'doc', content: [section('root', 'Essay', [paragraph('before'), paragraph('after')])] })
    const pos = (() => {
      let p = -1
      doc.descendants((node, nodePos) => {
        if (p === -1 && node.type.name === 'paragraph' && node.textContent === 'before') p = nodePos + node.nodeSize - 1
      })
      return p
    })()
    const { view, getTransaction } = fakeView(doc, pos)
    insertTable(view)
    const result = getTransaction().doc
    expect(result.textContent).toContain('before')
    expect(result.textContent).toContain('after')
  })
})
