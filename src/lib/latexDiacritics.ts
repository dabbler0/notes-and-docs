/**
 * Decoding support for LaTeX's own escaped-diacritic commands — `\'e`,
 * `\"{u}`, `\v{s}`, `\c{c}`, `\ss`, `\o`, ... — into the real, precomposed
 * Unicode character each one stands for ("é", "ü", "š", "ç", "ß", "ø", ...),
 * and for stripping the bare `{`/`}` grouping braces a `.bib` file's own
 * fields routinely use for case-protection ("{IBM}", or wrapping an
 * accent command itself: "M{\"u}ller") — invisible in real BibTeX/LaTeX
 * output, so stripped here too rather than showing up as stray literal
 * braces around an otherwise-correctly-decoded name. Deliberately narrow,
 * same spirit as `latexImport.ts`'s own doc comment: covers the common
 * Latin-diacritic commands a real paper's author names/titles/BibTeX
 * entries actually use, not the whole of LaTeX's accent machinery (no
 * `\t{}` tie-accent, no stacking two accents on one letter, no accenting
 * anything but a single base letter or `\i`/`\j`).
 *
 * Shared by two very different callers: `latexImport.ts`'s own
 * character-by-character LaTeX-to-HTML walk (via `tryDecodeAccent`/
 * `NO_ARG_LETTER_COMMANDS`, matching starting at one specific backslash
 * and reporting how far it consumed, so the walk's own index can resume
 * correctly, right alongside every other command it recognizes — that
 * walk already has its own, separate bare-brace handling, since a brace
 * there can also open a recognized command's own argument) and
 * `bibtex.ts`'s `decodedFields` (via `decodeLatexDiacritics`, a simpler
 * whole-string pass for a flat BibTeX field value, which never has any
 * *other* LaTeX markup competing for the same backslash/brace the way
 * free-flowing document prose does).
 */

/** One accent command's own base-letter -> precomposed Unicode character table, keyed by the accent command itself — a single punctuation character (`'`, `` ` ``, `^`, `"`, `~`, `=`, `.`) for the commands LaTeX itself spells that way, or a single letter (`u` breve, `v` caron, `H` double acute, `c` cedilla, `k` ogonek, `r` ring above) for the ones it spells as an ordinary control word. */
const ACCENT_MAP: Record<string, Record<string, string>> = {
  "'": { a: 'á', e: 'é', i: 'í', o: 'ó', u: 'ú', y: 'ý', n: 'ń', c: 'ć', s: 'ś', z: 'ź', l: 'ĺ', r: 'ŕ', A: 'Á', E: 'É', I: 'Í', O: 'Ó', U: 'Ú', Y: 'Ý', N: 'Ń', C: 'Ć', S: 'Ś', Z: 'Ź', L: 'Ĺ', R: 'Ŕ' },
  '`': { a: 'à', e: 'è', i: 'ì', o: 'ò', u: 'ù', n: 'ǹ', A: 'À', E: 'È', I: 'Ì', O: 'Ò', U: 'Ù', N: 'Ǹ' },
  '^': { a: 'â', e: 'ê', i: 'î', o: 'ô', u: 'û', c: 'ĉ', g: 'ĝ', h: 'ĥ', j: 'ĵ', s: 'ŝ', w: 'ŵ', y: 'ŷ', A: 'Â', E: 'Ê', I: 'Î', O: 'Ô', U: 'Û', C: 'Ĉ', G: 'Ĝ', H: 'Ĥ', J: 'Ĵ', S: 'Ŝ', W: 'Ŵ', Y: 'Ŷ' },
  '"': { a: 'ä', e: 'ë', i: 'ï', o: 'ö', u: 'ü', y: 'ÿ', A: 'Ä', E: 'Ë', I: 'Ï', O: 'Ö', U: 'Ü', Y: 'Ÿ' },
  '~': { a: 'ã', e: 'ẽ', i: 'ĩ', o: 'õ', u: 'ũ', n: 'ñ', A: 'Ã', E: 'Ẽ', I: 'Ĩ', O: 'Õ', U: 'Ũ', N: 'Ñ' },
  '=': { a: 'ā', e: 'ē', i: 'ī', o: 'ō', u: 'ū', y: 'ȳ', A: 'Ā', E: 'Ē', I: 'Ī', O: 'Ō', U: 'Ū', Y: 'Ȳ' },
  '.': { a: 'ȧ', e: 'ė', o: 'ȯ', z: 'ż', c: 'ċ', g: 'ġ', A: 'Ȧ', E: 'Ė', O: 'Ȯ', Z: 'Ż', C: 'Ċ', G: 'Ġ' },
  u: { a: 'ă', e: 'ĕ', i: 'ĭ', o: 'ŏ', g: 'ğ', A: 'Ă', E: 'Ĕ', I: 'Ĭ', O: 'Ŏ', G: 'Ğ' },
  v: { c: 'č', s: 'š', z: 'ž', e: 'ě', r: 'ř', d: 'ď', t: 'ť', n: 'ň', l: 'ľ', g: 'ǧ', C: 'Č', S: 'Š', Z: 'Ž', E: 'Ě', R: 'Ř', D: 'Ď', T: 'Ť', N: 'Ň', L: 'Ľ', G: 'Ǧ' },
  H: { o: 'ő', u: 'ű', O: 'Ő', U: 'Ű' },
  c: { c: 'ç', s: 'ş', t: 'ţ', g: 'ģ', k: 'ķ', l: 'ļ', n: 'ņ', r: 'ŗ', C: 'Ç', S: 'Ş', T: 'Ţ', G: 'Ģ', K: 'Ķ', L: 'Ļ', N: 'Ņ', R: 'Ŗ' },
  k: { a: 'ą', e: 'ę', i: 'į', u: 'ų', o: 'ǫ', A: 'Ą', E: 'Ę', I: 'Į', U: 'Ų', O: 'Ǫ' },
  r: { a: 'å', u: 'ů', A: 'Å', U: 'Ů' },
}

/** A letter-named command with no argument of its own at all — `\ss`, `\o`, `\ae`, `\i`/`\j` (the dotless i/j LaTeX itself uses as an accent's own base — see `tryDecodeAccent`'s own doc comment on `\i`/`\j` — but also real, standalone characters on their own). */
export const NO_ARG_LETTER_COMMANDS: Record<string, string> = {
  ss: 'ß',
  o: 'ø',
  O: 'Ø',
  l: 'ł',
  L: 'Ł',
  ae: 'æ',
  AE: 'Æ',
  oe: 'œ',
  OE: 'Œ',
  i: 'ı',
  j: 'ȷ',
  dh: 'ð',
  DH: 'Ð',
  th: 'þ',
  TH: 'Þ',
  ng: 'ŋ',
  NG: 'Ŋ',
}

/** Index of the `}` matching the `{` at `openIndex`, skipping escaped braces — a private copy of `latexImport.ts`'s own `findMatchingBrace` (not exported from there, and this module is meant to be usable on its own). */
function findMatchingBrace(text: string, openIndex: number): number {
  let depth = 0
  for (let i = openIndex; i < text.length; i++) {
    const c = text[i]
    if (c === '\\') {
      i++
      continue
    }
    if (c === '{') depth++
    else if (c === '}') {
      depth--
      if (depth === 0) return i
    }
  }
  return -1
}

/**
 * Tries to read one accent command's own base letter starting right after
 * the accent character itself (`accentChar`, already consumed by the
 * caller, at `afterAccentChar`) — `{e}` (braced), `{\i}`/`{\j}` (braced,
 * the dotless-base convention real LaTeX documents use so an accent
 * doesn't collide with the dot of an ordinary "i"/"j" — e.g. `\'{\i}` for
 * "í", which maps to the exact same precomposed character plain "i" would
 * under `'`), or a bare single letter with no braces at all (`\'e`).
 * Returns the decoded Unicode character and the index just past whatever
 * it consumed, or null when there's nothing here this function
 * recognizes — `accentChar` isn't a known accent command, or what follows
 * isn't a usable single base letter — so the caller can degrade some
 * other way instead.
 */
export function tryDecodeAccent(accentChar: string, text: string, afterAccentChar: number): { char: string; end: number } | null {
  const table = ACCENT_MAP[accentChar]
  if (!table) return null
  let base: string | null = null
  let end = afterAccentChar
  if (text[end] === '{') {
    const close = findMatchingBrace(text, end)
    if (close === -1) return null
    const inner = text.slice(end + 1, close)
    base = inner.length === 1 ? inner : inner === '\\i' ? 'i' : inner === '\\j' ? 'j' : null
    end = close + 1
  } else if (/[A-Za-z]/.test(text[end] ?? '')) {
    base = text[end]
    end += 1
  }
  if (!base) return null
  const char = table[base]
  return char ? { char, end } : null
}

/**
 * Decodes every LaTeX-escaped diacritic in a flat piece of text — a
 * BibTeX field value, say — and drops every *bare* (unescaped) `{`/`}`
 * grouping brace, the convention a `.bib` file uses to protect a run of
 * text from a bibliography style's own case-folding ("{IBM}", "{E}instein",
 * or, routinely, wrapping an accent command itself: "M{\"u}ller") —
 * invisible in real BibTeX/LaTeX output, so left out of this decoded
 * plain-text form too, rather than showing up as stray literal braces.
 * An *escaped* brace (`\{`/`\}`) is a different, genuine thing — a literal
 * brace character the field's own author meant to show — and decodes to
 * exactly that. Any other backslash sequence this module doesn't
 * recognize at all is copied through exactly as it was, not stripped.
 * Unlike `latexImport.ts`'s own character-by-character walk (which
 * already handles a bare brace the same way, among everything else it
 * recognizes), there's no *other* LaTeX markup competing for the same
 * backslash/brace here — a bibliography field is just text — so this can
 * afford a simpler self-contained scan rather than a full tokenizer.
 */
export function decodeLatexDiacritics(text: string): string {
  let out = ''
  let i = 0
  while (i < text.length) {
    const c = text[i]
    if (c === '{' || c === '}') {
      // A bare grouping/case-protection brace — not meant to be visible
      // at all; everything it wraps stays, just not the brace itself.
      i++
      continue
    }
    if (c !== '\\') {
      out += c
      i++
      continue
    }
    const next = text[i + 1]
    if (next === '{' || next === '}') {
      // An escaped brace — a literal `{`/`}` character, unlike the bare,
      // invisible grouping brace just above.
      out += next
      i += 2
      continue
    }
    if (next === undefined || !/[A-Za-z]/.test(next)) {
      // Not a command word at all — one punctuation character right after
      // the backslash. Most often a LaTeX accent (\'e, \"u, ...).
      const decoded = next !== undefined ? tryDecodeAccent(next, text, i + 2) : null
      if (decoded) {
        out += decoded.char
        i = decoded.end
        continue
      }
      out += c
      i++
      continue
    }
    const cmd = /^[A-Za-z]+/.exec(text.slice(i + 1))![0]
    const afterCmd = i + 1 + cmd.length
    // A letter-named accent command (\v{s}, \c{c}, ...) — only when
    // immediately followed by a brace, never a bare trailing letter
    // (\vspace is a real, much longer command whose own name this
    // already-greedy match already picked up in full, not "v" + "space").
    if (cmd.length === 1 && text[afterCmd] === '{') {
      const decoded = tryDecodeAccent(cmd, text, afterCmd)
      if (decoded) {
        out += decoded.char
        i = decoded.end
        continue
      }
    }
    if (cmd in NO_ARG_LETTER_COMMANDS) {
      out += NO_ARG_LETTER_COMMANDS[cmd]
      i = text.slice(afterCmd, afterCmd + 2) === '{}' ? afterCmd + 2 : afterCmd
      continue
    }
    // Not a recognized diacritic escape — copy the backslash through as
    // literal text and keep scanning from the very next character.
    out += c
    i++
  }
  return out
}
