/**
 * A worker-safe equivalent of `lib/textExtraction.ts`'s own `htmlToPlainText`
 * — used only by `pdfBankSearchWorker.ts`, which can't use the real one.
 * That one parses with `DOMParser`, which is reliably available on the main
 * thread but not inside a dedicated Worker: support is inconsistent enough
 * across browsers (confirmed via a web search while building this — no
 * browser documents full worker support, and the spec discussion is still
 * open) that depending on it here isn't safe.
 *
 * This is deliberately NOT a general HTML-to-text parser the way the real
 * `htmlToPlainText` effectively is (it hands arbitrary, possibly messy
 * markup to a real browser parser — see `lib/epub/classify.ts`'s own use of
 * it on EPUB content). This one only has to handle `Source.pageHtml` — HTML
 * this app's own extractor produced (`extractLayoutPageHtml`/
 * `plainTextToHtml` in `lib/textExtraction.ts`), always well-formed, always
 * built via `escapeHtml`/`escapeAttr` for any text or attribute value that
 * came from the PDF itself. That closed grammar (`p`, `div`, `span`, `br`,
 * `img`, plus `&nbsp;`/`&amp;`/`&lt;`/`&gt;`/`&quot;`/`&#39;` entities, never
 * a literal unescaped `<`/`>` inside an attribute) is exactly what makes a
 * regex scan safe here the same way it wouldn't be for arbitrary HTML — see
 * `removeImagesFromPageHtml`'s own doc comment for the general case this
 * deliberately doesn't have to handle.
 *
 * Covered by `__tests__/htmlToPlainTextForSearch.test.ts`, which checks this
 * against the exact same fixtures `textExtraction.test.ts` uses for the real
 * `htmlToPlainText`, so the two can't silently drift apart.
 */

const VOID_TAGS = new Set(['br', 'img'])
const BLOCK_TAGS = new Set(['p', 'div'])

// Matches one tag (open, close, or the attribute-bearing void form `<img
// ...>`) at a time — safe only under this module's own closed-grammar
// assumption above (no literal `>` inside an attribute value to be fooled
// by; see `removeImagesFromPageHtml`'s doc comment for why that assumption
// doesn't hold for arbitrary HTML).
const TAG_RE = /<\/?([a-zA-Z][a-zA-Z0-9]*)\b[^>]*?>/g

function decodeEntities(text: string): string {
  return text
    .replace(/&nbsp;/g, ' ')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, '&') // must run last — otherwise a decoded "&lt;" would be re-decoded as "&"
}

/** Same contract and output as `htmlToPlainText`, for `Source.pageHtml`
 * only — see this file's own top doc comment for why it exists and what it
 * deliberately doesn't try to handle. */
export function htmlToPlainTextForSearch(html: string): string {
  if (!html) return ''
  let out = ''
  let pos = 0
  TAG_RE.lastIndex = 0
  let match: RegExpExecArray | null
  while ((match = TAG_RE.exec(html))) {
    out += decodeEntities(html.slice(pos, match.index))
    pos = match.index + match[0].length
    const tag = match[1].toLowerCase()
    if (match[0][1] === '/') {
      // Closing tag — a block element's own trailing paragraph break belongs
      // here, right after everything between its open and close tags has
      // already been emitted, same net position the DOM-walk's own `inner +
      // "\n\n"` puts it in.
      if (BLOCK_TAGS.has(tag)) out += '\n\n'
    } else if (tag === 'br') {
      out += '\n'
    } // `img` (the only other void tag) and any ordinary open tag (p, div, span) contribute nothing of their own
  }
  out += decodeEntities(html.slice(pos))
  return out
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}
