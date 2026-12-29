import { describe, expect, it } from 'vitest'
import { applySearchHighlights } from '../TextViewer'

/** A standalone document (not the test runner's own global `document`) — see `applyQuoteHighlights.test.ts`'s own version of this same helper. */
function makeDoc(html: string): Document {
  const doc = document.implementation.createHTMLDocument('')
  doc.body.innerHTML = html
  return doc
}

describe('applySearchHighlights', () => {
  it('wraps a single-word query entirely within one text node', () => {
    const doc = makeDoc('<p>Some text with a notable phrase inside it.</p>')
    applySearchHighlights(doc, doc.body, 'notable', null)
    const mark = doc.body.querySelector('mark.text-search-hit')!
    expect(mark.textContent).toBe('notable')
    expect(doc.body.textContent).toBe('Some text with a notable phrase inside it.')
  })

  it('highlights every occurrence of a query that appears more than once', () => {
    const doc = makeDoc('<p>Repeat this phrase. Repeat this phrase again.</p>')
    applySearchHighlights(doc, doc.body, 'Repeat this phrase', null)
    expect(doc.body.querySelectorAll('mark.text-search-hit')).toHaveLength(2)
  })

  it('does nothing for a query not present on the page', () => {
    const doc = makeDoc('<p>Nothing relevant here.</p>')
    applySearchHighlights(doc, doc.body, 'not present at all', null)
    expect(doc.body.querySelector('mark')).toBeNull()
  })

  // The bug report this guards: a query with a space in it where the two
  // halves land in different text nodes — the common case for layout-mode
  // extraction, where every line gets its own node/span — used to be found
  // and counted by findPdfMatches' own whole-page-text scan (so the result
  // list and "N of M" counter both showed it) but never actually
  // highlighted here, since the old version only ever matched within one
  // node at a time.
  it('highlights a query that spans a <br> — the common case for layout-extracted text, where every line is its own node', () => {
    const doc = makeDoc('<p>wraps across a<br>line break here.</p>')
    applySearchHighlights(doc, doc.body, 'across a line break', null)
    const marks = doc.body.querySelectorAll('mark.text-search-hit')
    expect(marks).toHaveLength(2)
    expect(marks[0].textContent).toBe('across a')
    expect(marks[1].textContent).toBe('line break')
    expect(doc.body.textContent).toBe('wraps across aline break here.')
  })

  it('highlights a query spanning two separate layout-mode spans (no <br> between them)', () => {
    const doc = makeDoc('<span>first run</span><span> second run</span>')
    applySearchHighlights(doc, doc.body, 'first run second run', null)
    const marks = doc.body.querySelectorAll('mark.text-search-hit')
    expect(marks).toHaveLength(2)
    expect(marks[0].textContent).toBe('first run')
    expect(marks[1].textContent).toBe(' second run')
  })

  it('a query crossing a <p>/<div> paragraph boundary is still matched (whitespace-tolerant, same as findPdfMatches)', () => {
    const doc = makeDoc('<p>End of one paragraph</p><p>start of the next.</p>')
    applySearchHighlights(doc, doc.body, 'paragraph start of the next', null)
    expect(doc.body.querySelectorAll('mark.text-search-hit')).toHaveLength(2)
  })

  it('marks every mark produced by a single cross-node match as active, when that match is the active one', () => {
    const doc = makeDoc('<span>first run</span><span> second run</span>')
    applySearchHighlights(doc, doc.body, 'first run second run', 0)
    const marks = doc.body.querySelectorAll('mark.text-search-hit')
    expect(marks).toHaveLength(2)
    expect(marks[0].textContent).toBe('first run')
    expect(marks[1].textContent).toBe(' second run')
    expect(marks[0].classList.contains('text-search-hit-active')).toBe(true)
    expect(marks[1].classList.contains('text-search-hit-active')).toBe(true)
  })

  it('marks no match as active when activeIndexOnPage is null', () => {
    const doc = makeDoc('<p>a match here and another match there</p>')
    applySearchHighlights(doc, doc.body, 'match', null)
    expect(doc.body.querySelector('.text-search-hit-active')).toBeNull()
  })

  it('picks out only the second occurrence as active, by its reading-order rank', () => {
    const doc = makeDoc('<p>first hit, then a second hit.</p>')
    applySearchHighlights(doc, doc.body, 'hit', 1)
    const marks = doc.body.querySelectorAll('mark.text-search-hit')
    expect(marks).toHaveLength(2)
    expect(marks[0].classList.contains('text-search-hit-active')).toBe(false)
    expect(marks[1].classList.contains('text-search-hit-active')).toBe(true)
  })

  it('does nothing for a blank query', () => {
    const doc = makeDoc('<p>Some text.</p>')
    applySearchHighlights(doc, doc.body, '   ', null)
    expect(doc.body.querySelector('mark')).toBeNull()
  })
})
