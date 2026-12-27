import { describe, expect, it } from 'vitest'
import { decodeLatexDiacritics, tryDecodeAccent } from '../latexDiacritics'

describe('decodeLatexDiacritics', () => {
  it('decodes bare single-letter punctuation-accent commands (acute, umlaut, tilde)', () => {
    expect(decodeLatexDiacritics("Caf\\'e")).toBe('Café')
    expect(decodeLatexDiacritics('M\\"uller')).toBe('Müller')
    expect(decodeLatexDiacritics('se\\~{n}or')).toBe('señor')
  })

  it('decodes braced single-letter punctuation-accent commands', () => {
    expect(decodeLatexDiacritics("Caf\\'{e}")).toBe('Café')
    expect(decodeLatexDiacritics('M\\"{u}ller')).toBe('Müller')
  })

  it('decodes letter-named accent commands (caron, cedilla, ogonek, double acute, ring, breve) — only the braced form', () => {
    expect(decodeLatexDiacritics("Dvo\\v{r}\\'{a}k")).toBe('Dvořák')
    expect(decodeLatexDiacritics('Fran\\c{c}ois')).toBe('François')
    expect(decodeLatexDiacritics('L\\k{e}ch')).toBe('Lęch')
    expect(decodeLatexDiacritics('Erd\\H{o}s')).toBe('Erdős')
    expect(decodeLatexDiacritics('\\r{A}ngstr\\"{o}m')).toBe('Ångström')
    expect(decodeLatexDiacritics('br\\u{e}ve')).toBe('brĕve')
  })

  it('decodes \\i/\\j as an accent\'s own dotless base (the convention real LaTeX documents use so an accent does not collide with the dot of an ordinary i/j)', () => {
    expect(decodeLatexDiacritics("\\'{\\i}")).toBe('í')
  })

  it('decodes \\i/\\j as standalone dotless letters when not used as an accent base', () => {
    expect(decodeLatexDiacritics('\\i')).toBe('ı')
    expect(decodeLatexDiacritics('\\j')).toBe('ȷ')
  })

  it('decodes no-argument letter-replacing commands, with or without a trailing empty-brace terminator', () => {
    expect(decodeLatexDiacritics('stra\\ss{}e')).toBe('straße')
    expect(decodeLatexDiacritics('s\\o rt')).toBe('sø rt')
    expect(decodeLatexDiacritics('s\\o{}rt')).toBe('sørt')
    expect(decodeLatexDiacritics('\\AE sop')).toBe('Æ sop')
    expect(decodeLatexDiacritics('\\L')).toBe('Ł')
  })

  it('leaves an unrecognized command name untouched, but still strips its own braces as bare grouping ones', () => {
    expect(decodeLatexDiacritics('\\textbf{x}')).toBe('\\textbfx')
    expect(decodeLatexDiacritics('50\\% done')).toBe('50\\% done')
  })

  it('leaves plain text with no backslashes or braces untouched', () => {
    expect(decodeLatexDiacritics('Just plain text.')).toBe('Just plain text.')
  })

  it('drops a bare (unescaped) grouping/case-protection brace entirely, keeping its own content', () => {
    expect(decodeLatexDiacritics('The {IBM} Corporation')).toBe('The IBM Corporation')
    expect(decodeLatexDiacritics('{E}instein')).toBe('Einstein')
    expect(decodeLatexDiacritics('{{Nested}}')).toBe('Nested')
  })

  it('decodes a diacritic command wrapped in its own extra protective brace — the common "M{\\"u}ller" BibTeX convention', () => {
    expect(decodeLatexDiacritics('M{\\"u}ller')).toBe('Müller')
    expect(decodeLatexDiacritics("{\\'E}tude")).toBe('Étude')
  })

  it('keeps an escaped brace (\\{/\\}) as a real, literal brace character — unlike a bare one, this is not grouping', () => {
    expect(decodeLatexDiacritics('a set \\{1, 2, 3\\}')).toBe('a set {1, 2, 3}')
  })
})

describe('tryDecodeAccent', () => {
  it('returns null for an accent character this module does not recognize', () => {
    expect(tryDecodeAccent('q', '\\qe', 2)).toBeNull()
  })

  it('returns null when the braced base is not a single letter (and not \\i/\\j)', () => {
    expect(tryDecodeAccent("'", "\\'{ab}", 2)).toBeNull()
  })

  it('reports how far it consumed so a caller can resume its own walk', () => {
    const text = "\\'{e}rest"
    const decoded = tryDecodeAccent("'", text, 2)
    expect(decoded).toEqual({ char: 'é', end: 5 })
    expect(text.slice(decoded!.end)).toBe('rest')
  })
})
