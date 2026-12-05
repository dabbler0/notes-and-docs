import { describe, expect, it } from 'vitest'
import { Node as PMNode } from 'prosemirror-model'
import { EditorState, TextSelection } from 'prosemirror-state'
import type { Transaction } from 'prosemirror-state'
import { essaySchema } from '../../../lib/pmSchema'
import { preventFootnoteCollapse } from '../pmCommands'

function paragraph(content: unknown[]) {
  return { type: 'paragraph', content }
}

function section(id: string, title: string, children: unknown[]) {
  return { type: 'section', attrs: { id }, content: [{ type: 'section_title', content: [{ type: 'text', text: title }] }, ...children] }
}

function footnote(text: string) {
  return { type: 'footnote', content: text ? [{ type: 'text', text }] : [] }
}

function parse(json: unknown): PMNode {
  return PMNode.fromJSON(essaySchema, json)
}

function apply(doc: PMNode, selectionPos: number): { handled: boolean; doc: PMNode } {
  const state = EditorState.create({ doc, selection: TextSelection.create(doc, selectionPos, selectionPos) })
  let tr: Transaction | null = null
  const handled = preventFootnoteCollapse(state, (t) => {
    tr = t
  })
  return { handled, doc: tr ? state.apply(tr).doc : doc }
}

describe('preventFootnoteCollapse', () => {
  it('deletes only the last character of a footnote, leaving the footnote node intact and empty', () => {
    const doc = parse({
      type: 'doc',
      content: [section('root', 'Essay', [paragraph([footnote('​')])])],
    })
    let pos = -1
    doc.descendants((node, nodePos) => {
      if (pos === -1 && node.type.name === 'footnote') pos = nodePos + 1 + node.content.size
    })
    const { handled, doc: result } = apply(doc, pos)
    expect(handled).toBe(true)

    let fn: PMNode | null = null
    result.descendants((node) => {
      if (!fn && node.type.name === 'footnote') fn = node
    })
    expect(fn).not.toBeNull()
    expect(fn!.content.size).toBe(0)
  })

  it('declines when more than one inline unit of content remains, leaving native deletion to handle it', () => {
    const doc = parse({
      type: 'doc',
      content: [section('root', 'Essay', [paragraph([footnote('ab')])])],
    })
    let pos = -1
    doc.descendants((node, nodePos) => {
      if (pos === -1 && node.type.name === 'footnote') pos = nodePos + 1 + node.content.size
    })
    const { handled, doc: result } = apply(doc, pos)
    expect(handled).toBe(false)
    expect(result).toBe(doc)
  })

  it('declines at the start of an already-empty footnote', () => {
    const doc = parse({
      type: 'doc',
      content: [section('root', 'Essay', [paragraph([footnote('')])])],
    })
    let pos = -1
    doc.descendants((node, nodePos) => {
      if (pos === -1 && node.type.name === 'footnote') pos = nodePos + 1
    })
    const { handled, doc: result } = apply(doc, pos)
    expect(handled).toBe(false)
    expect(result).toBe(doc)
  })

  it('declines outside a footnote, leaving an ordinary paragraph alone', () => {
    const doc = parse({ type: 'doc', content: [section('root', 'Essay', [paragraph([{ type: 'text', text: 'plain' }])])] })
    let pos = -1
    doc.descendants((node, nodePos) => {
      if (pos === -1 && node.type.name === 'paragraph' && node.textContent === 'plain') pos = nodePos + 1 + 'plain'.length
    })
    const { handled, doc: result } = apply(doc, pos)
    expect(handled).toBe(false)
    expect(result).toBe(doc)
  })
})
