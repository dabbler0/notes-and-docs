import { describe, expect, it } from 'vitest'
import { matchFootnoteToSource, parseLatexDocument, pickMainTexFile } from '../latexImport'
import type { Source } from '../../models/types'

function makeSource(id: string, key: string, fields: Record<string, string>): Source {
  return { id, bibtex: { type: 'article', key, fields }, comment: '', pageHtml: [], pageCount: 0, contentBytes: 0, createdAt: 0, updatedAt: 0 }
}

describe('pickMainTexFile', () => {
  it('prefers the file that actually opens a document', () => {
    const files = [
      { path: 'sections/intro.tex', content: '\\section{Intro}\ntext' },
      { path: 'main.tex', content: '\\documentclass{article}\n\\begin{document}\nhi\n\\end{document}' },
    ]
    expect(pickMainTexFile(files)?.path).toBe('main.tex')
  })

  it('falls back to sheer size when nothing contains \\begin{document}', () => {
    const files = [
      { path: 'a.tex', content: 'short' },
      { path: 'b.tex', content: 'a much longer file that should win on size alone' },
    ]
    expect(pickMainTexFile(files)?.path).toBe('b.tex')
  })

  it('returns null with no .tex files at all', () => {
    expect(pickMainTexFile([{ path: 'refs.bib', content: '@article{x,}' }])).toBeNull()
  })
})

describe('matchFootnoteToSource', () => {
  const smith = makeSource('s1', 'smith2020', { author: 'John Smith', year: '2020', title: 'A Study of Widgets' })
  const jones = makeSource('s2', 'jones2018', { author: 'Alice Jones and Bob Lee', year: '2018', title: 'Gadget Theory' })
  const byKey = new Map([
    ['smith2020', smith],
    ['jones2018', jones],
  ])

  it('matches on author + year mentioned together', () => {
    expect(matchFootnoteToSource('See Smith (2020) for details.', byKey)).toBe(smith)
  })

  it('matches a multi-author source by either last name plus the year', () => {
    expect(matchFootnoteToSource('This point is made by Lee in 2018.', byKey)).toBe(jones)
  })

  it('does not match a generic aside with no year or author', () => {
    expect(matchFootnoteToSource('This is an aside with no citation-like content at all.', byKey)).toBeNull()
  })

  it('does not match on title words alone, without a year or author', () => {
    expect(matchFootnoteToSource('Widgets and gadgets are both discussed at length elsewhere.', byKey)).toBeNull()
  })

  it('does not match on a mentioned year plus one incidental title word, without the author ever being mentioned at all', () => {
    // Shares the year (2020) and one title keyword ("widgets") with `smith`
    // purely by coincidence — an author's own surname is never mentioned,
    // which should disqualify it regardless of everything else lining up.
    expect(matchFootnoteToSource('By 2020, interest in widgets had grown substantially across the field.', byKey)).toBeNull()
  })

  it('does not match on an author mention plus a single incidental title word, with no year and no page reference', () => {
    // "Smith" and "widgets" both appear, same as a real citation of `smith`
    // would, but this reads as a plain sentence, not a citation — no year,
    // no page number, nothing else tying it to that specific work.
    expect(matchFootnoteToSource('Smith later became an avid collector of antique widgets.', byKey)).toBeNull()
  })

  it('does not match on an author mention plus a page reference alone, with no title overlap and no year', () => {
    expect(matchFootnoteToSource('Smith kept a copy on his desk, page 12 dog-eared from use.', byKey)).toBeNull()
  })

  it('matches an author mention corroborated by a genuine page reference plus at least one shared title word', () => {
    expect(matchFootnoteToSource('As Smith explains regarding widgets, p. 12, the method fails.', byKey)).toBe(smith)
  })

  it('matches an author mention corroborated by a substantial (two-or-more-word) title overlap alone, with no year or page reference', () => {
    expect(matchFootnoteToSource('Jones later connected gadget theory with an earlier framework.', byKey)).toBe(jones)
  })

  describe('shorthand citations (no extraneous text)', () => {
    it('matches "Lastname, p<page>"', () => {
      expect(matchFootnoteToSource('Smith, p123', byKey)).toBe(smith)
      expect(matchFootnoteToSource('Smith, p. 123', byKey)).toBe(smith)
    })

    it('matches "Lastname, pp<page range>" and en/em dashes in the range', () => {
      expect(matchFootnoteToSource('Smith, pp. 12-15', byKey)).toBe(smith)
      expect(matchFootnoteToSource('Smith, pp. 12–15', byKey)).toBe(smith)
    })

    it('matches "Firstname Lastname, p<page>"', () => {
      expect(matchFootnoteToSource('John Smith, p. 9', byKey)).toBe(smith)
    })

    it('matches "Lastname" alone when it is unique in the bibliography', () => {
      expect(matchFootnoteToSource('Smith', byKey)).toBe(smith)
      expect(matchFootnoteToSource('Smith.', byKey)).toBe(smith)
    })

    it('matches "Lastname, Title, p<page>" (title already stripped of LaTeX markup by this point)', () => {
      expect(matchFootnoteToSource('Smith, A Study of Widgets, p. 12', byKey)).toBe(smith)
    })

    it('matches "Lastname, "Title", p<page>" with the title in smart quotes', () => {
      expect(matchFootnoteToSource('Smith, “A Study of Widgets,” p. 12', byKey)).toBe(smith)
    })

    it('matches author + title with no page number at all', () => {
      expect(matchFootnoteToSource('Smith, A Study of Widgets', byKey)).toBe(smith)
    })

    it('does not match a bare last name shared by more than one source', () => {
      const doe1 = makeSource('d1', 'doe2019', { author: 'Jane Doe', year: '2019', title: 'First Paper' })
      const doe2 = makeSource('d2', 'doe2021', { author: 'John Doe', year: '2021', title: 'Second Paper' })
      const ambiguous = new Map(byKey)
      ambiguous.set('doe2019', doe1)
      ambiguous.set('doe2021', doe2)
      expect(matchFootnoteToSource('Doe', ambiguous)).toBeNull()
      expect(matchFootnoteToSource('Doe, p. 5', ambiguous)).toBeNull()
    })

    it('disambiguates two same-surname authors by title when one is given', () => {
      const doe1 = makeSource('d1', 'doe2019', { author: 'Jane Doe', year: '2019', title: 'A Treatise on Widgets' })
      const doe2 = makeSource('d2', 'doe2021', { author: 'John Doe', year: '2021', title: 'Gizmology' })
      const both = new Map([['doe2019', doe1], ['doe2021', doe2]])
      expect(matchFootnoteToSource('Doe, A Treatise on Widgets, p. 5', both)).toBe(doe1)
      expect(matchFootnoteToSource('Doe, Gizmology', both)).toBe(doe2)
    })

    it('narrows an ambiguous surname by first name when one is given', () => {
      const doe1 = makeSource('d1', 'doe2019', { author: 'Jane Doe', year: '2019', title: 'First Paper' })
      const doe2 = makeSource('d2', 'doe2021', { author: 'John Doe', year: '2021', title: 'Second Paper' })
      const both = new Map([['doe2019', doe1], ['doe2021', doe2]])
      expect(matchFootnoteToSource('Jane Doe, p. 5', both)).toBe(doe1)
      expect(matchFootnoteToSource('John Doe', both)).toBe(doe2)
    })

    it('does not treat an ordinary sentence that happens to contain a capitalized name as shorthand', () => {
      // "Smith" appears, but this is a real sentence, not a bare citation —
      // it should fall through to the free-text scorer, which still
      // requires a year or a title overlap and finds neither here.
      expect(matchFootnoteToSource('Smith later revised this claim in an interview.', byKey)).toBeNull()
    })

    it('does not match a name-shaped footnote against a source with no author field', () => {
      const noAuthor = makeSource('n1', 'anon2020', { year: '2020', title: 'Untitled Report' })
      expect(matchFootnoteToSource('Nobody', new Map([['anon2020', noAuthor]]))).toBeNull()
    })
  })
})

describe('parseLatexDocument', () => {
  const empty = new Map<string, Source>()

  it('splits \\section/\\subsection/\\subsubsection into a nested tree', () => {
    const tex = `
\\begin{document}
Intro text.
\\section{Background}
Background text.
\\subsection{History}
History text.
\\subsubsection{Ancient history}
Ancient text.
\\section{Conclusion}
Conclusion text.
\\end{document}`
    const result = parseLatexDocument(tex, empty, 'fallback')
    expect(result.root.html).toContain('Intro text.')
    expect(result.root.children.map((c) => c.title)).toEqual(['Background', 'Conclusion'])
    const background = result.root.children[0]
    expect(background.html).toContain('Background text.')
    expect(background.children.map((c) => c.title)).toEqual(['History'])
    const history = background.children[0]
    expect(history.children.map((c) => c.title)).toEqual(['Ancient history'])
    expect(history.children[0].html).toContain('Ancient text.')
  })

  it('converts \\textbf/\\textit/\\emph, including nested commands', () => {
    const tex = '\\begin{document}\nThis is \\textbf{bold} and \\textit{italic} and \\emph{also italic} and \\textbf{\\emph{both}}.\n\\end{document}'
    const result = parseLatexDocument(tex, empty, 'fallback')
    expect(result.root.html).toContain('<b>bold</b>')
    expect(result.root.html).toContain('<i>italic</i>')
    expect(result.root.html).toContain('<i>also italic</i>')
    expect(result.root.html).toContain('<b><i>both</i></b>')
  })

  it('converts a quote environment into a blockquote', () => {
    const tex = '\\begin{document}\nBefore.\n\\begin{quote}\nA quoted passage.\n\\end{quote}\nAfter.\n\\end{document}'
    const result = parseLatexDocument(tex, empty, 'fallback')
    expect(result.root.html).toContain('<blockquote class="quote">A quoted passage.</blockquote>')
    expect(result.root.html).toContain('Before.')
    expect(result.root.html).toContain('After.')
  })

  it('converts inline math ($...$) into a math-inline marker, with the raw LaTeX source on data-latex', () => {
    const tex = '\\begin{document}\nEinstein wrote $E = mc^2$, a famous equation.\n\\end{document}'
    const result = parseLatexDocument(tex, empty, 'fallback')
    expect(result.root.html).toContain('<span class="math-inline" data-latex="E = mc^2"></span>')
    expect(result.root.html).toContain('Einstein wrote')
    expect(result.root.html).toContain('a famous equation.')
  })

  it('converts a \\[...\\] display equation into its own math-block, not nested inside a <p>', () => {
    const tex = '\\begin{document}\nBefore.\n\\[\nx^2 + y^2 = z^2\n\\]\nAfter.\n\\end{document}'
    const result = parseLatexDocument(tex, empty, 'fallback')
    expect(result.root.html).toContain('<span class="math-block" data-latex="x^2 + y^2 = z^2"></span>')
    expect(result.root.html).not.toContain('<p><span class="math-block"')
    expect(result.root.html).toContain('<p>Before.</p>')
    expect(result.root.html).toContain('<p>After.</p>')
  })

  it('also treats $$...$$ as a display-math block, the same as \\[...\\]', () => {
    const tex = '\\begin{document}\nBefore.\n$$\n\\int_0^1 x\\,dx\n$$\nAfter.\n\\end{document}'
    const result = parseLatexDocument(tex, empty, 'fallback')
    expect(result.root.html).toContain('<span class="math-block" data-latex="\\int_0^1 x\\,dx"></span>')
  })

  it('preserves braces/backslashes in math source verbatim, unlike ordinary prose text', () => {
    const tex = '\\begin{document}\nA fraction: $\\frac{1}{2}$ and a sum $\\sum_{i=1}^{n} i$.\n\\end{document}'
    const result = parseLatexDocument(tex, empty, 'fallback')
    expect(result.root.html).toContain('data-latex="\\frac{1}{2}"')
    expect(result.root.html).toContain('data-latex="\\sum_{i=1}^{n} i"')
  })

  it('treats a lone, unmatched "$" as a literal dollar sign rather than broken math', () => {
    const tex = '\\begin{document}\nThis costs $5 today, with no closing dollar sign anywhere.\n\\end{document}'
    const result = parseLatexDocument(tex, empty, 'fallback')
    expect(result.root.html).toContain('This costs $5 today')
    expect(result.root.html).not.toContain('math-inline')
  })

  it('still unescapes a properly-escaped "\\$" into a literal dollar sign, same as before', () => {
    const tex = '\\begin{document}\nThis costs \\$5, not real math.\n\\end{document}'
    const result = parseLatexDocument(tex, empty, 'fallback')
    expect(result.root.html).toContain('This costs $5, not real math.')
    expect(result.root.html).not.toContain('math-inline')
  })

  it('resolves \\cite/\\citep/\\citet to a real citation chip when the key is known', () => {
    const smith = makeSource('s1', 'smith2020', { author: 'John Smith', year: '2020', title: 'A Study' })
    const byKey = new Map([['smith2020', smith]])
    const tex = '\\begin{document}\nAs shown by \\citet{smith2020}, this holds.\n\\end{document}'
    const result = parseLatexDocument(tex, byKey, 'fallback')
    expect(result.root.html).toContain('data-source-id="s1"')
    expect(result.warnings).toEqual([])
  })

  it('falls back to a bracketed key and a warning when a citation key is unknown', () => {
    const tex = '\\begin{document}\nSee \\cite{nobody2099}.\n\\end{document}'
    const result = parseLatexDocument(tex, empty, 'fallback')
    expect(result.root.html).toContain('[nobody2099]')
    expect(result.warnings[0]).toMatch(/nobody2099/)
  })

  it('converts a footnote that reads like a citation into a real citation, not a footnote', () => {
    const smith = makeSource('s1', 'smith2020', { author: 'John Smith', year: '2020', title: 'A Study' })
    const byKey = new Map([['smith2020', smith]])
    const tex = '\\begin{document}\nThis claim needs support.\\footnote{See Smith (2020) for the original argument.}\n\\end{document}'
    const result = parseLatexDocument(tex, byKey, 'fallback')
    expect(result.root.html).toContain('data-source-id="s1"')
    expect(result.root.html).not.toContain('footnote-ref')
    expect(result.root.footnotes).toHaveLength(0)
    expect(result.stats.footnotesConverted).toBe(1)
    expect(result.stats.footnotesKept).toBe(0)
  })

  it('keeps an ordinary footnote as a real footnote when nothing matches', () => {
    const tex = '\\begin{document}\nA claim.\\footnote{This is just an aside with no citation in it.}\n\\end{document}'
    const result = parseLatexDocument(tex, empty, 'fallback')
    expect(result.root.footnotes).toHaveLength(1)
    expect(result.root.footnotes[0].content).toContain('This is just an aside')
    expect(result.root.html).toContain(`data-footnote-id="${result.root.footnotes[0].id}"`)
    expect(result.stats.footnotesConverted).toBe(0)
    expect(result.stats.footnotesKept).toBe(1)
  })

  it('collapses a \\footnote{} whose entire content is one explicit \\cite{} into a standalone citation, same as before', () => {
    const smith = makeSource('s1', 'smith2020', { author: 'John Smith', year: '2020', title: 'A Study' })
    const byKey = new Map([['smith2020', smith]])
    const tex = '\\begin{document}\nA claim.\\footnote{\\cite{smith2020}}\n\\end{document}'
    const result = parseLatexDocument(tex, byKey, 'fallback')
    expect(result.root.footnotes).toHaveLength(0)
    expect(result.root.html).toContain('data-source-id="s1"')
    expect(result.stats.footnotesConverted).toBe(1)
    expect(result.stats.footnotesKept).toBe(0)
  })

  it('keeps a footnote real, with the citation embedded as a chip inside it, when an explicit \\cite{} sits alongside other text — never collapses the whole footnote down to just the citation', () => {
    const smith = makeSource('s1', 'smith2020', { author: 'John Smith', year: '2020', title: 'A Study' })
    const byKey = new Map([['smith2020', smith]])
    const tex = '\\begin{document}\nA claim.\\footnote{See \\cite{smith2020} for details.}\n\\end{document}'
    const result = parseLatexDocument(tex, byKey, 'fallback')
    expect(result.root.footnotes).toHaveLength(1)
    expect(result.stats.footnotesConverted).toBe(0)
    expect(result.stats.footnotesKept).toBe(1)
    const content = result.root.footnotes[0].content
    expect(content).toContain('See')
    expect(content).toContain('for details')
    expect(content).toContain('data-source-id="s1"')
  })

  it('does not run the free-text matching heuristic at all when an explicit \\cite{} is present — even if the surrounding prose alone would otherwise look citation-like', () => {
    const smith = makeSource('s1', 'smith2020', { author: 'John Smith', year: '2020', title: 'A Study' })
    const jones = makeSource('s2', 'jones2019', { author: 'Alice Jones', year: '2019', title: 'Other Work' })
    const byKey = new Map([['smith2020', smith], ['jones2019', jones]])
    // Mentions Jones (2019) in plain prose *and* explicitly cites Smith —
    // the explicit \cite should win outright, with Jones's own mention
    // left as plain text rather than also being matched/converted.
    const tex = '\\begin{document}\nA claim.\\footnote{As Jones (2019) and \\cite{smith2020} both show, this holds.}\n\\end{document}'
    const result = parseLatexDocument(tex, byKey, 'fallback')
    expect(result.root.footnotes).toHaveLength(1)
    const content = result.root.footnotes[0].content
    expect(content).toContain('data-source-id="s1"')
    expect(content).not.toContain('data-source-id="s2"')
    expect(content).toContain('Jones (2019)')
  })

  it('keeps a footnote real when it has two explicit \\cite{} commands and nothing else — ambiguous, so not collapsed to either one', () => {
    const smith = makeSource('s1', 'smith2020', { author: 'John Smith', year: '2020', title: 'A Study' })
    const jones = makeSource('s2', 'jones2019', { author: 'Alice Jones', year: '2019', title: 'Other Work' })
    const byKey = new Map([['smith2020', smith], ['jones2019', jones]])
    const tex = '\\begin{document}\nA claim.\\footnote{\\cite{smith2020}\\cite{jones2019}}\n\\end{document}'
    const result = parseLatexDocument(tex, byKey, 'fallback')
    expect(result.root.footnotes).toHaveLength(1)
    const content = result.root.footnotes[0].content
    expect(content).toContain('data-source-id="s1"')
    expect(content).toContain('data-source-id="s2"')
  })

  it('attaches a footnote to the section it actually appears in, not the root', () => {
    const tex = '\\begin{document}\n\\section{One}\nText.\\footnote{An aside with nothing citation-like.}\n\\end{document}'
    const result = parseLatexDocument(tex, empty, 'fallback')
    expect(result.root.footnotes).toHaveLength(0)
    expect(result.root.children[0].footnotes).toHaveLength(1)
  })

  it('pulls out an \\begin{abstract} environment as a leading "Abstract" child', () => {
    const tex = '\\begin{document}\n\\begin{abstract}\nThis paper is about widgets.\n\\end{abstract}\n\\section{Intro}\nIntro text.\n\\end{document}'
    const result = parseLatexDocument(tex, empty, 'fallback')
    expect(result.root.children[0].title).toBe('Abstract')
    expect(result.root.children[0].html).toContain('This paper is about widgets.')
    expect(result.root.children[1].title).toBe('Intro')
  })

  it('uses \\title{} for the essay title when present, and the fallback otherwise', () => {
    const withTitle = parseLatexDocument('\\title{My Real Title}\n\\begin{document}\nx\n\\end{document}', empty, 'fallback-name')
    expect(withTitle.title).toBe('My Real Title')
    const withoutTitle = parseLatexDocument('\\begin{document}\nx\n\\end{document}', empty, 'fallback-name')
    expect(withoutTitle.title).toBe('fallback-name')
  })

  it('strips comments and unescapes common literal sequences', () => {
    const tex = '\\begin{document}\n% this whole line is a comment\nCost was \\$5 --- not \\%100 as claimed.\n\\end{document}'
    const result = parseLatexDocument(tex, empty, 'fallback')
    expect(result.root.html).not.toContain('this whole line is a comment')
    expect(result.root.html).toContain('$5')
    expect(result.root.html).toContain('—')
    expect(result.root.html).toContain('%100')
  })

  it('degrades an unrecognized command with a brace argument to its own inner text rather than dropping it', () => {
    const tex = '\\begin{document}\nSome \\unknowncmd{important} text.\n\\end{document}'
    const result = parseLatexDocument(tex, empty, 'fallback')
    expect(result.root.html).toContain('important')
  })

  it('imports \\date{} as an ISO date when it parses as a real calendar date', () => {
    const tex = '\\date{January 5, 2026}\n\\begin{document}\nx\n\\end{document}'
    const result = parseLatexDocument(tex, empty, 'fallback')
    expect(result.date).toBe('2026-01-05')
  })

  it('leaves the date unset for \\date{\\today} or no \\date{} at all', () => {
    const withToday = parseLatexDocument('\\date{\\today}\n\\begin{document}\nx\n\\end{document}', empty, 'fallback')
    expect(withToday.date).toBeUndefined()
    const withoutDate = parseLatexDocument('\\begin{document}\nx\n\\end{document}', empty, 'fallback')
    expect(withoutDate.date).toBeUndefined()
  })

  it('imports \\thanks{} as the author note, whether standalone or nested inside \\author{}', () => {
    const standalone = parseLatexDocument('\\thanks{Thanks to the reviewers.}\n\\begin{document}\nx\n\\end{document}', empty, 'fallback')
    expect(standalone.authorNote).toBe('Thanks to the reviewers.')
    const nested = parseLatexDocument('\\author{Jane Smith\\thanks{Supported by a grant.}}\n\\begin{document}\nx\n\\end{document}', empty, 'fallback')
    expect(nested.authorNote).toBe('Supported by a grant.')
  })

  it('leaves the author note unset when there is no \\thanks{} at all', () => {
    const result = parseLatexDocument('\\begin{document}\nx\n\\end{document}', empty, 'fallback')
    expect(result.authorNote).toBeUndefined()
  })

  it('imports a \\cite[note]{key}/\\footcite[note]{key} optional argument into the citation\'s note field', () => {
    const smith = makeSource('s1', 'smith2020', { author: 'John Smith', year: '2020', title: 'A Study' })
    const byKey = new Map([['smith2020', smith]])
    const tex = '\\begin{document}\nAs shown by \\cite[p. 5]{smith2020} and \\footcite[see p. 12]{smith2020}, this holds.\n\\end{document}'
    const result = parseLatexDocument(tex, byKey, 'fallback')
    expect(result.root.html).toContain('data-note="p. 5"')
    expect(result.root.html).toContain('data-note="see p. 12"')
  })

  it('still resolves \\cite{key} with no optional argument, unaffected by note-capturing', () => {
    const smith = makeSource('s1', 'smith2020', { author: 'John Smith', year: '2020', title: 'A Study' })
    const byKey = new Map([['smith2020', smith]])
    const tex = '\\begin{document}\nAs shown by \\cite{smith2020}, this holds.\n\\end{document}'
    const result = parseLatexDocument(tex, byKey, 'fallback')
    expect(result.root.html).toContain('data-source-id="s1"')
    expect(result.root.html).not.toContain('data-note')
  })

  it('decodes LaTeX-escaped diacritics (punctuation accents, letter-named accents, and no-argument letter commands) in body text', () => {
    const tex = "\\begin{document}\nCaf\\'e, M\\\"uller, Dvo\\v{r}\\'{a}k, Fran\\c{c}ois, and stra\\ss{}e.\n\\end{document}"
    const result = parseLatexDocument(tex, empty, 'fallback')
    expect(result.root.html).toContain('Café, Müller, Dvořák, François, and straße.')
  })

  it('decodes a diacritic right next to a recognized command, e.g. inside \\emph{}', () => {
    const tex = "\\begin{document}\n\\emph{Caf\\'e} is nice.\n\\end{document}"
    const result = parseLatexDocument(tex, empty, 'fallback')
    expect(result.root.html).toContain('<i>Café</i>')
  })

  it('imports \\thanks{}/\\date{}/the title with diacritics decoded too', () => {
    const tex = "\\title{Caf\\'e Culture}\n\\date{Reykjav\\'{\\i}k}\n\\thanks{Thanks to \\\"Uwe M\\\"uller.}\n\\begin{document}\nx\n\\end{document}"
    const result = parseLatexDocument(tex, empty, 'fallback')
    expect(result.title).toBe('Café Culture')
    expect(result.authorNote).toBe('Thanks to Üwe Müller.')
  })

  it('converts \\begin{itemize}/\\begin{enumerate} into <ul>/<ol>, one <li> per \\item', () => {
    const tex = '\\begin{document}\n\\begin{itemize}\n\\item First point.\n\\item Second point.\n\\end{itemize}\n\\begin{enumerate}\n\\item One.\n\\item Two.\n\\end{enumerate}\n\\end{document}'
    const result = parseLatexDocument(tex, empty, 'fallback')
    expect(result.root.html).toContain('<ul><li>First point.</li><li>Second point.</li></ul>')
    expect(result.root.html).toContain('<ol><li>One.</li><li>Two.</li></ol>')
  })

  it('converts inline markup and citations inside a list item, same as an ordinary paragraph', () => {
    const smith = makeSource('s1', 'smith2020', { author: 'John Smith', year: '2020', title: 'A Study' })
    const byKey = new Map([['smith2020', smith]])
    const tex = '\\begin{document}\n\\begin{itemize}\n\\item This is \\textbf{bold} and cites \\citet{smith2020}.\n\\end{itemize}\n\\end{document}'
    const result = parseLatexDocument(tex, byKey, 'fallback')
    expect(result.root.html).toContain('<li>This is <b>bold</b> and cites')
    expect(result.root.html).toContain('data-source-id="s1"')
  })

  it('drops an \\item\'s own optional [Custom Label] argument rather than leaving it in the item text', () => {
    const tex = '\\begin{document}\n\\begin{itemize}\n\\item[*] Starred point.\n\\end{itemize}\n\\end{document}'
    const result = parseLatexDocument(tex, empty, 'fallback')
    expect(result.root.html).toContain('<li>Starred point.</li>')
    expect(result.root.html).not.toContain('[*]')
  })

  it('nests a list inside a list item as a direct sibling <ul>/<ol>, not wrapped in a <p>', () => {
    const tex =
      '\\begin{document}\n\\begin{itemize}\n\\item Outer one.\n\\item Outer two.\n\\begin{itemize}\n\\item Inner a.\n\\item Inner b.\n\\end{itemize}\n\\end{itemize}\n\\end{document}'
    const result = parseLatexDocument(tex, empty, 'fallback')
    expect(result.root.html).toContain('<li>Outer two.<ul><li>Inner a.</li><li>Inner b.</li></ul></li>')
  })

  it('treats a blank line between \\item entries as ordinary whitespace, not a paragraph break', () => {
    const tex = '\\begin{document}\n\\begin{itemize}\n\\item First.\n\n\\item Second.\n\\end{itemize}\n\\end{document}'
    const result = parseLatexDocument(tex, empty, 'fallback')
    expect(result.root.html).toContain('<ul><li>First.</li><li>Second.</li></ul>')
  })
})
