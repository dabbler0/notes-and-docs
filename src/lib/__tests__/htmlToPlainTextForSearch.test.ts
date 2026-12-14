import { describe, expect, it } from 'vitest'
import { htmlToPlainText, plainTextToHtml } from '../textExtraction'
import { htmlToPlainTextForSearch } from '../htmlToPlainTextForSearch'

// Same fixtures `textExtraction.test.ts` uses for the real, DOM-based
// `htmlToPlainText` — run through both implementations and asserted equal,
// so this worker-safe stand-in (see its own doc comment for why it exists)
// can't silently drift away from the real one's behavior.
const FIXTURES = [
  '',
  '<p>Hello world.</p>',
  '<p>Line one.<br>Line two.</p>',
  '<p>First.</p><p>Second.</p>',
  '<p>Before</p><img src="data:image/png;base64,x"><p>After</p>',
  '<p>&lt;tag&gt; &amp; "quotes"</p>',
  plainTextToHtml('First paragraph,\nwith a line break.\n\nSecond paragraph.'),
  '<div style="position:relative;width:600px;height:800px;background:#fff;overflow:hidden;"><span style="position:absolute;left:10px;top:20px;font-size:12px;">Some text</span><br><span style="position:absolute;left:10px;top:40px;">More&nbsp;text</span></div>',
]

describe('htmlToPlainTextForSearch', () => {
  it.each(FIXTURES)('matches htmlToPlainText for %j', (html) => {
    expect(htmlToPlainTextForSearch(html)).toBe(htmlToPlainText(html))
  })

  it('returns empty string for empty/falsy input', () => {
    expect(htmlToPlainTextForSearch('')).toBe('')
  })

  it('turns <br> into a line break', () => {
    expect(htmlToPlainTextForSearch('<p>Line one.<br>Line two.</p>')).toBe('Line one.\nLine two.')
  })

  it('turns adjacent <p> elements into a paragraph break', () => {
    expect(htmlToPlainTextForSearch('<p>First.</p><p>Second.</p>')).toBe('First.\n\nSecond.')
  })

  it('contributes nothing for an <img>', () => {
    expect(htmlToPlainTextForSearch('<p>Before</p><img src="data:image/png;base64,x"><p>After</p>')).toBe('Before\n\nAfter')
  })

  it('decodes HTML entities', () => {
    expect(htmlToPlainTextForSearch('<p>&lt;tag&gt; &amp; "quotes"</p>')).toBe('<tag> & "quotes"')
  })

  it('round-trips plainTextToHtml output back to equivalent plain text', () => {
    const original = 'First paragraph,\nwith a line break.\n\nSecond paragraph.'
    expect(htmlToPlainTextForSearch(plainTextToHtml(original))).toBe(original)
  })
})
