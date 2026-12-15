import { describe, expect, it } from 'vitest'
import { selectionToQuoteText } from '../TextViewer'

/** A minimal stand-in for `Selection` — `selectionToQuoteText` only ever
 * calls `.toString()` on it, so a real DOM `Selection` (which a layout-mode
 * page's own `&nbsp;`-separated runs — see `extractLayoutPageHtml`'s own
 * doc comment — would serialize with real U+00A0 characters at every
 * inter-word gap) isn't needed to exercise the behavior under test. */
function fakeSelection(text: string): Selection {
  return { toString: () => text } as unknown as Selection
}

describe('selectionToQuoteText', () => {
  it('turns a non-breaking space into a plain, breakable one', () => {
    expect(selectionToQuoteText(fakeSelection('the quick brown fox'))).toBe('the quick brown fox')
  })

  it('leaves ordinary whitespace and line breaks untouched', () => {
    expect(selectionToQuoteText(fakeSelection('line one\nline two  spaced'))).toBe('line one\nline two  spaced')
  })

  it('returns an empty string for a null selection', () => {
    expect(selectionToQuoteText(null)).toBe('')
  })

  it('returns plain text unchanged when there is no non-breaking space at all', () => {
    expect(selectionToQuoteText(fakeSelection('nothing unusual here'))).toBe('nothing unusual here')
  })
})
