import { describe, expect, it } from 'vitest'
import { Node as PMNode } from 'prosemirror-model'
import { essaySchema } from '../pmSchema'
import { markdownToHtml, pmEssayToLatex, pmEssayToMarkdown } from '../export'
import type { Source } from '../../models/types'

const noSources = new Map<string, Source>()

function paragraph(text = '') {
  return { type: 'paragraph', content: text ? [{ type: 'text', text }] : [] }
}

function section(id: string, title: string, children: unknown[]) {
  return { type: 'section', attrs: { id }, content: [{ type: 'section_title', content: title ? [{ type: 'text', text: title }] : [] }, ...children] }
}

function table(rows: unknown[][]) {
  return {
    type: 'table',
    content: rows.map((cells) => ({ type: 'table_row', content: cells.map((content) => ({ type: 'table_cell', content: [content] })) })),
  }
}

function parse(json: unknown): PMNode {
  return PMNode.fromJSON(essaySchema, json)
}

describe('table -> Markdown (pmEssayToMarkdown)', () => {
  it('renders a GFM-style pipe table, header row + separator + body rows', () => {
    const doc = parse({
      type: 'doc',
      content: [section('root', '', [table([[paragraph('Name'), paragraph('Age')], [paragraph('Alice'), paragraph('30')], [paragraph('Bob'), paragraph('25')]])])],
    })
    const md = pmEssayToMarkdown('Test', doc, noSources)
    expect(md).toContain('| Name | Age |')
    expect(md).toContain('| --- | --- |')
    expect(md).toContain('| Alice | 30 |')
    expect(md).toContain('| Bob | 25 |')
  })

  it('escapes a literal "|" inside cell text, so it round-trips rather than being misread as another column', () => {
    const doc = parse({ type: 'doc', content: [section('root', '', [table([[paragraph('a | b')]])])] })
    const md = pmEssayToMarkdown('Test', doc, noSources)
    expect(md).toContain('a \\| b')
  })

  it('flattens a multi-block cell (e.g. a nested list) down to one line, with no raw newline left in the row', () => {
    const doc = parse({
      type: 'doc',
      content: [
        section('root', '', [
          table([[{ type: 'bullet_list', content: [{ type: 'list_item', content: [paragraph('one')] }, { type: 'list_item', content: [paragraph('two')] }] }]]),
        ]),
      ],
    })
    const md = pmEssayToMarkdown('Test', doc, noSources)
    const tableLines = md.split('\n').filter((l) => l.trim().startsWith('|'))
    expect(tableLines.length).toBe(2) // header row + its separator, no body row content split across lines
    expect(tableLines[0]).not.toContain('\n')
  })

  it('round-trips through markdownToHtml into a real <table> with <thead>/<tbody>', () => {
    const doc = parse({
      type: 'doc',
      content: [section('root', '', [table([[paragraph('Name'), paragraph('Age')], [paragraph('Alice'), paragraph('30')]])])],
    })
    const html = markdownToHtml(pmEssayToMarkdown('Test', doc, noSources))
    expect(html).toContain('<table>')
    expect(html).toContain('<thead>')
    expect(html).toContain('<th>Name</th>')
    expect(html).toContain('<th>Age</th>')
    expect(html).toContain('<tbody>')
    expect(html).toContain('<td>Alice</td>')
    expect(html).toContain('<td>30</td>')
  })

  it('applies inline Markdown (bold) inside a cell when rendered back to HTML', () => {
    const doc = parse({
      type: 'doc',
      content: [section('root', '', [table([[{ type: 'paragraph', content: [{ type: 'text', text: 'bold', marks: [{ type: 'strong' }] }] }]])])],
    })
    const html = markdownToHtml(pmEssayToMarkdown('Test', doc, noSources))
    expect(html).toContain('<strong>bold</strong>')
  })

  it('a table followed by an ordinary paragraph does not swallow that paragraph into the table', () => {
    const doc = parse({
      type: 'doc',
      content: [section('root', '', [table([[paragraph('a')]]), paragraph('after the table')])],
    })
    const html = markdownToHtml(pmEssayToMarkdown('Test', doc, noSources))
    expect(html).toContain('<p>after the table</p>')
    // Exactly one table in the output — the paragraph wasn't absorbed into it as an extra row.
    expect((html.match(/<table>/g) ?? []).length).toBe(1)
  })
})

describe('table -> LaTeX (pmEssayToLatex)', () => {
  it('renders a tabular environment with one row per table row, \\\\ \\hline terminated', () => {
    const doc = parse({
      type: 'doc',
      content: [section('root', '', [table([[paragraph('Name'), paragraph('Age')], [paragraph('Alice'), paragraph('30')]])])],
    })
    const tex = pmEssayToLatex('Test', doc, noSources)
    expect(tex).toContain('\\begin{tabular}{|l|l|}')
    expect(tex).toContain('Name & Age \\\\ \\hline')
    expect(tex).toContain('Alice & 30 \\\\ \\hline')
    expect(tex).toContain('\\end{tabular}')
  })

  it('escapes LaTeX special characters (e.g. "&") inside cell text', () => {
    const doc = parse({ type: 'doc', content: [section('root', '', [table([[paragraph('Smith & Co')]])])] })
    const tex = pmEssayToLatex('Test', doc, noSources)
    expect(tex).toContain('Smith \\& Co')
  })
})
