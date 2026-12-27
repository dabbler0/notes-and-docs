import { describe, expect, it } from 'vitest'
import JSZip from 'jszip'
import { essayToDocxBlob } from '../docxExport'
import { essayDocFromJSON } from '../pmSchema'
import type { Source } from '../../models/types'

/**
 * Covers everything in `docxExport.ts` that doesn't touch an equation —
 * `docxMath.ts`'s own rasterization needs a real browser's `document.fonts`/
 * `<canvas>`/`Image`, none of which jsdom meaningfully implements for actual
 * pixel rendering, so that side of this feature is verified live instead
 * (see the commit introducing it): built a real essay with inline and
 * display equations, exported it, converted the result with LibreOffice,
 * and confirmed the equations render with correct KaTeX glyphs. Everything
 * here — headings, citations-as-footnotes, the References list,
 * formatting, lists, tables — needs nothing equation-specific, so it's
 * exercised directly instead.
 */

function makeSource(overrides: Partial<Source> & { id: string }): Source {
  return {
    bibtex: { type: 'article', key: 'x', fields: {} },
    comment: '',
    pageHtml: [],
    pageCount: 0,
    contentBytes: 0,
    createdAt: 0,
    updatedAt: 0,
    ...overrides,
  }
}

/** Unzips the `.docx` (a real zip archive) and returns its main document part's own XML, for asserting on. */
async function documentXml(blob: Blob): Promise<string> {
  const zip = await JSZip.loadAsync(await blob.arrayBuffer())
  return zip.file('word/document.xml')!.async('string')
}

async function footnotesXml(blob: Blob): Promise<string> {
  const zip = await JSZip.loadAsync(await blob.arrayBuffer())
  return (await zip.file('word/footnotes.xml')?.async('string')) ?? ''
}

async function stylesXml(blob: Blob): Promise<string> {
  const zip = await JSZip.loadAsync(await blob.arrayBuffer())
  return zip.file('word/styles.xml')!.async('string')
}

/** The single `<w:p>...</w:p>` block containing `text` — pPr child-element order is schema-fixed (`pStyle`, `pBdr`, `jc`, ...), not the order options were passed in JS, so asserting on a whole paragraph's own properties is more robust than assuming any two of them sit adjacent in the raw XML. */
function paragraphContaining(xml: string, text: string): string {
  const match = xml.match(/<w:p>[\s\S]*?<\/w:p>/g)?.find((p) => p.includes(text))
  if (!match) throw new Error(`No <w:p> found containing "${text}"`)
  return match
}

describe('essayToDocxBlob', () => {
  it('renders headings, a citation as a real footnote, and a References entry', async () => {
    const s1 = makeSource({ id: 's1', bibtex: { type: 'article', key: 'smith2020', fields: { title: 'A Study of Things', author: 'Smith, Jane', year: '2020', journal: 'Journal of Testing' } } })
    const doc = essayDocFromJSON({
      type: 'doc',
      content: [
        {
          type: 'section',
          attrs: { id: 'root' },
          content: [
            { type: 'section_title', content: [{ type: 'text', text: 'My Essay' }] },
            {
              type: 'section',
              attrs: { id: 'intro' },
              content: [
                { type: 'section_title', content: [{ type: 'text', text: 'Introduction' }] },
                { type: 'paragraph', content: [{ type: 'text', text: 'A claim' }, { type: 'citation', attrs: { sourceId: 's1', note: 'p. 5' } }, { type: 'text', text: '.' }] },
              ],
            },
          ],
        },
      ],
    })
    const sources = new Map([['s1', s1]])
    const blob = await essayToDocxBlob({ id: 'e1', title: 'My Essay', rootNodeId: 'root', createdAt: 0, updatedAt: 0 }, undefined, doc, sources, { bibliographyStyle: 'chicago', includeUrlWhenDoi: true })

    const xml = await documentXml(blob)
    expect(xml).toContain('My Essay')
    expect(xml).toContain('1 Introduction')
    expect(xml).toContain('footnoteReference')
    expect(xml).toContain('References')

    const footnotes = await footnotesXml(blob)
    expect(footnotes).toContain('Smith')
    expect(footnotes).toContain('p. 5')
  })

  it('renders bold, italic, a blockquote, a list, and a table', async () => {
    const doc = essayDocFromJSON({
      type: 'doc',
      content: [
        {
          type: 'section',
          attrs: { id: 'root' },
          content: [
            { type: 'section_title', content: [{ type: 'text', text: 'Formatting' }] },
            { type: 'paragraph', content: [{ type: 'text', text: 'bold', marks: [{ type: 'strong' }] }, { type: 'text', text: ' and ' }, { type: 'text', text: 'italic', marks: [{ type: 'em' }] }] },
            { type: 'blockquote', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'A quoted passage.' }] }] },
            { type: 'bullet_list', content: [{ type: 'list_item', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Item one' }] }] }] },
            {
              type: 'table',
              content: [
                { type: 'table_row', content: [{ type: 'table_cell', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Header' }] }] }] },
                { type: 'table_row', content: [{ type: 'table_cell', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Cell text' }] }] }] },
              ],
            },
          ],
        },
      ],
    })
    const blob = await essayToDocxBlob({ id: 'e1', title: 'Formatting', rootNodeId: 'root', createdAt: 0, updatedAt: 0 }, undefined, doc, new Map(), { bibliographyStyle: 'chicago', includeUrlWhenDoi: true })
    const xml = await documentXml(blob)
    expect(xml).toMatch(/<w:b\/>.*bold/)
    expect(xml).toMatch(/<w:i\/>.*italic/)
    expect(xml).toContain('A quoted passage.')
    expect(xml).toContain('<w:t xml:space="preserve">\u2022 </w:t>')
    expect(xml).toContain('Item one')
    expect(xml).toContain('Cell text')
    expect(xml).toContain('<w:tbl>')
    // The table's header row (first row, always — see markdownToHtml's own
    // doc comment on why) is bold; the plain body row right after it isn't.
    expect(xml).toMatch(/<w:b\/><w:bCs\/><\/w:rPr><w:t xml:space="preserve">Header/)
    expect(xml).not.toMatch(/<w:rPr><w:b\/><w:bCs\/><\/w:rPr><w:t xml:space="preserve">Cell text/)
  })

  it('renders a real essay footnote (not a citation) with its own content', async () => {
    const doc = essayDocFromJSON({
      type: 'doc',
      content: [
        {
          type: 'section',
          attrs: { id: 'root' },
          content: [
            { type: 'section_title', content: [{ type: 'text', text: 'Essay' }] },
            { type: 'paragraph', content: [{ type: 'text', text: 'A claim' }, { type: 'footnote', content: [{ type: 'text', text: 'An aside.' }] }, { type: 'text', text: '.' }] },
          ],
        },
      ],
    })
    const blob = await essayToDocxBlob({ id: 'e1', title: 'Essay', rootNodeId: 'root', createdAt: 0, updatedAt: 0 }, undefined, doc, new Map(), { bibliographyStyle: 'chicago', includeUrlWhenDoi: true })
    const footnotes = await footnotesXml(blob)
    expect(footnotes).toContain('An aside.')
  })

  it('carries over author name, institution, date, and the acknowledgements chip when given', async () => {
    const doc = essayDocFromJSON({
      type: 'doc',
      content: [{ type: 'section', attrs: { id: 'root' }, content: [{ type: 'section_title', content: [{ type: 'text', text: 'Essay' }] }, { type: 'paragraph', content: [{ type: 'text', text: 'Body.' }] }] }],
    })
    const blob = await essayToDocxBlob({ id: 'e1', title: 'Essay', rootNodeId: 'root', createdAt: 0, updatedAt: 0 }, undefined, doc, new Map(), {
      bibliographyStyle: 'chicago',
      includeUrlWhenDoi: true,
      author: { name: 'Jane Q. Author', affiliation: 'Acme University', authorNote: 'Thanks to my advisor.' },
    })
    const xml = await documentXml(blob)
    expect(xml).toContain('Jane Q. Author')
    expect(xml).toContain('Acme University')
    const footnotes = await footnotesXml(blob)
    expect(footnotes).toContain('Thanks to my advisor.')
  })

  it('omits author/institution/date entirely when no author name is given', async () => {
    const doc = essayDocFromJSON({
      type: 'doc',
      content: [{ type: 'section', attrs: { id: 'root' }, content: [{ type: 'section_title', content: [{ type: 'text', text: 'Essay' }] }, { type: 'paragraph', content: [{ type: 'text', text: 'Body.' }] }] }],
    })
    const blob = await essayToDocxBlob({ id: 'e1', title: 'Essay', rootNodeId: 'root', createdAt: 0, updatedAt: 0 }, undefined, doc, new Map(), { bibliographyStyle: 'chicago', includeUrlWhenDoi: true })
    const xml = await documentXml(blob)
    expect(xml).not.toContain('print-author')
  })

  it('renders footnotes (real footnotes, footnote-placed citations, and the "thanks" note alike) at 10pt, single-spaced', async () => {
    const s1 = makeSource({ id: 's1', bibtex: { type: 'article', key: 'smith2020', fields: { title: 'A Study', author: 'Smith, Jane', year: '2020', journal: 'Journal' } } })
    const doc = essayDocFromJSON({
      type: 'doc',
      content: [
        {
          type: 'section',
          attrs: { id: 'root' },
          content: [
            { type: 'section_title', content: [{ type: 'text', text: 'Essay' }] },
            { type: 'paragraph', content: [{ type: 'text', text: 'A claim' }, { type: 'citation', attrs: { sourceId: 's1' } }, { type: 'text', text: ' and an aside' }, { type: 'footnote', content: [{ type: 'text', text: 'An aside.' }] }, { type: 'text', text: '.' }] },
          ],
        },
      ],
    })
    const blob = await essayToDocxBlob({ id: 'e1', title: 'Essay', rootNodeId: 'root', createdAt: 0, updatedAt: 0 }, undefined, doc, new Map([['s1', s1]]), {
      bibliographyStyle: 'chicago',
      includeUrlWhenDoi: true,
      author: { name: 'Jane Q. Author', authorNote: 'Thanks to my advisor.' },
    })
    const footnotes = await footnotesXml(blob)
    expect(footnotes).toContain('Thanks to my advisor.')
    expect(footnotes).toContain('An aside.')
    expect(footnotes).toContain('Smith')

    // All three share the one `FootnoteText`/`FootnoteTextChar` style —
    // asserting on the style definition itself (rather than on each
    // individual footnote paragraph, which doesn't repeat a style that's
    // already the document default) covers all three at once.
    const styles = await stylesXml(blob)
    expect(styles).toMatch(/w:styleId="FootnoteText"[^>]*>.*?<w:spacing w:after="0" w:line="240" w:lineRule="auto"\/>/)
    expect(styles).toMatch(/w:styleId="FootnoteText"[^>]*>.*?<w:sz w:val="20"\/>/)
    expect(styles).toMatch(/w:styleId="FootnoteTextChar"[^>]*>.*?<w:sz w:val="20"\/>/)

    // ...but real footnote content isn't left to depend on a reader
    // resolving that named style at all (implicitly or otherwise) — each
    // footnote's own paragraph/run carries the same formatting directly,
    // for an importer (Google Docs' own .docx import is not confirmed to
    // honor the implicit per-part footnote-style convention real Word and
    // LibreOffice do) that doesn't fully resolve it.
    const footnoteParagraphs = footnotes.match(/<w:footnote w:id="\d+">.*?<\/w:footnote>/gs) ?? []
    expect(footnoteParagraphs).toHaveLength(3)
    for (const p of footnoteParagraphs) {
      expect(p).toContain('<w:pStyle w:val="FootnoteText"/>')
      expect(p).toContain('<w:spacing w:after="0" w:line="240" w:lineRule="auto"/>')
      expect(p).toMatch(/<w:rFonts w:ascii="Times New Roman"[^/]*\/><w:sz w:val="20"\/>/)
    }
  })

  it('keeps the References list single-spaced', async () => {
    const s1 = makeSource({ id: 's1', bibtex: { type: 'article', key: 'smith2020', fields: { title: 'A Study', author: 'Smith, Jane', year: '2020', journal: 'Journal' } } })
    const doc = essayDocFromJSON({
      type: 'doc',
      content: [
        {
          type: 'section',
          attrs: { id: 'root' },
          content: [
            { type: 'section_title', content: [{ type: 'text', text: 'Essay' }] },
            { type: 'paragraph', content: [{ type: 'text', text: 'A claim' }, { type: 'citation', attrs: { sourceId: 's1' } }, { type: 'text', text: '.' }] },
          ],
        },
      ],
    })
    const blob = await essayToDocxBlob({ id: 'e1', title: 'Essay', rootNodeId: 'root', createdAt: 0, updatedAt: 0 }, undefined, doc, new Map([['s1', s1]]), { bibliographyStyle: 'chicago', includeUrlWhenDoi: true })
    const xml = await documentXml(blob)
    const referencesIdx = xml.indexOf('References')
    const referenceEntry = xml.slice(referencesIdx, xml.indexOf('Smith', referencesIdx) + 200)
    expect(referenceEntry).toContain('<w:spacing w:line="240"/>')
  })

  it('never renders ol.print-footnotes as a second, visible numbered list in the body (it only becomes real Word footnotes)', async () => {
    const s1 = makeSource({ id: 's1', bibtex: { type: 'article', key: 'smith2020', fields: { title: 'A Study', author: 'Smith, Jane', year: '2020', journal: 'Journal' } } })
    const doc = essayDocFromJSON({
      type: 'doc',
      content: [
        {
          type: 'section',
          attrs: { id: 'root' },
          content: [
            { type: 'section_title', content: [{ type: 'text', text: 'Essay' }] },
            {
              type: 'paragraph',
              content: [
                { type: 'text', text: 'A claim' },
                { type: 'citation', attrs: { sourceId: 's1' } },
                { type: 'text', text: ' and an aside' },
                { type: 'footnote', content: [{ type: 'text', text: 'A distinctly-worded real footnote body.' }] },
                { type: 'text', text: '.' },
              ],
            },
          ],
        },
      ],
    })
    const blob = await essayToDocxBlob({ id: 'e1', title: 'Essay', rootNodeId: 'root', createdAt: 0, updatedAt: 0 }, undefined, doc, new Map([['s1', s1]]), {
      bibliographyStyle: 'chicago',
      includeUrlWhenDoi: true,
      author: { name: 'Jane Doe', authorNote: 'A distinctly-worded thanks note.' },
    })
    const xml = await documentXml(blob)
    const footnotes = await footnotesXml(blob)
    // Each footnote's own text belongs in footnotes.xml exactly once, never
    // also as a visible paragraph/list item in document.xml — this is
    // exactly the bug a misordered `tag === 'ol'` check reintroduces (the
    // generic list handler catching `ol.print-footnotes` before its own
    // exclusion gets a chance to).
    for (const text of ['A distinctly-worded real footnote body.', 'A distinctly-worded thanks note.']) {
      expect(xml).not.toContain(text)
      expect(footnotes).toContain(text)
    }
    // The body should have exactly three `footnoteReference`s (the
    // citation, the real footnote, and the "thanks" note) and nothing
    // resembling the manually-written "N. " list-item prefix `convertList`
    // uses — the shape `ol.print-footnotes` would render as if the generic
    // list handler ever catches it again.
    expect(xml.match(/footnoteReference/g)).toHaveLength(3)
    expect(xml).not.toMatch(/<w:t xml:space="preserve">1\. <\/w:t>/)
  })

  it('renders amsart-style headings/paragraphs: centered all-caps title/section/References, bold run-in subsections, and first-line-indented paragraphs', async () => {
    const doc = essayDocFromJSON({
      type: 'doc',
      content: [
        {
          type: 'section',
          attrs: { id: 'root' },
          content: [
            { type: 'section_title', content: [{ type: 'text', text: 'My Essay Title' }] },
            { type: 'paragraph', content: [{ type: 'text', text: 'Root-level intro paragraph.' }] },
            {
              type: 'section',
              attrs: { id: 'bg' },
              content: [
                { type: 'section_title', content: [{ type: 'text', text: 'Background' }] },
                { type: 'paragraph', content: [{ type: 'text', text: 'Background intro paragraph.' }] },
                {
                  type: 'section',
                  attrs: { id: 'pw' },
                  content: [
                    { type: 'section_title', content: [{ type: 'text', text: 'Prior Work' }] },
                    { type: 'paragraph', content: [{ type: 'text', text: 'Subsection body text.' }] },
                  ],
                },
              ],
            },
          ],
        },
      ],
    })
    const blob = await essayToDocxBlob({ id: 'e1', title: 'My Essay Title', rootNodeId: 'root', createdAt: 0, updatedAt: 0 }, undefined, doc, new Map(), {
      bibliographyStyle: 'chicago',
      includeUrlWhenDoi: true,
      author: { name: 'Jane Q. Author' },
    })
    const xml = await documentXml(blob)

    // Title: centered, all-caps, body-size (24 half-points == 12pt).
    const title = paragraphContaining(xml, 'My Essay Title')
    expect(title).toContain('<w:pStyle w:val="Heading1"/>')
    expect(title).toContain('<w:jc w:val="center"/>')
    expect(title).toContain('<w:caps/>')
    expect(title).toContain('<w:sz w:val="24"/>')

    // Root-level section heading: same treatment, same as "References" would get.
    const background = paragraphContaining(xml, 'Background')
    expect(background).toContain('<w:pStyle w:val="Heading2"/>')
    expect(background).toContain('<w:jc w:val="center"/>')
    expect(background).toContain('<w:caps/>')
    expect(background).toContain('<w:sz w:val="24"/>')

    // The subsection becomes an inline bold run-in — full decimal number +
    // period — folded into its own paragraph, not a separate heading, and
    // that paragraph is never centered/all-caps (only top-level headings are).
    expect(xml).not.toContain('<w:t xml:space="preserve">Prior Work</w:t>')
    const subsection = paragraphContaining(xml, '1.1 Prior Work.')
    expect(subsection).toMatch(/<w:b\/><w:bCs\/><\/w:rPr><w:t xml:space="preserve">1\.1 Prior Work\. <\/w:t>/)
    expect(subsection).not.toContain('w:jc')
    expect(subsection).not.toContain('w:caps')
    expect(subsection).toContain('Subsection body text.')

    // Ordinary paragraphs get a first-line indent (0.5in == 720 twips)...
    expect(paragraphContaining(xml, 'Root-level intro paragraph.')).toContain('<w:ind w:firstLine="720"/>')
    expect(paragraphContaining(xml, 'Background intro paragraph.')).toContain('<w:ind w:firstLine="720"/>')
    // ...except the one a subsection's own run-in lead was folded into.
    expect(subsection).not.toContain('w:firstLine')

    // Author name: centered.
    expect(paragraphContaining(xml, 'Jane Q. Author')).toContain('<w:jc w:val="center"/>')
  })
})
