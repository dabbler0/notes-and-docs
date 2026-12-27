/**
 * Turns an essay's node tree into other formats for export: Markdown, a
 * printable HTML rendering of that same Markdown (for "export to PDF" via
 * the browser's own print dialog), and a LaTeX project. All three walk the
 * tree the same way SectionBlock renders it — parseSegments() on each
 * node's own draftContent, recursing into embedded children in document
 * order — so what's exported matches what's on screen, not some separate
 * frozen/versioned snapshot.
 */
import type { Node as PMNode } from 'prosemirror-model'
import { getChildIds, parseSegments } from './childMarkers'
import { escapeHtml } from './html'
import { citationLabel, citationLabelAuthorTitle, decodedFields, formatBibtex, formatCitation, trailingCitationFields, type TrailingFieldsOptions } from './bibtex'
import { renderMathHtml } from './math'
import { isAbstractTitle } from './treeNumbering'
import { nodeFootnotes } from '../models/essaysRepo'
import { attributionDateText } from './renderDate'
import type { BibtexEntry, Essay, EssayNode, Source } from '../models/types'

// ---- Markdown --------------------------------------------------------

/**
 * Which inline form a citation takes and what it says — `print/PDF` export
 * only (the plain .md download always keeps a citation's own already-baked
 * label text verbatim, same as before this existed). `'author-year'`/
 * `'author-title'` render right where the citation sits, the same way a
 * citation always has; `'numbered'` instead renders a bracketed index
 * (`[3]`) matching that source's position in the References list — see
 * `citedSources`, the one ordering both share.
 */
export type PrintCitationStyle = 'author-year' | 'author-title' | 'numbered'

/**
 * Where a citation's full information actually appears — right inline
 * (a short label, per `PrintCitationStyle`), or moved out to a footnote
 * (a plain, sequential superscript reference; the footnote body is always
 * a full `formatCitation()` rendering, regardless of `PrintCitationStyle`,
 * which has nothing to shorten *to* once the citation isn't sitting in
 * the middle of a sentence anymore).
 */
export type PrintCitationPlacement = 'inline' | 'footnote'

export interface PrintCitationOptions {
  sources: Map<string, Source>
  style: PrintCitationStyle
  placement: PrintCitationPlacement
  /** This essay's own cited sources, in the exact order the References list renders them — a numbered citation's bracket index is 1 + this array's index of its source, so the two always agree. */
  orderedSourceIds: string[]
  /** Which style a footnote-placed citation's own shortened author/title form follows — see `formatFootnoteCitation` — so a footnote reads consistently with the References entry it points at. Unused for `'inline'` placement, which has its own separate short forms (`citationLabel`/`citationLabelAuthorTitle`). Defaults to `'plain'`, same as `renderBibliographyEntry`'s own default. */
  bibliographyStyle?: BibliographyStyle
}

/** Threaded through a node's own conversion so a `sup.footnote-ref` marker can look up its footnote's content (`node.footnotes`, resolved by the caller) and mint a globally-unique `[^label]` — unique across the *whole* document, not just this node, since Markdown footnote labels are matched document-wide by any real Markdown processor regardless of which section "owns" them; reusing per-node-local numbers as labels would silently conflate two different essay's-worth of footnotes that both happened to be "footnote 1." `defs` collects each one's own `[^label]: content` line, in the order encountered, to append once at the very end. */
interface MarkdownFootnoteCtx {
  footnotesById: Map<string, string>
  defs: string[]
  counter: { next: number }
  /** Only set for the print/PDF export path — see `PrintCitationOptions`'s own doc comment. */
  citationOptions?: PrintCitationOptions
  /** Set by `renderMarkdownFootnoteRef` while walking a real footnote's own body — a citation found there always renders inline (`renderPrintCitation`'s own doc comment), regardless of `PrintCitationOptions.placement`: a footnote can't itself contain a second, nested footnote, and the document model has always allowed a citation chip inside one (the editor never stopped a citation from being inserted with the caret inside a footnote), so this isn't just a LaTeX-import concern. */
  insideFootnote?: boolean
}

/**
 * Wraps a `mdEscapeText`-escaped inline string in a `<cite
 * class="print-citation">` passthrough tag — raw HTML embedded directly
 * in the Markdown stream, the same trick `inlineHtmlToMarkdown`'s own `u`
 * case already uses for underline (Markdown has no native syntax for
 * either). `inlineMarkdownToHtml` recognizes this exact tag and extracts
 * it into a placeholder before anything else can escape its angle
 * brackets or have a regex reach across it, same as that `<u>` case —
 * see its own doc comment. The wrapper exists purely so
 * `ensureCitationSpacing` (below) has a real, locatable DOM element to
 * check surrounding whitespace against for *every* inline-placed
 * citation — it's unwrapped back down to plain text once that pass is
 * done, so it never actually shows up in the final rendering.
 */
function printCitationSpan(escapedText: string): string {
  return `<cite class="print-citation">${escapedText}</cite>`
}

/** A `.citation` chip's print-export rendering — `PrintCitationOptions.style`/`.placement` applied fresh against `el`'s own `data-source-id`/`data-note`, rather than the chip's already-baked label text (which `inlineHtmlToMarkdown`'s own `default` case would otherwise just read verbatim, same as the plain .md export always does). Falls back to that same verbatim text when there's no source to re-render from — a deleted source, or a chip predating `data-source-id` entirely — since there's nothing to restyle it from. A citation already sitting inside a real footnote (`fnCtx.insideFootnote`) always renders inline regardless of `opts.placement` — see `MarkdownFootnoteCtx.insideFootnote`'s own doc comment. */
function renderPrintCitation(el: HTMLElement, fnCtx: MarkdownFootnoteCtx): string {
  const opts = fnCtx.citationOptions!
  const sourceId = el.getAttribute('data-source-id')
  const source = sourceId ? opts.sources.get(sourceId) : undefined
  if (!source) return printCitationSpan(mdEscapeText(el.textContent ?? ''))
  const note = el.getAttribute('data-note') ?? undefined
  if (opts.placement === 'footnote' && !fnCtx.insideFootnote) {
    // Same shared counter as a real footnote — see MarkdownFootnoteCtx's
    // own doc comment — so a footnote-placed citation and the essay's own
    // real footnotes read as one continuous numbered sequence (the
    // conventional "Notes" citation style). The "fnc" (vs. a real
    // footnote's plain "fn") prefix is the one difference: it's what lets
    // `markdownToHtml` tag only this kind of marker with the extra
    // `print-citation-footnote-ref` class `moveFootnoteCitationsPastPeriod`
    // looks for — footnoteDisplayNumber() still pulls the same visible
    // number back out of either prefix. No printCitationSpan() wrapper
    // needed here — `ensureCitationSpacing` already recognizes the
    // `sup.print-footnote-ref` markup this produces (shared with every
    // real footnote) directly.
    const label = `fnc${fnCtx.counter.next++}`
    const body = formatFootnoteCitation(source.bibtex, note)
    fnCtx.defs.push(`[^${label}]: ${body}`)
    return `[^${label}]`
  }
  const refNumber = opts.orderedSourceIds.indexOf(sourceId!) + 1
  if (opts.style === 'numbered') return printCitationSpan(mdEscapeText(note ? `[${refNumber}, ${note}]` : `[${refNumber}]`))
  const rendered = opts.style === 'author-title' ? citationLabelAuthorTitle(source.bibtex, note) : citationLabel(source.bibtex, note)
  return printCitationSpan(mdEscapeText(rendered))
}

function inlineHtmlToMarkdown(node: Node, fnCtx: MarkdownFootnoteCtx): string {
  if (node.nodeType === Node.TEXT_NODE) return mdEscapeText(node.textContent || '')
  if (node.nodeType !== Node.ELEMENT_NODE) return ''
  const el = node as HTMLElement
  const tag = el.tagName.toLowerCase()
  const inner = () => Array.from(el.childNodes).map((n) => inlineHtmlToMarkdown(n, fnCtx)).join('')
  if (fnCtx.citationOptions && el.classList.contains('citation')) {
    return renderPrintCitation(el, fnCtx)
  }
  if (tag === 'sup' && el.classList.contains('footnote-ref')) {
    return renderMarkdownFootnoteRef(el.getAttribute('data-footnote-id'), fnCtx)
  }
  if (tag === 'span' && el.classList.contains('math-inline')) {
    return `$${el.getAttribute('data-latex') ?? ''}$`
  }
  switch (tag) {
    case 'b':
    case 'strong':
    case 'i':
    case 'em': {
      // An empty `<b>`/`<strong>`/`<i>`/`<em>` — a stray leftover from
      // toggling a formatting button on, typing nothing (or typing then
      // deleting everything) while it's still active, and clicking away —
      // carries no visible content, so wrapping nothing in `**`/`*`
      // markers would just inject bare, meaningless punctuation into the
      // Markdown. Worse than simply pointless: `markdownToHtml`'s own
      // bold regex requires at least one character between its two `**`
      // pairs, so an empty bold's own `****` fails to match there and
      // falls through to the *italic* regex instead, which happily
      // matches three of the four as `<em>*</em>` and leaves the fourth
      // sitting right after it as a stray, literal character — this is
      // the actual mechanism behind a real reported bug (an empty bold
      // span landing right after the essay title rendering as two
      // orphaned asterisks in the print view). Dropping empty formatting
      // here, at the source, is simpler and more robust than trying to
      // patch around it in the Markdown parser.
      const content = inner()
      if (!content) return ''
      return tag === 'b' || tag === 'strong' ? `**${content}**` : `*${content}*`
    }
    case 'u':
      // Markdown has no native underline syntax — passed through as raw
      // inline HTML instead (which every Markdown flavor this app cares
      // about, and `inlineMarkdownToHtml` itself below, treats as literal
      // passthrough rather than something to escape), the same way a
      // hand-written .md file would mark up underlined text.
      return `<u>${inner()}</u>`
    case 'br':
      return '  \n'
    case 'a': {
      const href = el.getAttribute('href')
      return href ? `[${inner()}](${href})` : inner()
    }
    default:
      return inner()
  }
}

/** A footnote whose content is missing from `footnotesById` (its own node wasn't in the map passed in — shouldn't happen from essayToMarkdown itself, but keeps this safe for any other caller) is dropped silently rather than emitting a broken `[^label]` with nothing to define it. */
function renderMarkdownFootnoteRef(footnoteId: string | null, fnCtx: MarkdownFootnoteCtx): string {
  const contentHtml = footnoteId ? fnCtx.footnotesById.get(footnoteId) : undefined
  if (contentHtml == null) return ''
  const label = `fn${fnCtx.counter.next++}`
  const contentDoc = new DOMParser().parseFromString(contentHtml, 'text/html')
  const innerCtx: MarkdownFootnoteCtx = { ...fnCtx, insideFootnote: true }
  const contentMd = Array.from(contentDoc.body.childNodes)
    .map((n) => inlineHtmlToMarkdown(n, innerCtx))
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim()
  fnCtx.defs.push(`[^${label}]: ${contentMd}`)
  return `[^${label}]`
}

function mdEscapeText(s: string): string {
  // Collapses any run of whitespace — including a literal newline — down
  // to a single space, the same way a browser already visually treats any
  // ordinary text node under the default `white-space: normal` (plain
  // prose, and a `<blockquote>` is no exception). A pasted/inserted quote
  // routinely *has* literal `\n` characters sitting in its text: pulling a
  // selection out of a PDF (`reflowTextItems`/`separatorForGap` in
  // lib/pdf.ts) deliberately turns each line-wrap in the original page
  // into a `\n`, specifically so the extracted text reads back with real
  // line/paragraph structure — exactly right for *that*, but those breaks
  // are never shown in the live editor (the browser collapses them,
  // same as this). Without this, they'd survive untouched into the
  // exported Markdown text, and `htmlToMarkdownBlocks`'s own blockquote
  // handling (which *does* split on real `\n`, to honor an actual `<br>`
  // a user inserted on purpose — see its own `case 'br'` just below)
  // would read every one of those as a deliberate hard break, visibly
  // splitting one flowing quote into several short lines the moment it
  // reached print — confirmed live: a quote with no visible line breaks
  // in the editor came out broken into several lines in the print
  // preview. A real `<br>` never reaches this function at all (it's its
  // own branch, converted to Markdown's own hard-break syntax, not
  // plain text) so this never touches an intentional one.
  //
  // Zero-width spaces (`​`) are stripped outright rather than
  // collapsed like other whitespace — they're never real content, only a
  // caret-landing placeholder editors plant next to an otherwise-empty
  // marker (a footnote ref, a note-less citation's own trailing text —
  // see `citationHtml` in lib/bibtex.ts) so there's always a valid
  // position to click or type into right where the marker visually
  // sits. Left in, one would render as an invisible, non-printable
  // character sitting in the exported text for no visible reason.
  return s
    .replace(/​/g, '')
    .replace(/\s+/g, ' ')
    .replace(/([*_$[\]\\])/g, '\\$1')
}

/** Splits one node-content shard's HTML into a list of Markdown "blocks" (paragraphs, blockquotes) to join with blank lines. */
function htmlToMarkdownBlocks(html: string, fnCtx: MarkdownFootnoteCtx): string[] {
  const doc = new DOMParser().parseFromString(html || '', 'text/html')
  const blocks: string[] = []
  let current = ''
  const flush = () => {
    const t = current.trim()
    if (t) blocks.push(t)
    current = ''
  }
  const walk = (node: Node) => {
    if (node.nodeType === Node.TEXT_NODE) {
      current += mdEscapeText(node.textContent || '')
      return
    }
    if (node.nodeType !== Node.ELEMENT_NODE) return
    const el = node as HTMLElement
    const tag = el.tagName.toLowerCase()
    if (tag === 'blockquote') {
      flush()
      const inner = Array.from(el.childNodes)
        .map((n) => inlineHtmlToMarkdown(n, fnCtx))
        .join('')
        .trim()
      blocks.push(
        inner
          .split('\n')
          .map((l) => `> ${l}`)
          .join('\n'),
      )
      return
    }
    // A full-line equation is a `<span>` (see MathBody.tsx's own doc
    // comment on why neither kind of equation marker is ever a real block
    // element), so this has to be checked *before* the generic "walk a
    // div/p's own children" branch below would otherwise treat it as one —
    // emitted as its own standalone `$$...$$` block, same convention
    // Pandoc/GitHub/Obsidian all already use for Markdown display math.
    if (tag === 'span' && el.classList.contains('math-block')) {
      flush()
      blocks.push(`$$\n${el.getAttribute('data-latex') ?? ''}\n$$`)
      return
    }
    // The toolbar's own "Bulleted list"/"Numbered list" buttons (and the
    // `- `/`1. ` editor shortcuts in `autoListify`) both go through
    // `execCommand('insert(Un)orderedList')`, which produces real
    // `<ul>`/`<ol>`/`<li>` elements — checked before the div/p branch
    // below for the same reason the math-block one above is, so a list
    // never gets misread as a plain paragraph and has its items silently
    // run together with no bullets or numbers (confirmed: that's exactly
    // what happened before this check existed, since the generic `default`
    // case at the bottom just recurses into any unrecognized element's
    // inline content).
    if (tag === 'ul' || tag === 'ol') {
      flush()
      blocks.push(listToMarkdown(el, fnCtx, 0))
      return
    }
    if (tag === 'div' || tag === 'p') {
      flush()
      Array.from(el.childNodes).forEach(walk)
      flush()
      return
    }
    if (tag === 'br') {
      current += '\n'
      return
    }
    current += inlineHtmlToMarkdown(el, fnCtx)
  }
  Array.from(doc.body.childNodes).forEach(walk)
  flush()
  return blocks
}

/** `<ul>`/`<ol>` -> one `- `/`1. ` line per `<li>`, recursing into a nested list right under its own parent item at one deeper indent (CommonMark's own two-space-per-level convention) — the editor itself has no indent/outdent gesture to ever actually produce one, but pasted content can, and a nested list silently flattened into its parent's level reads as structurally wrong rather than just "not indented." */
function listToMarkdown(listEl: HTMLElement, fnCtx: MarkdownFootnoteCtx, depth: number): string {
  const ordered = listEl.tagName.toLowerCase() === 'ol'
  const indent = '  '.repeat(depth)
  const lines: string[] = []
  let n = 1
  for (const li of Array.from(listEl.children)) {
    if (li.tagName.toLowerCase() !== 'li') continue
    const nested: HTMLElement[] = []
    const inlineParts: string[] = []
    for (const child of Array.from(li.childNodes)) {
      const childTag = child.nodeType === Node.ELEMENT_NODE ? (child as HTMLElement).tagName.toLowerCase() : ''
      if (childTag === 'ul' || childTag === 'ol') nested.push(child as HTMLElement)
      else inlineParts.push(inlineHtmlToMarkdown(child, fnCtx))
    }
    const marker = ordered ? `${n++}.` : '-'
    lines.push(`${indent}${marker} ${inlineParts.join('').trim()}`)
    for (const nestedList of nested) lines.push(listToMarkdown(nestedList, fnCtx, depth + 1))
  }
  return lines.join('\n')
}

export function essayToMarkdown(essay: Essay, nodeMap: Map<string, EssayNode>, opts: { citationOptions?: PrintCitationOptions } = {}): string {
  const lines: string[] = [`# ${essay.title}`, '']
  const fnCtx: MarkdownFootnoteCtx = { footnotesById: new Map(), defs: [], counter: { next: 1 }, citationOptions: opts.citationOptions }
  function renderNode(node: EssayNode, depth: number) {
    if (depth > 0) {
      const level = '#'.repeat(Math.min(depth + 1, 6))
      lines.push(`${level} ${node.title || 'Untitled section'}`, '')
    }
    for (const footnote of nodeFootnotes(node)) fnCtx.footnotesById.set(footnote.id, footnote.content)
    for (const seg of parseSegments(node.draftContent)) {
      if (seg.kind === 'text') {
        for (const block of htmlToMarkdownBlocks(seg.html, fnCtx)) lines.push(block, '')
      } else if (seg.kind === 'child') {
        const child = nodeMap.get(seg.childId)
        if (child) renderNode(child, depth + 1)
      }
      // Comments (inline or margin) are commentary, not document text — never exported.
    }
  }
  const root = nodeMap.get(essay.rootNodeId)
  if (root) renderNode(root, 0)
  if (fnCtx.defs.length > 0) lines.push('---', '', ...fnCtx.defs.flatMap((d) => [d, '']))
  return lines
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim() + '\n'
}

// ---- Markdown (PM doc -> text) — Stage B5's own counterpart, ported from
// the standalone prototype (`pm-editor/src/export.ts`) — walks a migrated
// essay's real `Essay.doc` directly instead of parsing `draftContent` HTML
// strings via `DOMParser`. Produces the exact same Markdown shape
// `essayToMarkdown` above does (same heading levels, same `[^fn<n>]`/
// `[^fnc<n>]` footnote-label convention, same `sup.print-footnote-ref`/
// `print-citation-footnote-ref` markup), so everything below this —
// `markdownToHtml`, the bibliography formatters, `addPrintChrome`, all of
// it — needs no changes at all to serve either document model. ----------

/** Same shape as `PrintCitationOptions` above, minus `sources` — `pmEssayToMarkdown`/`pmEssayToLatex` already take `sources` as their own argument (every citation needs live source lookup, not just the print-styled path), so there's no reason to nest it one level deeper here the way the old, DOM-attribute-reading path's `PrintCitationOptions` needed to. */
export interface PmPrintCitationOptions {
  style: PrintCitationStyle
  placement: PrintCitationPlacement
  orderedSourceIds: string[]
  bibliographyStyle?: BibliographyStyle
}

interface PmMarkdownFootnoteCtx {
  defs: string[]
  counter: { next: number }
  sources: Map<string, Source>
  citationOptions?: PmPrintCitationOptions
  /** Same as `MarkdownFootnoteCtx.insideFootnote` — set by `footnoteMarkdownPm` while walking a real footnote's own content. */
  insideFootnote?: boolean
}

/** The PM-doc equivalent of `renderPrintCitation` above — same logic, applied fresh against `node.attrs` instead of a DOM element's `data-*` attributes, including the same `insideFootnote` override. */
function renderPrintCitationPm(node: PMNode, source: Source, fnCtx: PmMarkdownFootnoteCtx): string {
  const opts = fnCtx.citationOptions!
  const note: string | undefined = node.attrs.note ?? undefined
  if (opts.placement === 'footnote' && !fnCtx.insideFootnote) {
    const label = `fnc${fnCtx.counter.next++}`
    const body = formatFootnoteCitation(source.bibtex, note)
    fnCtx.defs.push(`[^${label}]: ${body}`)
    return `[^${label}]`
  }
  const refNumber = opts.orderedSourceIds.indexOf(source.id) + 1
  if (opts.style === 'numbered') return printCitationSpan(mdEscapeText(note ? `[${refNumber}, ${note}]` : `[${refNumber}]`))
  const rendered = opts.style === 'author-title' ? citationLabelAuthorTitle(source.bibtex, note) : citationLabel(source.bibtex, note)
  return printCitationSpan(mdEscapeText(rendered))
}

/** A `citation` node's markdown — fresh from `fnCtx.sources` every time, never a cached label (see `pmSchema.ts`'s own doc comment on `citation`). With no `citationOptions` (the plain .md export path), this always renders a fresh "(Author, Year)" label — there's no baked-in chip text to fall back to the way the old model's own chips had, a deliberate, understood difference, not an oversight. */
function citationMarkdownPm(node: PMNode, fnCtx: PmMarkdownFootnoteCtx): string {
  const source = fnCtx.sources.get(node.attrs.sourceId)
  if (!fnCtx.citationOptions) {
    return source ? mdEscapeText(citationLabel(source.bibtex, node.attrs.note ?? undefined)) : mdEscapeText(`(unknown source: ${node.attrs.sourceId})`)
  }
  if (!source) return printCitationSpan(mdEscapeText(`(unknown source: ${node.attrs.sourceId})`))
  return renderPrintCitationPm(node, source, fnCtx)
}

/** A `footnote` node's markdown — its content is real, already-parsed PM inline content (see `pmSchema.ts`'s own doc comment), so unlike `renderMarkdownFootnoteRef` above there's no separate `footnotesById` lookup or `DOMParser` re-parse needed: just walk it the same way any other inline content gets walked. */
function footnoteMarkdownPm(node: PMNode, fnCtx: PmMarkdownFootnoteCtx): string {
  const label = `fn${fnCtx.counter.next++}`
  const innerCtx: PmMarkdownFootnoteCtx = { ...fnCtx, insideFootnote: true }
  const contentMd = inlineContentToMarkdownPm(node, innerCtx).replace(/\s+/g, ' ').trim()
  fnCtx.defs.push(`[^${label}]: ${contentMd}`)
  return `[^${label}]`
}

/** One inline leaf's own markdown — a text run (escaped, with its marks applied) or one of the inline atom/content node types. `quote_inline`/`source_link` marks render as plain text for now — the same scope cut the prototype this was ported from already made (neither is wired to a toolbar command producing styled Markdown output yet). */
function inlineLeafToMarkdownPm(node: PMNode, fnCtx: PmMarkdownFootnoteCtx): string {
  if (node.isText) {
    let text = mdEscapeText(node.text ?? '')
    const linkMark = node.marks.find((m) => m.type.name === 'link')
    if (node.marks.some((m) => m.type.name === 'underline')) text = `<u>${text}</u>`
    if (node.marks.some((m) => m.type.name === 'em')) text = `*${text}*`
    if (node.marks.some((m) => m.type.name === 'strong')) text = `**${text}**`
    if (linkMark) text = `[${text}](${linkMark.attrs.href})`
    return text
  }
  switch (node.type.name) {
    case 'citation':
      return citationMarkdownPm(node, fnCtx)
    case 'footnote':
      return footnoteMarkdownPm(node, fnCtx)
    case 'math_inline':
      return `$${node.attrs.latex}$`
    case 'hard_break':
      return '  \n'
    // `comment_thread` (pmSchema.ts) — a comment's own body, real
    // document content, but never meant for an export render; falls
    // through to the `default` case below, same as it would for any
    // other node type this walker doesn't know about.
    default:
      return ''
  }
}

function inlineContentToMarkdownPm(parent: PMNode, fnCtx: PmMarkdownFootnoteCtx): string {
  let out = ''
  parent.forEach((child) => {
    out += inlineLeafToMarkdownPm(child, fnCtx)
  })
  return out
}

/** `bullet_list`/`ordered_list` -> one `- `/`N. ` line per `list_item`, recursing into a nested list right under its own parent item at one deeper indent — same convention as `listToMarkdown` above. */
function listToMarkdownPm(listNode: PMNode, fnCtx: PmMarkdownFootnoteCtx, depth: number): string {
  const ordered = listNode.type.name === 'ordered_list'
  const indent = '  '.repeat(depth)
  const lines: string[] = []
  let n = 1
  listNode.forEach((listItem) => {
    const nested: PMNode[] = []
    const inlineParts: string[] = []
    listItem.forEach((child) => {
      if (child.type.name === 'bullet_list' || child.type.name === 'ordered_list') nested.push(child)
      else inlineParts.push(blockToMarkdownPm(child, fnCtx))
    })
    const marker = ordered ? `${n++}.` : '-'
    lines.push(`${indent}${marker} ${inlineParts.join(' ').trim()}`)
    for (const nestedList of nested) lines.push(listToMarkdownPm(nestedList, fnCtx, depth + 1))
  })
  return lines.join('\n')
}

/** One block node's own markdown — a paragraph, blockquote, list, or display-math block. */
function blockToMarkdownPm(node: PMNode, fnCtx: PmMarkdownFootnoteCtx): string {
  switch (node.type.name) {
    case 'paragraph':
      return inlineContentToMarkdownPm(node, fnCtx)
    case 'blockquote': {
      // Each child is its own block (a plain paragraph, or — now that
      // the schema allows it — a list typed via the "- "/"1. " shortcuts
      // right inside the quote), recursed through this same function
      // rather than assumed to always be a single-line paragraph; a
      // list's own markdown is already multi-line, so every one of
      // *those* lines needs the leading `> ` too, not just one per child.
      const blocks: string[] = []
      node.forEach((child) => blocks.push(blockToMarkdownPm(child, fnCtx)))
      return blocks.map((block) => block.split('\n').map((l) => `> ${l}`).join('\n')).join('\n> \n')
    }
    case 'bullet_list':
    case 'ordered_list':
      return listToMarkdownPm(node, fnCtx, 0)
    case 'math_block':
      return `$$\n${node.attrs.latex}\n$$`
    case 'table':
      return tableToMarkdownPm(node, fnCtx)
    default:
      return ''
  }
}

/**
 * `table` -> a GFM-style pipe table — every row rendered the same way
 * regardless of whether its own cells are `table_cell` or `table_header`
 * (`pmSchema.ts`'s own `tableNodes()` call): this app's own `insertTable`
 * (`pmCommands.ts`) never creates a `table_header` row at all (no "promote
 * to header" toolbar action exists yet — see that function's own doc
 * comment), so treating the *first* row as the header, unconditionally,
 * is both the one real GFM syntax requires (a pipe table always needs
 * exactly one header row, with its own `| --- |` separator right beneath)
 * and — since a table's first row is, in the overwhelming majority of real
 * tables, already a logical header whether or not it was ever explicitly
 * marked as one — a reasonable rendering even on the rare table where it
 * isn't. `markdownToHtml`'s own matching table parser round-trips this
 * exact shape back (always `<thead>` for line one, always `<tbody>` for
 * the rest), so nothing downstream needs to know the difference either.
 *
 * A cell's own content can be more than one block, or a block this format
 * has no multi-line representation for at all inside a single pipe-table
 * row (a nested list, blockquote, or table — this schema's own
 * `cellContent` allows every one of those, for real WYSIWYG editing) —
 * flattened here into that one row's own single line: each child block
 * still gets its own `blockToMarkdownPm` rendering (so inline formatting,
 * citations, footnotes, nested tables' own cells, etc. all still render
 * correctly as text), but multiple blocks/any internal line breaks are
 * joined with a plain space rather than kept as real structure, and a
 * literal `|` is backslash-escaped (`splitMarkdownTableRow`'s own matching
 * unescape, `markdownToHtml`) so it can never be misread as another
 * column boundary. A deliberate, understood degradation on export only —
 * the live document itself (`Slideshow.doc`/`Essay.doc`) keeps the real,
 * fully nested structure regardless of what this renders it down to.
 * `colspan`/`rowspan` (prosemirror-tables' own cell attrs) are likewise
 * not representable in plain pipe-table syntax at all and are silently
 * ignored here — acceptable since nothing in this app's own toolbar ever
 * creates a cell with either set to anything but 1 in the first place
 * (`insertTable`); a pasted table that did would still export, just with
 * each of its cells as its own separate column, visually unmerged.
 */
function tableToMarkdownPm(table: PMNode, fnCtx: PmMarkdownFootnoteCtx): string {
  const rows: string[][] = []
  table.forEach((row) => {
    const cells: string[] = []
    row.forEach((cell) => {
      const blocks: string[] = []
      cell.forEach((child) => blocks.push(blockToMarkdownPm(child, fnCtx)))
      cells.push(
        blocks
          .join(' ')
          .replace(/\s*\n+\s*/g, ' ')
          .replace(/\|/g, '\\|')
          .trim(),
      )
    })
    rows.push(cells)
  })
  if (rows.length === 0) return ''
  const colCount = Math.max(...rows.map((r) => r.length))
  const padded = rows.map((r) => [...r, ...Array(Math.max(0, colCount - r.length)).fill('')])
  const lines = [`| ${padded[0].join(' | ')} |`, `| ${Array(colCount).fill('---').join(' | ')} |`, ...padded.slice(1).map((r) => `| ${r.join(' | ')} |`)]
  return lines.join('\n')
}

/** The PM-doc equivalent of `essayToMarkdown` above — see this section's own doc comment for why the output shape has to match exactly. `title` is `Essay.title` (kept as separate essay metadata, same as always); `doc`'s own root `section` is walked at depth 0 (its own `section_title` text is never rendered — same as the old root `EssayNode.title` never was), every nested `section` one level deeper. */
export function pmEssayToMarkdown(title: string, doc: PMNode, sources: Map<string, Source>, opts: { citationOptions?: PmPrintCitationOptions } = {}): string {
  const lines: string[] = [`# ${title}`, '']
  const fnCtx: PmMarkdownFootnoteCtx = { defs: [], counter: { next: 1 }, sources, citationOptions: opts.citationOptions }
  function renderSection(section: PMNode, depth: number) {
    if (depth > 0) {
      const level = '#'.repeat(Math.min(depth + 1, 6))
      lines.push(`${level} ${section.firstChild?.textContent || 'Untitled section'}`, '')
    }
    section.forEach((child, _offset, index) => {
      if (index === 0) return // section_title — handled above, or (depth 0) deliberately not rendered at all
      if (child.type.name === 'section') {
        renderSection(child, depth + 1)
      } else {
        const block = blockToMarkdownPm(child, fnCtx)
        if (block) lines.push(block, '')
      }
    })
  }
  renderSection(doc.firstChild!, 0)
  if (fnCtx.defs.length > 0) lines.push('---', '', ...fnCtx.defs.flatMap((d) => [d, '']))
  return (
    lines
      .join('\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim() + '\n'
  )
}

/** Every source a migrated essay actually cites — the PM-doc equivalent of `citedSources`/`collectUsedSourceIds` below, which walk `EssayNode.draftContent` HTML strings via `DOMParser`; `doc.descendants()` does the same job directly against the real document model. Same sort (by first author/title) for the same stable, conventional reading order — `ExportDialog.tsx` relies on this to derive the same `orderedSourceIds` a `'numbered'` `PrintCitationStyle` needs. */
export function pmCitedSources(doc: PMNode, sources: Map<string, Source>): Source[] {
  const ids = new Set<string>()
  doc.descendants((node) => {
    if (node.type.name === 'citation') ids.add(node.attrs.sourceId)
  })
  return Array.from(ids)
    .map((id) => sources.get(id))
    .filter((s): s is Source => !!s)
    .sort((a, b) => (a.bibtex.fields.author || a.bibtex.fields.title || a.bibtex.key).localeCompare(b.bibtex.fields.author || b.bibtex.fields.title || b.bibtex.key))
}

/** The `cited` list a `'numbered'` `PrintCitationStyle`'s own References list needs is already computed by `pmReferencesMarkdown`/`pmReferencesHtml` below via `pmCitedSources` — this just exposes the same thing `referencesMarkdown`/`referencesHtml` above build internally from `cited`, factored out so both the old and new document models share one implementation instead of two copies of the same list-rendering logic. */
function referencesMarkdownFromCited(cited: Source[], style: BibliographyStyle, opts: TrailingFieldsOptions): string {
  if (cited.length === 0) return ''
  const items = cited.map((s) => `- ${renderBibliographyEntry(s.bibtex, style, opts)}`)
  return `\n\n## References\n\n${items.join('\n')}\n`
}

function referencesHtmlFromCited(cited: Source[], style: BibliographyStyle, numbered: boolean, opts: TrailingFieldsOptions): string {
  if (cited.length === 0) return ''
  const items = cited.map((s) => `<li>${inlineMarkdownToHtml(renderBibliographyEntry(s.bibtex, style, opts))}</li>`)
  const tag = numbered ? 'ol' : 'ul'
  return `<h2 class="print-references-heading">References</h2><${tag} class="print-references-list">${items.join('')}</${tag}>`
}

/** The PM-doc equivalent of `referencesMarkdown` above. */
export function pmReferencesMarkdown(doc: PMNode, sources: Map<string, Source>, style: BibliographyStyle = 'plain', opts: TrailingFieldsOptions = {}): string {
  return referencesMarkdownFromCited(pmCitedSources(doc, sources), style, opts)
}

/** The PM-doc equivalent of `referencesHtml` above. */
export function pmReferencesHtml(doc: PMNode, sources: Map<string, Source>, style: BibliographyStyle = 'plain', numbered: boolean = false, opts: TrailingFieldsOptions = {}): string {
  return referencesHtmlFromCited(pmCitedSources(doc, sources), style, numbered, opts)
}

// ---- Markdown -> printable HTML (for "export to PDF") ----------------

export function inlineMarkdownToHtml(text: string): string {
  // `<u>...</u>` is inlineHtmlToMarkdown's own raw-HTML passthrough for
  // underline (Markdown has no native syntax for it) — pulled out and
  // recursively re-rendered (so bold/italic/etc. can still nest inside an
  // underlined run) into its own placeholder *first*, before anything else
  // below gets a chance to either escape its angle brackets into literal
  // text or have its own regexes reach across the tag boundary.
  const underlineSpans: string[] = []
  const withoutUnderline = text.replace(/<u>([\s\S]*?)<\/u>/g, (_, inner: string) => {
    underlineSpans.push(`<u>${inlineMarkdownToHtml(inner)}</u>`)
    return `\u0001${underlineSpans.length - 1}\u0001`
  })

  // Same passthrough trick, same reason, for `<cite class="print-citation">`
  // — see `printCitationSpan`'s own doc comment on why an inline-placed
  // citation needs a real, locatable element at all.
  const citationSpans: string[] = []
  const withoutCitations = withoutUnderline.replace(/<cite class="print-citation">([\s\S]*?)<\/cite>/g, (_, inner: string) => {
    citationSpans.push(`<cite class="print-citation">${inlineMarkdownToHtml(inner)}</cite>`)
    return `\u0003${citationSpans.length - 1}\u0003`
  })

  // mdEscapeText() backslash-escapes literal *, _, $, [, ], \ so a stray
  // character in ordinary typed text can't be mistaken for real markdown
  // syntax — but the naive bold/italic/link patterns below don't know
  // that, and would happily match a "*" they find sitting right after a
  // backslash. So pull every escaped character out into a placeholder
  // *before* running those patterns, and put the literal character back
  // afterward, once nothing can misread it. The placeholder itself is a
  // private-use control character (`\u0002`, never typed text, never
  // produced by escapeHtml below) wrapping the index — not plain digits
  // between spaces, which a real, adjacent number in the escaped text
  // (a numbered citation's own bracket index, a page number in its
  // note — "[1, p. 5]" escapes to "\[1, p. 5\]") can collide with: "
  // 5 " inside that text reads exactly like a placeholder of its own,
  // confirmed live as a real bug (a stray "undefined" in exactly that
  // citation's rendering) before this switched to an unambiguous
  // delimiter, the same one `mathSpans`/`underlineSpans` below already
  // use for the identical reason.
  const escaped: string[] = []
  const withPlaceholders = withoutCitations.replace(/\\([*_$[\]\\])/g, (_, ch: string) => {
    escaped.push(ch)
    return `\u0002${escaped.length - 1}\u0002`
  })

  // Same placeholder trick, for the exact same reason, one pass earlier:
  // an equation's own raw LaTeX source routinely contains *, _, [, ], or \
  // characters of its own that would otherwise be misread as real
  // Markdown syntax by the patterns below — rendered via KaTeX immediately
  // (real, final HTML — `renderMathHtml` never needs a second pass) and
  // substituted back in at the very end, after `escapeHtml` runs, so its
  // own `<span>` markup survives instead of becoming literal text.
  const mathSpans: string[] = []
  const withMathPlaceholders = withPlaceholders.replace(/\$([^$\n]+)\$/g, (_, latex: string) => {
    mathSpans.push(renderMathHtml(latex, false))
    return `\u0000${mathSpans.length - 1}\u0000`
  })

  return escapeHtml(withMathPlaceholders)
    .replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>')
    .replace(/\*(.+?)\*/g, '<em>$1</em>')
    .replace(/\[(.+?)\]\((.+?)\)/g, '<a href="$2" target="_blank" rel="noopener">$1</a>')
    .replace(/\[\^([^\]]+)\]/g, (_, label: string) => {
      const citationClass = /^fnc\d+$/.test(label) ? ' print-citation-footnote-ref' : ''
      return `<sup class="print-footnote-ref${citationClass}"><a href="#fn-${label}">${footnoteDisplayNumber(label)}</a></sup>`
    })
    .replace(/\u0002(\d+)\u0002/g, (_, i: string) => escaped[Number(i)])
    .replace(/\u0000(\d+)\u0000/g, (_, i: string) => mathSpans[Number(i)])
    .replace(/\u0001(\d+)\u0001/g, (_, i: string) => underlineSpans[Number(i)])
    .replace(/\u0003(\d+)\u0003/g, (_, i: string) => citationSpans[Number(i)])
}

/** essayToMarkdown()'s own footnote labels are always `fn<n>` for a real footnote or `fnc<n>` for a footnote-placed citation (see `renderPrintCitation`) — pull the number back out for display either way, so a footnote reads as a plain "1" rather than the internal label text; anything else (a hand-written .md file using its own label scheme) just shows the raw label instead of guessing. */
function footnoteDisplayNumber(label: string): string {
  const m = /^fnc?(\d+)$/.exec(label)
  return m ? m[1] : label
}

/**
 * Splits one GFM-style pipe-table row (`blockToMarkdownPm`'s own `'table'`
 * case, below) back into its own cells — a backslash-escaped pipe (`\|`,
 * that same case's own escaping of a literal `|` inside cell text, since
 * the bare character would otherwise read as another column boundary)
 * unescapes back to a literal `|`; anything else at the top level splits.
 * Leading/trailing `|`s (both the opening and closing column, by this
 * app's own convention — see that same case) are stripped first.
 */
function splitMarkdownTableRow(line: string): string[] {
  const trimmed = line.trim().replace(/^\|/, '').replace(/\|$/, '')
  const cells: string[] = []
  let current = ''
  for (let i = 0; i < trimmed.length; i++) {
    if (trimmed[i] === '\\' && trimmed[i + 1] === '|') {
      current += '|'
      i++
    } else if (trimmed[i] === '|') {
      cells.push(current.trim())
      current = ''
    } else {
      current += trimmed[i]
    }
  }
  cells.push(current.trim())
  return cells
}

/** The `| --- | --- |`-shaped row `blockToMarkdownPm`'s own `'table'` case always emits right after the header row — meaningless on its own once parsed, just the GFM syntax a real header row needs beneath it. */
function isMarkdownTableSeparatorRow(line: string): boolean {
  return splitMarkdownTableRow(line).every((cell) => /^:?-{3,}:?$/.test(cell))
}

/** A pipe-table row candidate — not a *guaranteed* one (a non-table paragraph that happens to start and end with `|` would also match, same ambiguity real GFM parsers accept), same "good enough to round-trip this app's own output" scope the rest of this function already keeps to. */
function looksLikeMarkdownTableRow(line: string): boolean {
  const t = line.trim()
  return t.startsWith('|') && t.endsWith('|') && t.length > 1
}

/** A small, deliberately narrow Markdown->HTML renderer — just enough to round-trip what essayToMarkdown() itself produces, for the "render the Markdown, then print it" PDF path. Not a general Markdown parser. */
export function markdownToHtml(md: string): string {
  const out: string[] = []
  const footnoteDefs: string[] = []
  let paragraph: string[] = []
  // Non-null while inside a `$$` ... `$$` display-math block — collects
  // its raw LaTeX lines until the closing `$$`, same two-states-per-line
  // shape the rest of this loop already uses for everything else.
  let mathBlockLines: string[] | null = null
  // Mirrors `listToMarkdown`'s own output on the way back: one entry per
  // currently-open `<ul>`/`<ol>`, indent-deepest last, so a line can close
  // exactly the levels it's stepping back out of (or none, to keep adding
  // to the list already open at its own depth) before anything new gets
  // pushed to `out`.
  let listStack: { tag: 'ul' | 'ol'; indent: number }[] = []
  const closeListsTo = (indent: number) => {
    while (listStack.length && listStack[listStack.length - 1].indent > indent) out.push(`</${listStack.pop()!.tag}>`)
  }
  const flush = () => {
    if (paragraph.length) {
      out.push(`<p>${inlineMarkdownToHtml(paragraph.join(' '))}</p>`)
      paragraph = []
    }
  }
  // `blockToMarkdownPm`'s own `'table'` case's output, one pipe-table row
  // per line, held here until a non-table-row line ends it (same "collect
  // raw lines, render them all at once" shape `mathBlockLines` already
  // uses, just closed implicitly by whatever line *doesn't* match, rather
  // than an explicit closing marker like `$$`). The first line is always
  // the header row, the second always that header's own `| --- | --- |`
  // separator (both unconditionally true of anything this app's own
  // exporter ever produces); every table always has the one, and ends
  // with the other skipped on the way into `<thead>`/`<tbody>`.
  let tableLines: string[] = []
  const flushTable = () => {
    if (tableLines.length === 0) return
    const headerCells = splitMarkdownTableRow(tableLines[0])
    const bodyLines = tableLines.slice(1).filter((l) => !isMarkdownTableSeparatorRow(l))
    const thead = `<tr>${headerCells.map((c) => `<th>${inlineMarkdownToHtml(c)}</th>`).join('')}</tr>`
    const tbody = bodyLines.map((l) => `<tr>${splitMarkdownTableRow(l).map((c) => `<td>${inlineMarkdownToHtml(c)}</td>`).join('')}</tr>`).join('')
    out.push(`<table><thead>${thead}</thead><tbody>${tbody}</tbody></table>`)
    tableLines = []
  }
  // Every other block type ends whatever list/table was open, same as a
  // blank line does in real Markdown — `flush()` alone only ever deals
  // with an in-progress paragraph, so every branch below but the list/
  // table ones themselves calls this instead.
  const endBlock = () => {
    flush()
    closeListsTo(-1)
    flushTable()
  }
  for (const line of md.split('\n')) {
    if (mathBlockLines !== null) {
      if (line.trim() === '$$') {
        out.push(renderMathHtml(mathBlockLines.join('\n'), true))
        mathBlockLines = null
      } else {
        mathBlockLines.push(line)
      }
      continue
    }
    if (looksLikeMarkdownTableRow(line)) {
      flush()
      tableLines.push(line)
      continue
    }
    // The first line that isn't itself a table row ends whatever table was
    // open — same "nothing but a real closing marker keeps a `$$` block
    // open, anything else at all ends a list/table" asymmetry `mathBlockLines`
    // doesn't share with these.
    flushTable()
    if (line.trim() === '$$') {
      endBlock()
      mathBlockLines = []
      continue
    }
    const footnoteDef = line.match(/^\[\^([^\]]+)\]:\s*(.*)$/)
    if (footnoteDef) {
      endBlock()
      footnoteDefs.push(`<li id="fn-${footnoteDef[1]}">${inlineMarkdownToHtml(footnoteDef[2])}</li>`)
      continue
    }
    const heading = line.match(/^(#{1,6})\s+(.*)$/)
    if (heading) {
      endBlock()
      const level = heading[1].length
      out.push(`<h${level}>${inlineMarkdownToHtml(heading[2])}</h${level}>`)
      continue
    }
    if (/^>\s?/.test(line)) {
      endBlock()
      out.push(`<blockquote>${inlineMarkdownToHtml(line.replace(/^>\s?/, ''))}</blockquote>`)
      continue
    }
    if (line.trim() === '---') {
      // essayToMarkdown()'s own separator right before its footnote
      // definitions — meaningless as a paragraph on its own; the <hr>
      // below already marks that transition visually once footnoteDefs
      // actually has anything in it.
      endBlock()
      continue
    }
    // `listToMarkdown`'s own output, one line per `<li>` — `- ` for an
    // unordered list, `<number>. ` for an ordered one, indented two
    // spaces per nesting level. The list stays open (no `endBlock()`)
    // across consecutive list lines, even ones that step back out to a
    // shallower level, since that's still the *same* list picking back up
    // — only something that isn't a list line at all, or a blank line,
    // actually ends it.
    const listItem = line.match(/^(\s*)(-|\d+\.)\s+(.*)$/)
    if (listItem) {
      flush()
      const indent = Math.round(listItem[1].length / 2)
      const tag = listItem[2] === '-' ? 'ul' : 'ol'
      closeListsTo(indent)
      const top = listStack[listStack.length - 1]
      if (!top || top.indent < indent || top.tag !== tag) {
        if (top && top.indent === indent) out.push(`</${listStack.pop()!.tag}>`)
        out.push(`<${tag}>`)
        listStack.push({ tag, indent })
      }
      out.push(`<li>${inlineMarkdownToHtml(listItem[3])}</li>`)
      continue
    }
    if (line.trim() === '') {
      endBlock()
      continue
    }
    paragraph.push(line.trim())
  }
  // An unterminated `$$` block (shouldn't happen from essayToMarkdown's
  // own output, which always closes what it opens, but this is also the
  // path a hand-edited .md file could reach) still renders rather than
  // silently dropping whatever text it held.
  if (mathBlockLines !== null) out.push(renderMathHtml(mathBlockLines.join('\n'), true))
  endBlock()
  if (footnoteDefs.length > 0) out.push('<hr>', `<ol class="print-footnotes">${footnoteDefs.join('')}</ol>`)
  return out.join('\n')
}

/**
 * Post-processes `markdownToHtml`'s own output for the print/PDF export
 * view with the two bits of structure that don't survive the Markdown
 * round-trip: section numbering (the same N.M scheme the editor already
 * suggests for a brand-new section's placeholder title — see
 * `treeNumbering.ts`) and a horizontal rule under the title and under
 * each root-level section.
 *
 * Walks the rendered heading levels directly rather than the node tree
 * (no `nodeMap` needed here): `essayToMarkdown`'s own `renderNode` always
 * emits exactly one heading per node, one level deeper per level of
 * nesting, in document order — so `<h1>` is always the essay's own title,
 * `<h2>` always a root-level section, `<h3>` always a child of one, and so
 * on, the same correspondence `sectionCmd` below relies on for the LaTeX
 * export. A node's title is always plain text (see `EssayNode.title`),
 * never rich HTML, so prepending the number as a plain string is safe —
 * nothing here needs to parse or preserve inline markup.
 *
 * Both rules land the same way relative to their own heading — right
 * after it, same as the title's own — rather than the section one
 * sitting at the *bottom* of all that section's content (including its
 * own subsections): it reads as underlining the heading, the same role
 * the title's thick rule plays for the title above it, not as a divider
 * between one section's content and the next.
 *
 * An abstract (see `isAbstractTitle` in `treeNumbering.ts`) — always the
 * very first `<h2>`, if it's there at all, the same structural spot
 * `pathOf` already special-cases — gets no number and no rule of its
 * own; `renderAbstractSection` below folds it into a run-in "Abstract."
 * lead instead, the same exception `pathOf` makes for it when numbering
 * every *other* root-level section.
 */
export function addPrintChrome(bodyHtml: string): string {
  const doc = new DOMParser().parseFromString(bodyHtml, 'text/html')
  const hr = (className: string) => {
    const el = doc.createElement('hr')
    el.className = className
    return el
  }
  const headings = Array.from(doc.body.querySelectorAll('h1, h2, h3, h4, h5, h6'))
  const counters: number[] = []
  let seenH2 = false
  let abstractHeading: Element | null = null
  for (const heading of headings) {
    const level = Number(heading.tagName[1])
    if (level === 1) {
      heading.after(hr('print-title-rule'))
      continue
    }
    if (level === 2) {
      if (!seenH2 && isAbstractTitle(heading.textContent ?? undefined)) {
        seenH2 = true
        abstractHeading = heading
        continue
      }
      seenH2 = true
    }
    const depth = level - 1 // h2 -> root-level section (depth 1), h3 -> its child (depth 2), ...
    counters[depth - 1] = (counters[depth - 1] ?? 0) + 1
    counters.length = depth // drop any deeper counters left over from a previous sibling's own subsections
    heading.prepend(`${counters.join('.')} `)
    if (level === 2) heading.after(hr('print-section-rule'))
  }
  if (abstractHeading) renderAbstractSection(doc, abstractHeading)
  return doc.body.innerHTML
}

/**
 * Inserts an author-name line directly beneath the title — right after
 * the `<h1>`, before the title's own rule (`addPrintChrome`'s
 * `.print-title-rule`, already its very next sibling by the time this
 * runs) — for every print mode but Substack; `ExportDialog`'s own
 * `exportPdf`, the only caller, skips calling this at all for that mode.
 * A no-op if the body has no `<h1>` at all (shouldn't happen for a real
 * essay export, but degrades harmlessly rather than throwing).
 *
 * When `authorNote` is also given (`Essay.authorNote` — an essay's own
 * optional thanks/acknowledgements/disclosures text, see its own doc
 * comment; each line run through `inlineMarkdownToHtml` and rejoined with
 * `<br>` — literal Markdown text, not pre-escaped, so a `*bold*`/
 * `_italic_`/`[text](url)` the author typed by hand renders as such, the
 * same as any real footnote's own body, but — unlike a real footnote's
 * own rich-HTML body, which already carries real `<br>`/block structure
 * from its own contentEditable origin — a line break the author typed
 * into `AuthorNoteDialog`'s plain `<textarea>` is just a literal `\n` in
 * the stored string, which HTML would otherwise collapse into nothing),
 * the author line gets a footnote marker pointing to it, wired
 * into the exact same `sup.print-footnote-ref` + `<ol
 * class="print-footnotes">` shape `markdownToHtml` already produces for
 * every other footnote (creating that list from scratch, right at the
 * end of the body, if the essay happens to have no footnotes of its own
 * yet) — so it floats to the bottom of page one via
 * `floatPrintFootnotes`/Paged.js exactly like a real footnote, becoming
 * the document's own first one (every other footnote's own number shifts
 * down by one to make room, the same way adding any new footnote earlier
 * in a real document would). Must run after `addPrintChrome` (needs its
 * `<h1>`/title-rule already in place) and before `floatPrintFootnotes`
 * (needs the `<ol class="print-footnotes">` it adds a `<li>` to, or
 * creates, to still be a real element in the markup it hands back).
 *
 * `opts.affiliation`, when given, is appended to the same line after the
 * author's own name ("Jane Smith, Some University") — `ExportDialog.tsx`
 * resolves whether to pass one at all (the globally-configured
 * `lib/authorPreference.ts` value, or nothing) via its own per-export
 * "include affiliation" checkbox, so this function itself doesn't need
 * to know that setting exists at all; it just renders whatever string
 * it's handed, or nothing. `opts.venue`, when non-blank, adds its own
 * `.print-venue` line right after the author line and right before the
 * date — a conference/journal name (`Essay.venue`'s own doc comment),
 * absent entirely (not even a blank line) when there's none set. `opts.date`
 * adds a final `.print-date` line right beneath whichever of those two
 * ends up last — `attributionDateText` (`lib/renderDate.ts`) resolves a
 * specific picked date, or (when `opts.date` is absent — the essay's own
 * "no specific date chosen" state) today's date at render time, so this
 * line always renders whenever the author line does.
 */
export function addAuthorAttribution(bodyHtml: string, authorName: string, opts: { authorNote?: string; affiliation?: string; venue?: string; date?: string } = {}): string {
  const doc = new DOMParser().parseFromString(bodyHtml, 'text/html')
  const h1 = doc.body.querySelector('h1')
  if (!h1) return bodyHtml
  const p = doc.createElement('p')
  p.className = 'print-author'
  const affiliation = opts.affiliation?.trim()
  p.appendChild(doc.createTextNode(affiliation ? `${authorName}, ${affiliation}` : authorName))
  const note = opts.authorNote?.trim()
  if (note) {
    const sup = doc.createElement('sup')
    sup.className = 'print-footnote-ref'
    const a = doc.createElement('a')
    a.setAttribute('href', '#fn-authornote')
    a.textContent = '*'
    sup.appendChild(a)
    p.appendChild(sup)
    let list = doc.body.querySelector('ol.print-footnotes')
    if (!list) {
      doc.body.appendChild(doc.createElement('hr'))
      list = doc.createElement('ol')
      list.className = 'print-footnotes'
      doc.body.appendChild(list)
    }
    const li = doc.createElement('li')
    li.id = 'fn-authornote'
    li.innerHTML = note
      .split('\n')
      .map((line) => inlineMarkdownToHtml(line))
      .join('<br>')
    list.insertBefore(li, list.firstChild)
  }
  h1.after(p)
  let lastLine = p
  const venue = opts.venue?.trim()
  if (venue) {
    const venueP = doc.createElement('p')
    venueP.className = 'print-venue'
    venueP.appendChild(doc.createTextNode(venue))
    lastLine.after(venueP)
    lastLine = venueP
  }
  const dateP = doc.createElement('p')
  dateP.className = 'print-date'
  dateP.appendChild(doc.createTextNode(attributionDateText(opts.date)))
  lastLine.after(dateP)
  return doc.body.innerHTML
}

/**
 * Replaces `heading` and everything after it up to the next heading (its
 * own section's content) with a `.print-abstract`-wrapped block whose
 * lead is a bold "Abstract." run-in — folded into the start of the
 * section's own first paragraph when it has one, or standing alone if
 * the abstract has no body text yet — rather than `heading` itself,
 * which would otherwise render as a normal large `<h2>`. The wrapper
 * class is what `ExportDialog`'s own print CSS hooks the smaller
 * font/wider side margins onto.
 */
function renderAbstractSection(doc: Document, heading: Element): void {
  const content: Element[] = []
  for (let sib = heading.nextElementSibling; sib && !/^H[1-6]$/.test(sib.tagName); ) {
    const next = sib.nextElementSibling
    content.push(sib)
    sib = next
  }
  const firstPara = content.find((el) => el.tagName === 'P')
  const label = doc.createElement('strong')
  label.textContent = 'Abstract. '
  if (firstPara) {
    firstPara.prepend(label)
  } else {
    const p = doc.createElement('p')
    p.appendChild(label)
    content.unshift(p)
  }
  const wrapper = doc.createElement('div')
  wrapper.className = 'print-abstract'
  for (const el of content) wrapper.appendChild(el)
  heading.replaceWith(wrapper)
}

/**
 * "Mathlike" print mode's own subsection rendering (`ExportDialog`'s
 * `printMode === 'mathlike'`, and `docxExport.ts`'s own single docx
 * export) — every `<h3>` or deeper (root-level `<h2>`s are left alone;
 * those get their own centered-all-caps treatment elsewhere — the print
 * CSS itself for the PDF path, `docxExport.ts`'s own heading styles for
 * docx) becomes a bold run-in lead folded into its own first paragraph,
 * numbering and all (run *after* `addPrintChrome`, so `heading.textContent`
 * already carries the "2.1 " prefix it prepended), the same "Section N.M. "
 * + no paragraph break shape `amsart`'s own `\subsection` uses — rather
 * than a separate block heading sitting above a new paragraph. That
 * paragraph is marked `.mathlike-lead` (whether it already existed or was
 * created fresh here) so a reader (the print CSS's own first-line-indent
 * rule, `docxExport.ts`'s own indent check) can tell it apart from an
 * ordinary paragraph — `amsart`'s own `\subsection` suppresses the
 * following paragraph's first-line indent the same way a `\section`
 * itself does. Must run after `addPrintChrome` for the numbering to
 * already be in place; doesn't touch the abstract (never an `<h3>+`) or
 * anything `addPrintChrome` already folded away.
 */
export function applyMathlikeHeadings(bodyHtml: string): string {
  const doc = new DOMParser().parseFromString(bodyHtml, 'text/html')
  for (const heading of Array.from(doc.body.querySelectorAll('h3, h4, h5, h6'))) {
    const content: Element[] = []
    for (let sib = heading.nextElementSibling; sib && !/^H[1-6]$/.test(sib.tagName); ) {
      const next = sib.nextElementSibling
      content.push(sib)
      sib = next
    }
    const text = (heading.textContent ?? '').trim()
    const label = doc.createElement('strong')
    label.textContent = (text.endsWith('.') ? text : `${text}.`) + ' '
    const firstPara = content.find((el) => el.tagName === 'P')
    if (firstPara) {
      firstPara.prepend(label)
      firstPara.classList.add('mathlike-lead')
      heading.remove()
    } else {
      const p = doc.createElement('p')
      p.className = 'mathlike-lead'
      p.appendChild(label)
      heading.replaceWith(p)
    }
  }
  return doc.body.innerHTML
}

/**
 * Transforms `markdownToHtml()`'s own "collected at the end" footnote
 * shape — a `<sup class="print-footnote-ref">` marker inline plus a
 * trailing `<ol class="print-footnotes">` list — into Paged.js's
 * `float: footnote` shape instead: each footnote's body becomes an
 * inline `<span class="pagedjs-footnote" data-ref="…">` sitting right
 * where its marker used to be, which Paged.js's own Footnotes module
 * (wired up in `ExportDialog.tsx`'s print CSS) then floats down to the
 * bottom of whichever physical page it actually lands on, auto-numbering
 * its own marker/call via CSS counters — there's no number baked into
 * the HTML here at all, unlike the `<sup>` it replaces, since only
 * Paged.js's own layout pass can know which page a given footnote ends
 * up sharing with its neighbors, and so what its own page-local number
 * should read. `ExportDialog`'s `exportPdf` is the only caller — the
 * plain .md export's reference-style footnotes are untouched, since that
 * format has no real pages to float a footnote within.
 */
/**
 * Print/PDF export's own footnote-placement citations only (`ExportDialog`'s
 * `exportPdf`, the only caller, skips this entirely unless
 * `citationPlacement === 'footnote'`) — the conventional typesetting rule
 * that a footnote's own call number sits *after* a sentence's closing
 * punctuation, not before it: "a claim.¹" rather than "a claim¹." Moves a
 * citation's own footnote marker (`sup.print-citation-footnote-ref` — the
 * one subset of `sup.print-footnote-ref` `renderPrintCitation` tags this
 * way, via its `fnc<n>` label prefix; a real footnote the author placed by
 * hand is left exactly where it is, since there's no reliable way to tell
 * whether its position relative to a period was deliberate) — or a whole
 * run of consecutive ones (`.cite1.cite2.` "two citations for one claim")
 * — past an immediately-following sentence-ending period, when that
 * period (allowing for any whitespace sitting between the citation and
 * the period — in particular the `&nbsp;` `EssayWorkspace`'s own
 * `insertCitation` always leaves right after a freshly-inserted citation,
 * as a cursor landing spot — is followed by whitespace or sits at the
 * very end of its own text node (end of paragraph)) is a real sentence
 * boundary. That whitespace is discarded rather than kept before the
 * period (there should never be a gap between a word and its own
 * sentence's period, however it got there) — any real whitespace *after*
 * the period, separating it from the next sentence, is kept exactly as
 * it was. A period mid-sentence (followed by a letter, as in "e.g." or a
 * decimal) is left alone, since it isn't a sentence boundary at all.
 * Must run before `ensureCitationSpacing` below
 * — once this has moved the period to sit directly against the word
 * before it, that pass's own spacing rules (word character before a
 * marker → insert a space) correctly stop applying between the word and
 * the period, rather than leaving a stray space behind from when the
 * citation itself used to sit there.
 */
export function moveFootnoteCitationsPastPeriod(bodyHtml: string): string {
  const doc = new DOMParser().parseFromString(bodyHtml, 'text/html')
  const isCitationMarker = (n: ChildNode | null): n is Element => !!n && n.nodeType === Node.ELEMENT_NODE && (n as Element).matches('sup.print-citation-footnote-ref')
  const markers = Array.from(doc.body.querySelectorAll('sup.print-citation-footnote-ref'))
  for (const marker of markers) {
    if (isCitationMarker(marker.previousSibling)) continue // mid-run — handled when its run's own first marker is reached
    const run: Element[] = [marker]
    let cursor: ChildNode | null = marker.nextSibling
    while (isCitationMarker(cursor)) {
      run.push(cursor)
      cursor = cursor.nextSibling
    }
    if (!cursor || cursor.nodeType !== Node.TEXT_NODE) continue
    const text = cursor.textContent ?? ''
    const m = /^\s*\.(\s|$)/.exec(text)
    if (!m) continue
    run[0].before(doc.createTextNode('.'))
    cursor.textContent = text.slice(m[0].length - m[1].length)
  }
  return doc.body.innerHTML
}

/**
 * Print/PDF export only (see `ExportDialog`'s own `exportPdf`) — must run
 * before `floatPrintFootnotes` below, which consumes every
 * `sup.print-footnote-ref` this looks for. Guarantees at least one
 * whitespace character immediately before and after every rendered
 * citation: both the inline parenthetical/bracket kind (marked up as
 * `<cite class="print-citation">` purely as a locatable scaffold for this
 * pass — see `printCitationSpan`'s own doc comment) and the footnote-placed
 * kind, which shares the exact same `sup.print-footnote-ref` markup real
 * footnotes use (so a real footnote sitting right against another one, or
 * against a footnote-placed citation, gets the same treatment — there's no
 * reason a bare footnote should be allowed to glue itself to its neighbor
 * any more than a citation should).
 *
 * Only inserts a space when the character immediately on that side is a
 * letter/digit, or when it's another citation/footnote marker sitting
 * right up against this one with nothing between — never next to
 * whitespace that's already there (nothing is duplicated), never next to
 * punctuation ("separate (Smith, 2020)." keeps its period, not a space
 * shoved in before it), and never at the very start or end of a
 * paragraph (nothing to separate it from). Deliberately only looks at
 * immediate siblings, not across a block/paragraph boundary — a citation
 * at the edge of its own paragraph needs no padding against the
 * paragraph next to it.
 *
 * Finishes by unwrapping every `<cite class="print-citation">` back down
 * to its own plain text — it was only ever a scaffold for this pass, so
 * the final HTML reads exactly as it always did, just with the spacing
 * fixed up.
 */
export function ensureCitationSpacing(bodyHtml: string): string {
  const doc = new DOMParser().parseFromString(bodyHtml, 'text/html')
  const isMarker = (el: Element | null): boolean => !!el && (el.matches('cite.print-citation') || el.matches('sup.print-footnote-ref'))
  const WORD_CHAR = /[\p{L}\p{N}]/u

  function edgeChar(el: Element, direction: 'before' | 'after'): { char: string | null; marker: boolean } {
    let sib: ChildNode | null = direction === 'before' ? el.previousSibling : el.nextSibling
    while (sib) {
      if (sib.nodeType === Node.TEXT_NODE) {
        const text = sib.textContent ?? ''
        if (text.length > 0) return { char: direction === 'before' ? text[text.length - 1] : text[0], marker: false }
      } else if (sib.nodeType === Node.ELEMENT_NODE) {
        const sibEl = sib as Element
        if (isMarker(sibEl)) return { char: null, marker: true }
        const text = sibEl.textContent ?? ''
        if (text.length > 0) return { char: direction === 'before' ? text[text.length - 1] : text[0], marker: false }
      }
      sib = direction === 'before' ? sib.previousSibling : sib.nextSibling
    }
    return { char: null, marker: false }
  }

  const markers = Array.from(doc.body.querySelectorAll('cite.print-citation, sup.print-footnote-ref'))
  for (const marker of markers) {
    const before = edgeChar(marker, 'before')
    if (before.marker || (before.char !== null && WORD_CHAR.test(before.char))) marker.before(doc.createTextNode(' '))
    const after = edgeChar(marker, 'after')
    if (after.marker || (after.char !== null && WORD_CHAR.test(after.char))) marker.after(doc.createTextNode(' '))
  }

  for (const cite of Array.from(doc.body.querySelectorAll('cite.print-citation'))) {
    cite.replaceWith(doc.createTextNode(cite.textContent ?? ''))
  }
  return doc.body.innerHTML
}

export function floatPrintFootnotes(bodyHtml: string): string {
  const doc = new DOMParser().parseFromString(bodyHtml, 'text/html')
  const list = doc.body.querySelector('ol.print-footnotes')
  if (!list) return bodyHtml
  const bodies = new Map<string, string>()
  for (const li of Array.from(list.children)) bodies.set(li.id.replace(/^fn-/, ''), li.innerHTML)
  const precedingHr = list.previousElementSibling
  if (precedingHr?.tagName === 'HR') precedingHr.remove()
  list.remove()
  for (const ref of Array.from(doc.body.querySelectorAll('sup.print-footnote-ref'))) {
    const href = ref.querySelector('a')?.getAttribute('href') ?? ''
    const id = href.replace(/^#fn-/, '')
    const span = doc.createElement('span')
    span.className = 'pagedjs-footnote'
    span.setAttribute('data-ref', id)
    span.innerHTML = bodies.get(id) ?? ''
    ref.replaceWith(span)
  }
  return doc.body.innerHTML
}

// ---- LaTeX -------------------------------------------------------------

const SECTION_CMDS = ['section', 'subsection', 'subsubsection', 'paragraph', 'subparagraph']
function sectionCmd(depth: number): string {
  return SECTION_CMDS[Math.min(depth - 1, SECTION_CMDS.length - 1)]
}

/**
 * Same whitespace-collapse/zero-width-space-stripping reasoning as
 * `mdEscapeText`'s own doc comment — see that function for the fuller
 * story.
 *
 * The actual character-escaping is one combined regex with a replacer
 * function, not several chained `.replace()` calls each escaping one more
 * character class (which this function used to be, and which the
 * standalone prototype's own port of this function — `pm-editor/src/
 * export.ts` — found and fixed first, confirmed live two different ways:
 * escaping `\` first corrupts a literal backslash into
 * `\textbackslash\{\}`, because the following `{}` step re-escapes the
 * braces `\textbackslash{}` itself just inserted; escaping `\` last
 * instead corrupts *every other* escaped character, because by then the
 * string is already full of the backslashes earlier steps inserted as
 * part of `\%`, `\$`, etc.). `String.replace` only ever matches against
 * the *original* string, never re-scanning text a replacement just
 * produced, so a single combined pass has no "later step sees an earlier
 * step's own output" case left to get wrong.
 */
function texEscape(s: string): string {
  return s
    .replace(/​/g, '')
    .replace(/\s+/g, ' ')
    .replace(/[\\%$#_{}&~^]/g, (ch) => {
      switch (ch) {
        case '\\':
          return '\\textbackslash{}'
        case '~':
          return '\\textasciitilde{}'
        case '^':
          return '\\textasciicircum{}'
        default:
          return `\\${ch}`
      }
    })
}

interface LatexCtx {
  sources: Map<string, Source>
  citeCmd: string
  /** This node's own footnotes, by id — refreshed per node in essayToLatex's renderNode, same reasoning as MarkdownFootnoteCtx's own footnotesById. */
  footnotesById: Map<string, string>
}

function inlineHtmlToLatex(node: Node, ctx: LatexCtx): string {
  if (node.nodeType === Node.TEXT_NODE) return texEscape(node.textContent || '')
  if (node.nodeType !== Node.ELEMENT_NODE) return ''
  const el = node as HTMLElement
  const tag = el.tagName.toLowerCase()
  const inner = () => Array.from(el.childNodes).map((n) => inlineHtmlToLatex(n, ctx)).join('')
  const sourceId = el.getAttribute('data-source-id')
  if (el.classList.contains('citation') && sourceId) {
    const key = ctx.sources.get(sourceId)?.bibtex.key ?? sourceId
    // The freeform "page number or other note" field (lib/bibtex.ts's
    // `citationHtml`/`data-note`) maps directly onto natbib/biblatex's own
    // optional post-note argument — `\cite[p. 5]{key}` — both `\cite` and
    // `\footcite` support it. A legacy citation (no structured data at
    // all, migrated to plain text by essaysRepo.ts before this ever sees
    // it) never reaches here as a `.citation` element in the first place.
    const note = el.getAttribute('data-note')
    return note ? `${ctx.citeCmd}[${texEscape(note)}]{${key}}` : `${ctx.citeCmd}{${key}}`
  }
  if (tag === 'sup' && el.classList.contains('footnote-ref')) {
    // Unlike Markdown, LaTeX footnotes are inline and self-numbering —
    // \footnote{} needs no separate label or definition list, so this is
    // the one export format where a footnote-ref marker round-trips back
    // to exactly the LaTeX construct it most likely came from.
    const footnoteId = el.getAttribute('data-footnote-id')
    const contentHtml = footnoteId ? ctx.footnotesById.get(footnoteId) : undefined
    if (contentHtml == null) return ''
    const contentDoc = new DOMParser().parseFromString(contentHtml, 'text/html')
    const contentLatex = Array.from(contentDoc.body.childNodes)
      .map((n) => inlineHtmlToLatex(n, ctx))
      .join('')
      .trim()
    return `\\footnote{${contentLatex}}`
  }
  if (tag === 'span' && el.classList.contains('math-inline')) {
    // The one export format where an equation marker round-trips back to
    // exactly the syntax it most likely came from — its own raw LaTeX
    // source, never passed through texEscape (that's for literal prose
    // text, not already-valid LaTeX).
    return `$${el.getAttribute('data-latex') ?? ''}$`
  }
  switch (tag) {
    case 'b':
    case 'strong':
      return `\\textbf{${inner()}}`
    case 'i':
    case 'em':
      return `\\textit{${inner()}}`
    case 'u':
      return `\\underline{${inner()}}`
    case 'br':
      return '\\\\\n'
    case 'a': {
      const href = el.getAttribute('href')
      return href ? `\\href{${href}}{${inner()}}` : inner()
    }
    default:
      return inner()
  }
}

/** `<ul>`/`<ol>` -> `itemize`/`enumerate`, one `\item` per `<li>` — see `listToMarkdown`'s own doc comment for the nested-list caveat, which applies identically here. */
function listToLatex(listEl: HTMLElement, ctx: LatexCtx): string {
  const env = listEl.tagName.toLowerCase() === 'ol' ? 'enumerate' : 'itemize'
  const items: string[] = []
  for (const li of Array.from(listEl.children)) {
    if (li.tagName.toLowerCase() !== 'li') continue
    const nested: HTMLElement[] = []
    const inlineParts: string[] = []
    for (const child of Array.from(li.childNodes)) {
      const childTag = child.nodeType === Node.ELEMENT_NODE ? (child as HTMLElement).tagName.toLowerCase() : ''
      if (childTag === 'ul' || childTag === 'ol') nested.push(child as HTMLElement)
      else inlineParts.push(inlineHtmlToLatex(child, ctx))
    }
    let item = `\\item ${inlineParts.join('').trim()}`
    for (const nestedList of nested) item += `\n${listToLatex(nestedList, ctx)}`
    items.push(item)
  }
  return `\\begin{${env}}\n${items.join('\n')}\n\\end{${env}}`
}

function htmlToLatexBlocks(html: string, ctx: LatexCtx): string[] {
  const doc = new DOMParser().parseFromString(html || '', 'text/html')
  const blocks: string[] = []
  let current = ''
  const flush = () => {
    const t = current.trim()
    if (t) blocks.push(t)
    current = ''
  }
  const walk = (node: Node) => {
    if (node.nodeType === Node.TEXT_NODE) {
      current += texEscape(node.textContent || '')
      return
    }
    if (node.nodeType !== Node.ELEMENT_NODE) return
    const el = node as HTMLElement
    const tag = el.tagName.toLowerCase()
    if (tag === 'blockquote') {
      flush()
      const inner = Array.from(el.childNodes).map((n) => inlineHtmlToLatex(n, ctx)).join('').trim()
      blocks.push(`\\begin{quote}\n${inner}\n\\end{quote}`)
      return
    }
    // See htmlToMarkdownBlocks's own matching case — a full-line equation
    // is a `<span>`, checked before the generic div/p recursion would
    // otherwise treat it as one. `\[...\]` is the exact syntax the editor's
    // own `\[` shortcut uses to create one in the first place.
    if (tag === 'span' && el.classList.contains('math-block')) {
      flush()
      blocks.push(`\\[\n${el.getAttribute('data-latex') ?? ''}\n\\]`)
      return
    }
    // See htmlToMarkdownBlocks's own matching case for why this has to be
    // checked ahead of the generic div/p recursion below.
    if (tag === 'ul' || tag === 'ol') {
      flush()
      blocks.push(listToLatex(el, ctx))
      return
    }
    if (tag === 'div' || tag === 'p') {
      flush()
      Array.from(el.childNodes).forEach(walk)
      flush()
      return
    }
    if (tag === 'br') {
      current += '\\\\\n'
      return
    }
    current += inlineHtmlToLatex(el, ctx)
  }
  Array.from(doc.body.childNodes).forEach(walk)
  flush()
  return blocks
}

/**
 * Assembles the full `.tex` document — preamble, title, abstract (if any),
 * body, bibliography — shared by `essayToLatex` and `pmEssayToLatex`, which
 * only differ in how they walk their own document model to produce `body`/
 * `abstractLatex`.
 *
 * `amsart`, 12pt, 1in margins (`geometry`), double-spaced (`setspace`'s own
 * `\doublespacing`) — a standard manuscript-style preamble, replacing the
 * bare `\documentclass{article}` this used to emit with no sizing/spacing
 * options at all.
 *
 * The abstract (when there is one) goes in a real `\begin{abstract}...
 * \end{abstract}` environment, placed *before* `\maketitle` — not the
 * `\abstract{...}` one-argument macro this used to emit, and not placed
 * after `\maketitle` either: confirmed directly (compiling the generated
 * output with `amsart`), `\abstract{}` isn't a macro `amsart` defines at
 * all — it fails with a cascade of fatal errors ("You can't use `\end' in
 * internal vertical mode", "Missing } inserted", "Extra \endgroup"), not a
 * warning — and even the environment form, placed after `\maketitle`, only
 * earns a "should precede \maketitle" warning rather than failing outright.
 * `article` tolerates `\abstract{}` fine (it's `amsart`'s own stricter
 * abstract handling that doesn't), but there's no reason to keep two
 * different abstract conventions depending on document class when the
 * environment form, placed correctly, works under both.
 *
 * Previously, every blank-line separator `body`'s own callers deliberately
 * push between blocks (e.g. `body.push(block, '')`) was being thrown away
 * by a blanket `.filter((l) => l !== '')` over the *entire* assembled
 * array — meant only to drop the couple of conditionally-empty preamble
 * lines above (`usesBiblatex ? ... : ''`), but just as happily matching
 * every intentional blank line in `body` too, which left consecutive
 * paragraphs joined by a single `\n` in the final `.join('\n')` — in LaTeX,
 * exactly the same as no break at all, since only a genuinely blank line
 * (`\n\n`) starts a new paragraph. Confirmed directly: two one-line
 * paragraphs came out as one unbroken line of text. Fixed by filtering
 * only the small, local `header` array that actually has conditionally-
 * empty entries, and leaving `body`'s own spacing alone.
 *
 * `citestyle=authortitle` on biblatex — `\footcite`'s own footnote text
 * then reads "Author, *Title*" rather than biblatex's default numeric
 * style, matching the author-title convention the rest of this app's own
 * citation rendering already defaults to elsewhere (`bibtex.ts`'s
 * `citationLabelAuthorTitle`).
 *
 * `opts.author`, when given (`ExportDialog.tsx` only passes it at all when
 * the device-wide author name — `lib/authorPreference.ts` — is actually
 * set, same gate `addAuthorAttribution`'s own PDF-export call site already
 * uses, so "no author name configured" behaves identically across both
 * export paths: no `\author{}`/`\date{}` line at all, just whatever
 * `\maketitle` does on its own), fills in the three other `\maketitle`
 * macros a bare title alone leaves unset: `\author{}` (name, plus the
 * institution on its own line via `\\`, when `opts.author.affiliation` is
 * given — `ExportDialog.tsx`'s own "Include institutional affiliation"
 * checkbox, the same one the PDF export path already has), `\date{}`
 * (`opts.author.date`, already resolved to a real display string by
 * `attributionDateText` — never blank, so this always renders whenever
 * `opts.author` does, same as the PDF path's own date line), and
 * `\thanks{}` (`opts.author.thanks` — `Essay.authorNote`, the
 * thanks/acknowledgements/disclosures chip under the essay title — its own
 * top-level command right after `\author{}`, *not* nested inside it the
 * way plain `article` conventionally takes `\author{Name\thanks{...}}`:
 * confirmed directly, `amsart` rejects that nesting outright with a fatal
 * class-level error, "\thanks should be given separately, not inside
 * author name" — the same idea as the small superscript
 * `addAuthorAttribution` attaches to the PDF export's own author line,
 * just addressed to its own command instead of nested markup).
 */
function buildLatexDocument(opts: {
  title: string
  body: string[]
  abstractLatex: string
  citeCmd: string
  author?: { name: string; affiliation?: string; date?: string; thanks?: string }
}): string {
  const usesBiblatex = opts.citeCmd === '\\footcite'
  const header = [
    '\\documentclass[12pt]{amsart}',
    '\\usepackage[utf8]{inputenc}',
    '\\usepackage[margin=1in]{geometry}',
    '\\usepackage{setspace}',
    '\\doublespacing',
    '\\usepackage{hyperref}',
    usesBiblatex ? '\\usepackage[citestyle=authortitle]{biblatex}' : '\\usepackage{natbib}',
    usesBiblatex ? '\\addbibresource{references.bib}' : '',
  ].filter((l) => l !== '')
  const author = opts.author
  const thanks = author?.thanks?.trim()
  const authorLine = author ? `${texEscape(author.name)}${author.affiliation ? ` \\\\ ${texEscape(author.affiliation)}` : ''}` : ''
  return [
    ...header,
    `\\title{${texEscape(opts.title)}}`,
    // `\thanks{}` is its own top-level command here, not nested inside
    // `\author{}` the way plain `article` conventionally takes it —
    // confirmed directly, `amsart` rejects that nesting outright
    // ("\thanks should be given separately, not inside author name"), a
    // fatal class-level error rather than a warning.
    ...(author ? [`\\author{${authorLine}}`, ...(thanks ? [`\\thanks{${texEscape(thanks)}}`] : []), `\\date{${texEscape(author.date ?? '')}}`] : []),
    '\\begin{document}',
    ...(opts.abstractLatex ? [`\\begin{abstract}\n${opts.abstractLatex}\n\\end{abstract}`] : []),
    '\\maketitle',
    '',
    ...opts.body,
    usesBiblatex ? '\\printbibliography' : '\\bibliographystyle{plain}\n\\bibliography{references}',
    '\\end{document}',
    '',
  ]
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
}

export function essayToLatex(
  essay: Essay,
  nodeMap: Map<string, EssayNode>,
  sources: Map<string, Source>,
  opts: { citeCommand?: '\\cite' | '\\footcite'; author?: { name: string; affiliation?: string; date?: string; thanks?: string } } = {},
): string {
  const citeCmd = opts.citeCommand ?? '\\cite'
  const ctx: LatexCtx = { sources, citeCmd, footnotesById: new Map() }
  const body: string[] = []
  let abstractLatex = ''
  const root = nodeMap.get(essay.rootNodeId)
  // See `addPrintChrome`'s own matching exception — the abstract (if
  // there is one) is always the root's own first child, so its id is
  // known up front rather than needing an insertIndex threaded through
  // every recursive call.
  const abstractId = root ? getChildIds(root.draftContent)[0] : undefined
  function renderNode(node: EssayNode, depth: number) {
    const isAbstract = depth === 1 && node.id === abstractId && isAbstractTitle(node.title)
    if (depth > 0 && !isAbstract) {
      body.push(`\\${sectionCmd(depth)}{${texEscape(node.title || 'Untitled section')}}`, '')
    }
    for (const footnote of nodeFootnotes(node)) ctx.footnotesById.set(footnote.id, footnote.content)
    if (isAbstract) {
      // This node's own text segments only — not the block-level
      // `\section{}`/list/quote structure a normal node's own child
      // subsections could produce, since those render as real `\section{}`s
      // right after it instead (see `buildLatexDocument`'s own doc comment
      // for where this ends up: a real `abstract` environment, before
      // `\maketitle`, not inlined into `body` here).
      const ownBlocks: string[] = []
      for (const seg of parseSegments(node.draftContent)) {
        if (seg.kind === 'text') ownBlocks.push(...htmlToLatexBlocks(seg.html, ctx))
      }
      abstractLatex = ownBlocks.join('\n\n')
      for (const seg of parseSegments(node.draftContent)) {
        if (seg.kind === 'child') {
          const child = nodeMap.get(seg.childId)
          if (child) renderNode(child, depth + 1)
        }
      }
      return
    }
    for (const seg of parseSegments(node.draftContent)) {
      if (seg.kind === 'text') {
        for (const block of htmlToLatexBlocks(seg.html, ctx)) body.push(block, '')
      } else if (seg.kind === 'child') {
        const child = nodeMap.get(seg.childId)
        if (child) renderNode(child, depth + 1)
      }
      // Comments (inline or margin) are commentary, not document text — never exported.
    }
  }
  if (root) renderNode(root, 0)

  return buildLatexDocument({ title: essay.title, body, abstractLatex, citeCmd, author: opts.author })
}

// ---- LaTeX (PM doc -> text) — Stage B5's own counterpart, ported from the
// standalone prototype the same way the Markdown section above was. -----

interface PmLatexCtx {
  sources: Map<string, Source>
  citeCmd: string
}

/** A citation node's own LaTeX — unlike `citationMarkdownPm`'s plain-.md fallback, there's no equivalent "no citationOptions" case for LaTeX (`\cite{key}` is just as valid read directly off the source as any styled rendering); a missing source falls back to the raw `sourceId` as the BibTeX key, the same degrade-gracefully choice `inlineHtmlToLatex` above makes. */
function citationLatexPm(node: PMNode, ctx: PmLatexCtx): string {
  const source = ctx.sources.get(node.attrs.sourceId)
  const key = source?.bibtex.key ?? node.attrs.sourceId
  const note: string | undefined = node.attrs.note ?? undefined
  return note ? `${ctx.citeCmd}[${texEscape(note)}]{${key}}` : `${ctx.citeCmd}{${key}}`
}

/** A footnote node's own LaTeX — `\footnote{}` is genuinely inline and self-numbering, so (unlike the Markdown path's `[^label]` + a separate definition list) this is the one export format where a footnote round-trips back to exactly the single LaTeX construct it most likely came from. Its content is real PM inline content, walked directly — no separate lookup needed, unlike the old model's own `footnotesById`. */
function footnoteLatexPm(node: PMNode, ctx: PmLatexCtx): string {
  return `\\footnote{${inlineContentToLatexPm(node, ctx).trim()}}`
}

function inlineLeafToLatexPm(node: PMNode, ctx: PmLatexCtx): string {
  if (node.isText) {
    let text = texEscape(node.text ?? '')
    const linkMark = node.marks.find((m) => m.type.name === 'link')
    if (node.marks.some((m) => m.type.name === 'underline')) text = `\\underline{${text}}`
    if (node.marks.some((m) => m.type.name === 'em')) text = `\\textit{${text}}`
    if (node.marks.some((m) => m.type.name === 'strong')) text = `\\textbf{${text}}`
    if (linkMark) text = `\\href{${linkMark.attrs.href}}{${text}}`
    return text
  }
  switch (node.type.name) {
    case 'citation':
      return citationLatexPm(node, ctx)
    case 'footnote':
      return footnoteLatexPm(node, ctx)
    case 'math_inline':
      return `$${node.attrs.latex}$`
    case 'hard_break':
      return '\\\\\n'
    // `comment_thread` (pmSchema.ts) — see the matching comment in
    // `inlineLeafToMarkdownPm`, above; falls through to `default`.
    default:
      return ''
  }
}

function inlineContentToLatexPm(parent: PMNode, ctx: PmLatexCtx): string {
  let out = ''
  parent.forEach((child) => {
    out += inlineLeafToLatexPm(child, ctx)
  })
  return out
}

/** `bullet_list`/`ordered_list` -> `itemize`/`enumerate`, one `\item` per `list_item` — see `listToMarkdownPm`'s own doc comment for the nested-list handling, which applies identically here. */
function listToLatexPm(listNode: PMNode, ctx: PmLatexCtx): string {
  const env = listNode.type.name === 'ordered_list' ? 'enumerate' : 'itemize'
  const items: string[] = []
  listNode.forEach((listItem) => {
    const nested: PMNode[] = []
    const inlineParts: string[] = []
    listItem.forEach((child) => {
      if (child.type.name === 'bullet_list' || child.type.name === 'ordered_list') nested.push(child)
      else inlineParts.push(blockToLatexPm(child, ctx))
    })
    let item = `\\item ${inlineParts.join(' ').trim()}`
    for (const nestedList of nested) item += `\n${listToLatexPm(nestedList, ctx)}`
    items.push(item)
  })
  return `\\begin{${env}}\n${items.join('\n')}\n\\end{${env}}`
}

function blockToLatexPm(node: PMNode, ctx: PmLatexCtx): string {
  switch (node.type.name) {
    case 'paragraph':
      return inlineContentToLatexPm(node, ctx)
    case 'blockquote': {
      // Each child recursed through this same function, same reasoning
      // as `blockToMarkdownPm`'s own identical change — a child can now
      // be a list (the "- "/"1. " shortcuts work inside a quote), not
      // only ever a paragraph. `quote` happily holds a nested `itemize`/
      // `enumerate` as-is, no extra line-prefixing needed the way
      // Markdown's own `> ` convention requires.
      const blocks: string[] = []
      node.forEach((child) => blocks.push(blockToLatexPm(child, ctx)))
      return `\\begin{quote}\n${blocks.join('\n\n')}\n\\end{quote}`
    }
    case 'bullet_list':
    case 'ordered_list':
      return listToLatexPm(node, ctx)
    case 'math_block':
      return `\\[\n${node.attrs.latex}\n\\]`
    case 'table':
      return tableToLatexPm(node, ctx)
    default:
      return ''
  }
}

/**
 * `table` -> a plain `tabular` environment, every column left-aligned with
 * a rule on every side (`{|l|l|...|}`) and `\hline` under every row,
 * including the header — the one LaTeX table style simple enough not to
 * need its own package (`booktabs`, `tabularx`, …) beyond what
 * `\documentclass{article}` already provides. No bold/shaded first row the
 * way the Markdown/print-HTML renderings give one (`tableToMarkdownPm`'s
 * own doc comment) — LaTeX's own table conventions don't share that same
 * "first row reads as a header by default" expectation, and there's
 * nothing here (same reasoning as that function) distinguishing a real
 * `table_header` row from a plain one to decide `\textbf{}`-wrapping it by
 * anyway. Same cell-flattening/colspan-rowspan-ignoring scope cut as the
 * Markdown rendering, for the same reasons: `\multicolumn`/`\multirow`
 * would be the real LaTeX equivalent, not worth building for cell shapes
 * nothing in this app's own toolbar ever creates.
 */
function tableToLatexPm(table: PMNode, ctx: PmLatexCtx): string {
  const rows: string[][] = []
  table.forEach((row) => {
    const cells: string[] = []
    row.forEach((cell) => {
      const blocks: string[] = []
      cell.forEach((child) => blocks.push(blockToLatexPm(child, ctx)))
      cells.push(
        blocks
          .join(' ')
          .replace(/\s*\n+\s*/g, ' ')
          .trim(),
      )
    })
    rows.push(cells)
  })
  if (rows.length === 0) return ''
  const colCount = Math.max(...rows.map((r) => r.length))
  const padded = rows.map((r) => [...r, ...Array(Math.max(0, colCount - r.length)).fill('')])
  const colSpec = `|${'l|'.repeat(colCount)}`
  const body = padded.map((r) => `${r.join(' & ')} \\\\ \\hline`)
  return `\\begin{tabular}{${colSpec}}\n\\hline\n${body.join('\n')}\n\\end{tabular}`
}

/** The PM-doc equivalent of `essayToLatex` above — same document shape (see `buildLatexDocument`), same abstract special-case: the root section's own *first* `section`-type child, if its title is exactly "Abstract" (`isAbstractTitle`), becomes the `abstract` environment `buildLatexDocument` places before `\maketitle` (its own text content only, not the block-level structure a normal section's subsections could produce) rather than a numbered `\section{}`, the same structural exception `addPrintChrome`/`pmEssayToMarkdown` both make for it. */
export function pmEssayToLatex(
  title: string,
  doc: PMNode,
  sources: Map<string, Source>,
  opts: { citeCommand?: '\\cite' | '\\footcite'; author?: { name: string; affiliation?: string; date?: string; thanks?: string } } = {},
): string {
  const citeCmd = opts.citeCommand ?? '\\cite'
  const ctx: PmLatexCtx = { sources, citeCmd }
  const body: string[] = []
  let abstractLatex = ''
  const root = doc.firstChild!
  let abstractIndex = -1
  root.forEach((child, _offset, index) => {
    if (abstractIndex === -1 && child.type.name === 'section') abstractIndex = index
  })

  function renderSection(section: PMNode, depth: number, isAbstract: boolean) {
    if (depth > 0 && !isAbstract) {
      body.push(`\\${sectionCmd(depth)}{${texEscape(section.firstChild?.textContent || 'Untitled section')}}`, '')
    }
    if (isAbstract) {
      const ownBlocks: string[] = []
      section.forEach((child, _offset, index) => {
        if (index === 0 || child.type.name === 'section') return
        const block = blockToLatexPm(child, ctx)
        if (block) ownBlocks.push(block)
      })
      abstractLatex = ownBlocks.join('\n\n')
      section.forEach((child) => {
        if (child.type.name === 'section') renderSection(child, depth + 1, false)
      })
      return
    }
    section.forEach((child, _offset, index) => {
      if (index === 0) return
      if (child.type.name === 'section') {
        const childIsAbstract = depth === 0 && index === abstractIndex && isAbstractTitle(child.firstChild?.textContent)
        renderSection(child, depth + 1, childIsAbstract)
      } else {
        const block = blockToLatexPm(child, ctx)
        if (block) body.push(block, '')
      }
    })
  }
  renderSection(root, 0, false)

  return buildLatexDocument({ title, body, abstractLatex, citeCmd, author: opts.author })
}

// ---- Shared: which sources does this essay actually cite? -------------

export function collectUsedSourceIds(nodeMap: Map<string, EssayNode>): Set<string> {
  const ids = new Set<string>()
  for (const node of nodeMap.values()) {
    const doc = new DOMParser().parseFromString(node.draftContent || '', 'text/html')
    doc.querySelectorAll('[data-source-id]').forEach((el) => ids.add(el.getAttribute('data-source-id')!))
  }
  return ids
}

export function sourcesToBibtex(sources: Source[]): string {
  return sources.map((s) => formatBibtex(s.bibtex)).join('\n\n') + '\n'
}

// ---- References / bibliography -----------------------------------------

/**
 * Which bibliography style a References entry is rendered in — `'plain'`
 * (author/year/title/venue, one sentence-per-field — see `formatCitation`
 * in lib/bibtex.ts, already used the same way for a source's own
 * "formatted citation" display), or one of the three real styles below.
 * Adding a style is still just a new case in `renderBibliographyEntry`
 * and a new option in `ExportDialog`'s own selector, never a data
 * migration or a second code path through the rest of export.ts.
 */
export type BibliographyStyle = 'plain' | 'apa' | 'mla' | 'chicago'

interface ParsedAuthor {
  last: string
  /** Empty when the stored name had no comma to invert on (an institutional author, or one typed "First Last" instead of the usual "Last, First") — every formatter below falls back to using `last` alone whenever this is empty, rather than guessing which part of an uninverted name is the surname. */
  first: string
}

/** Splits a stored author field — `"Last, First and Last2, First2"`, the convention `AddSourceDialog`'s own field hint establishes — into individual authors, in citation order (first listed = first author). */
function parseAuthorList(raw: string | undefined): ParsedAuthor[] {
  const trimmed = (raw ?? '').trim()
  if (!trimmed) return []
  return trimmed
    .split(/\s+and\s+/i)
    .map((part) => part.trim())
    .filter(Boolean)
    .map((part) => {
      const commaIdx = part.indexOf(',')
      if (commaIdx === -1) return { last: part, first: '' }
      return { last: part.slice(0, commaIdx).trim(), first: part.slice(commaIdx + 1).trim() }
    })
}

/** "Jane Marie" -> "J. M." — one initial per space-separated given name, for APA's own reference-list author style. */
function initials(first: string): string {
  return first
    .split(/\s+/)
    .filter(Boolean)
    .map((part) => `${part[0].toUpperCase()}.`)
    .join(' ')
}

function authorFull(a: ParsedAuthor, invert: boolean): string {
  if (!a.first) return a.last
  return invert ? `${a.last}, ${a.first}` : `${a.first} ${a.last}`
}

/** APA 7-style reference-list author list: every author inverted to Last, Initials, comma-separated, with an ampersand before the last one. No "et al." truncation past 20 authors — not worth the complexity for a personal bibliography. */
function formatAuthorsApa(authors: ParsedAuthor[]): string {
  const names = authors.map((a) => (a.first ? `${a.last}, ${initials(a.first)}` : a.last))
  if (names.length === 0) return ''
  if (names.length === 1) return names[0]
  return `${names.slice(0, -1).join(', ')}, & ${names[names.length - 1]}`
}

/** MLA/Chicago-style author list: the first author inverted (Last, First), every other author in natural order — simplified to "et al." at 3+ authors for both styles (MLA 9 and Chicago 17 actually differ slightly on the exact thresholds/cutoffs; this is close enough for a personal bibliography rather than a submission-ready one). */
function formatAuthorsNameOrder(authors: ParsedAuthor[]): string {
  if (authors.length === 0) return ''
  if (authors.length === 1) return authorFull(authors[0], true)
  if (authors.length === 2) return `${authorFull(authors[0], true)}, and ${authorFull(authors[1], false)}`
  return `${authorFull(authors[0], true)}, et al.`
}

/**
 * APA 7th-edition reference-list entry: `Author, I. (Year). Title. *Venue*,
 * vol(no), pages.` for a journal article (no publisher — a journal article
 * never lists one in APA); `Author, I. (Year). Chapter title. In Editor
 * (Ed.), *Book Title* (pp. P). Publisher.` for a chapter in an edited book
 * (`booktitle` set, no `journal`) — unlike a journal article, a book
 * chapter's own entry *does* need the publisher, just like a standalone
 * book does; `Author, I. (Year). *Title*. Edited by Editor. Publisher.`
 * for a standalone book with its own separate editor (an edited
 * collection with no single "author" of its own, or an edited edition of
 * an authored work — either way, shown as its own sentence, not folded
 * into the "In Editor (Ed.), *Book*" phrasing a book-chapter entry uses,
 * since there's no containing work here for that phrasing to introduce).
 * A translated work's own title gets a trailing "(T. Translator, Trans.)"
 * in every case. `editor`/`translator`, and the trailing ISBN/DOI/URL/
 * note fields (`trailingCitationFields`, lib/bibtex.ts), are simply
 * omitted when absent — otherwise degrading the same way as fields go
 * missing, down to just the (italicized, as APA treats a standalone work)
 * title when there's nothing else at all. Titles are kept exactly as
 * entered — APA's own sentence-case title rule isn't applied, since
 * reliably sentence-casing an arbitrary user-entered title isn't
 * something this can get right automatically.
 */
function formatApaEntry(entry: BibtexEntry, opts: TrailingFieldsOptions = {}): string {
  const f = decodedFields(entry)
  const authors = formatAuthorsApa(parseAuthorList(f.author))
  const year = f.year ? `(${mdEscapeText(f.year)})` : ''
  const title = mdEscapeText(f.title || entry.key)
  const translatorSuffix = f.translator ? ` (${mdEscapeText(f.translator)}, Trans.)` : ''
  const sentences: string[] = []
  if (authors || year) sentences.push([authors, year].filter(Boolean).join(' '))
  if (f.journal) {
    sentences.push(`${title}${translatorSuffix}`)
    const venueBits = [`*${mdEscapeText(f.journal)}*`, f.volume ? (f.number ? `${mdEscapeText(f.volume)}(${mdEscapeText(f.number)})` : mdEscapeText(f.volume)) : '', f.pages ? mdEscapeText(f.pages) : ''].filter(Boolean)
    sentences.push(venueBits.join(', '))
  } else if (f.booktitle) {
    sentences.push(`${title}${translatorSuffix}`)
    const editorPart = f.editor ? `${mdEscapeText(f.editor)} (Ed.), ` : ''
    sentences.push(`In ${editorPart}*${mdEscapeText(f.booktitle)}*${f.pages ? ` (pp. ${mdEscapeText(f.pages)})` : ''}`)
    if (f.publisher) sentences.push(mdEscapeText(f.publisher))
  } else if (f.publisher) {
    sentences.push(`*${title}*${translatorSuffix}`)
    if (f.editor) sentences.push(`Edited by ${mdEscapeText(f.editor)}`)
    sentences.push(mdEscapeText(f.publisher))
  } else {
    sentences.push(`*${title}*${translatorSuffix}`)
    if (f.editor) sentences.push(`Edited by ${mdEscapeText(f.editor)}`)
  }
  sentences.push(...trailingCitationFields(f, mdEscapeText, opts))
  return sentences.join('. ') + '.'
}

/**
 * MLA 9th-edition Works-Cited entry: `Last, First. "Title." *Venue*,
 * translated by Translator, vol. V, no. N, Year, pp. P-P.` for a journal
 * article (no publisher — a journal issue doesn't get one in MLA); `Last,
 * First. "Chapter Title." *Book Title*, edited by Editor, translated by
 * Translator, Publisher, Year, pp. P-P.` for a chapter in an edited book
 * (`booktitle` set, no `journal`) — unlike a journal article, MLA *does*
 * want the publisher for a book chapter, the same as for a standalone
 * book; `Last, First. *Title*. Edited by Editor. Publisher, Year.` for a
 * standalone book with its own separate editor — shown as its own
 * sentence here (an independent work's own title is what gets italicized
 * instead of quoted, with nothing to quote, same as every other
 * standalone-book shape below). `editor`/`translator`, and the trailing
 * ISBN/DOI/URL/note fields (`trailingCitationFields`, lib/bibtex.ts), are
 * simply omitted when absent. Degrades the same way `formatApaEntry`
 * does otherwise.
 */
function formatMlaEntry(entry: BibtexEntry, opts: TrailingFieldsOptions = {}): string {
  const f = decodedFields(entry)
  const authors = formatAuthorsNameOrder(parseAuthorList(f.author))
  const title = mdEscapeText(f.title || entry.key)
  const translatedBy = f.translator ? `translated by ${mdEscapeText(f.translator)}` : ''
  const editedBy = f.editor ? `edited by ${mdEscapeText(f.editor)}` : ''
  // Each sentence below carries its own trailing period already (joined
  // with a plain space, not '. ' + a final period) — MLA's own
  // period-inside-the-closing-quote convention ("Title.") means the
  // period can't just be tacked on after the whole sentence is already
  // assembled, the way formatApaEntry's own unquoted titles can.
  const sentences: string[] = []
  if (authors) sentences.push(`${authors}.`)
  if (f.journal) {
    sentences.push(`"${title}."`)
    const venueBits = [`*${mdEscapeText(f.journal)}*`, translatedBy, f.volume ? `vol. ${mdEscapeText(f.volume)}` : '', f.number ? `no. ${mdEscapeText(f.number)}` : '', f.year ? mdEscapeText(f.year) : '', f.pages ? `pp. ${mdEscapeText(f.pages)}` : '']
      .filter(Boolean)
    sentences.push(`${venueBits.join(', ')}.`)
  } else if (f.booktitle) {
    sentences.push(`"${title}."`)
    const venueBits = [`*${mdEscapeText(f.booktitle)}*`, editedBy, translatedBy, f.publisher ? mdEscapeText(f.publisher) : '', f.year ? mdEscapeText(f.year) : '', f.pages ? `pp. ${mdEscapeText(f.pages)}` : ''].filter(Boolean)
    sentences.push(`${venueBits.join(', ')}.`)
  } else if (f.publisher) {
    sentences.push(`*${title}*.`)
    if (editedBy) sentences.push(`${editedBy.charAt(0).toUpperCase()}${editedBy.slice(1)}.`)
    sentences.push(`${[translatedBy, mdEscapeText(f.publisher), f.year ? mdEscapeText(f.year) : ''].filter(Boolean).join(', ')}.`)
  } else {
    sentences.push(f.year ? `*${title}*, ${mdEscapeText(f.year)}.` : `*${title}*.`)
    if (editedBy) sentences.push(`${editedBy.charAt(0).toUpperCase()}${editedBy.slice(1)}.`)
  }
  sentences.push(...trailingCitationFields(f, mdEscapeText, opts).map((s) => `${s}.`))
  return sentences.join(' ')
}

/**
 * Chicago 17th-edition (notes-bibliography) entry: `Last, First. "Title."
 * Translated by Translator. *Venue* vol, no. N (Year): pages.` for a
 * journal article (no publisher — a journal article doesn't get one in
 * Chicago either); `Last, First. "Chapter Title." Translated by
 * Translator. In *Book Title*, edited by Editor, pages. Publisher,
 * Year.` for a chapter in an edited book (`booktitle` set, no `journal`)
 * — unlike a journal article, Chicago *does* want the publisher (and
 * year) for a book chapter, same as for a standalone book; `Last, First.
 * *Title*. Edited by Editor. Translated by Translator. Publisher, Year.`
 * for a standalone book with its own separate editor — shown as its own
 * sentence here, same as `formatMlaEntry` does. `editor`/`translator`,
 * and the trailing ISBN/DOI/URL/note fields (`trailingCitationFields`,
 * lib/bibtex.ts), are simply omitted when absent. No place-of-publication
 * for either book form — Chicago's full convention wants one, but this
 * app doesn't store one, so it's left out rather than guessed at, the
 * same degrade-gracefully-as-fields-go-missing approach `formatCitation`
 * already takes.
 */
function formatChicagoEntry(entry: BibtexEntry, opts: TrailingFieldsOptions = {}): string {
  const f = decodedFields(entry)
  const authors = formatAuthorsNameOrder(parseAuthorList(f.author))
  const title = mdEscapeText(f.title || entry.key)
  const translatedBy = f.translator ? `Translated by ${mdEscapeText(f.translator)}.` : ''
  const editedByOwnSentence = f.editor ? `Edited by ${mdEscapeText(f.editor)}.` : ''
  // See formatMlaEntry's own comment — same period-inside-the-quote
  // reasoning applies here too.
  const sentences: string[] = []
  if (authors) sentences.push(`${authors}.`)
  if (f.journal) {
    sentences.push(`"${title}."`)
    if (translatedBy) sentences.push(translatedBy)
    const volNo = [f.volume ? mdEscapeText(f.volume) : '', f.number ? `no. ${mdEscapeText(f.number)}` : ''].filter(Boolean).join(', ')
    const yearPart = f.year ? ` (${mdEscapeText(f.year)})` : ''
    const pagesPart = f.pages ? `: ${mdEscapeText(f.pages)}` : ''
    sentences.push(`*${mdEscapeText(f.journal)}*${volNo ? ' ' + volNo : ''}${yearPart}${pagesPart}.`)
  } else if (f.booktitle) {
    sentences.push(`"${title}."`)
    if (translatedBy) sentences.push(translatedBy)
    const editedBy = f.editor ? `, edited by ${mdEscapeText(f.editor)}` : ''
    sentences.push(`In *${mdEscapeText(f.booktitle)}*${editedBy}${f.pages ? `, ${mdEscapeText(f.pages)}` : ''}.`)
    const pubYear = [f.publisher ? mdEscapeText(f.publisher) : '', f.year ? mdEscapeText(f.year) : ''].filter(Boolean).join(', ')
    if (pubYear) sentences.push(`${pubYear}.`)
  } else if (f.publisher) {
    sentences.push(`*${title}*.`)
    if (editedByOwnSentence) sentences.push(editedByOwnSentence)
    if (translatedBy) sentences.push(translatedBy)
    sentences.push(`${[mdEscapeText(f.publisher), f.year ? mdEscapeText(f.year) : ''].filter(Boolean).join(', ')}.`)
  } else {
    sentences.push(f.year ? `*${title}*, ${mdEscapeText(f.year)}.` : `*${title}*.`)
    if (editedByOwnSentence) sentences.push(editedByOwnSentence)
  }
  sentences.push(...trailingCitationFields(f, mdEscapeText, opts).map((s) => `${s}.`))
  return sentences.join(' ')
}

/**
 * A footnote-placed citation's own body, always in this one fixed
 * "author-title" form — "Smith, "A Short Title," p. 12" or "Smith et al.,
 * "A Short Title."" with no note — regardless of whichever
 * `BibliographyStyle` the References list itself happens to use: just the
 * first author's own surname ("et al." once there's more than one), the
 * title (always quoted, never italicized — there's no book-vs-article
 * distinction to make here, unlike a full bibliography entry), and the
 * citation's own page-number/note if any, comma-separated rather than
 * parenthesized. No journal, no publisher, no ISBN/DOI/URL/bibtex-note,
 * and — deliberately, even for an @inbook/@incollection entry whose
 * `booktitle` names the book a chapter is *from* — no venue of any kind:
 * that fuller information already lives in the References list the same
 * source is also sorted into, so a footnote only needs to identify *what*
 * is being cited, not where it was published or what larger work it's
 * part of. Degrades the same way every other formatter here does: a
 * missing author just leaves the title on its own.
 */
function formatFootnoteCitation(entry: BibtexEntry, note?: string): string {
  const f = decodedFields(entry)
  const escapedTitle = mdEscapeText(f.title || entry.key)
  const authors = parseAuthorList(f.author)
  const authorPart = authors.length === 0 ? '' : authors.length === 1 ? mdEscapeText(authors[0].last) : `${mdEscapeText(authors[0].last)} et al.`
  const titlePiece = note ? `"${escapedTitle},"` : `"${escapedTitle}."`
  const body = [authorPart, titlePiece].filter(Boolean).join(', ')
  return note ? `${body} ${mdEscapeText(note)}` : body
}

/**
 * One formatted References entry — the single function a bibliography-
 * style setting extends, mirroring `renderCitationLabel` in bibtex.ts for
 * the inline form. Always returns ready-to-use Markdown text with its own
 * escaping already done (individual field values pass through
 * `mdEscapeText` before assembly, same as `formatCitation` itself,
 * `renderPrintCitation`, et al.) — callers use the result directly
 * (`referencesMarkdown`) or run it through `inlineMarkdownToHtml`
 * (`referencesHtml`) to resolve its `*italic*` markers into real `<em>`
 * tags; neither should escape it a second time.
 */
export function renderBibliographyEntry(entry: BibtexEntry, style: BibliographyStyle = 'plain', opts: TrailingFieldsOptions = {}): string {
  switch (style) {
    case 'apa':
      return formatApaEntry(entry, opts)
    case 'mla':
      return formatMlaEntry(entry, opts)
    case 'chicago':
      return formatChicagoEntry(entry, opts)
    default:
      return formatCitation(entry, mdEscapeText, opts)
  }
}

/** Every source this essay actually cites, resolved against `sources` (silently dropping a cited id with no matching source — deleted since, or never synced) and sorted by first author/title for a stable, conventional reading order — not by insertion order, which would read as arbitrary. Exported so `ExportDialog` can derive the same `orderedSourceIds` a `'numbered'` `PrintCitationStyle` needs — both it and the References list have to agree on one order, so there's exactly one function that decides it. */
export function citedSources(nodeMap: Map<string, EssayNode>, sources: Map<string, Source>): Source[] {
  const ids = collectUsedSourceIds(nodeMap)
  return Array.from(ids)
    .map((id) => sources.get(id))
    .filter((s): s is Source => !!s)
    .sort((a, b) => (a.bibtex.fields.author || a.bibtex.fields.title || a.bibtex.key).localeCompare(b.bibtex.fields.author || b.bibtex.fields.title || b.bibtex.key))
}

/** A "## References" section — one list item per cited source — appended to `essayToMarkdown`'s own output for the plain .md export. Empty string (nothing appended at all) when the essay cites no sources. `renderBibliographyEntry`'s own result is already safe, escaped Markdown — not re-escaped here, which would double-escape a style's own `*italic*` markers into literal asterisks. */
export function referencesMarkdown(nodeMap: Map<string, EssayNode>, sources: Map<string, Source>, style: BibliographyStyle = 'plain', opts: TrailingFieldsOptions = {}): string {
  return referencesMarkdownFromCited(citedSources(nodeMap, sources), style, opts)
}

/**
 * The print/PDF export's own References section — built and appended
 * separately from the numbered, ruled main body (`addPrintChrome`'s own
 * job), rather than flowing "## References" through that same pipeline:
 * a references list conventionally isn't numbered as "N. References"
 * alongside the essay's real sections, and isn't underlined with the
 * same per-section rule either, so it deliberately sits outside what
 * that function ever sees. Empty string when the essay cites no sources.
 *
 * `numbered` — pass `true` exactly when citations are using the
 * `'numbered'` `PrintCitationStyle`, so each entry's own list number is
 * the same `[N]` an inline citation to it points back at (a real `<ol>`,
 * not just visually numbered text, so it still renumbers correctly if a
 * citation the list would otherwise have included turns out to have no
 * matching source). Plain author-year/author-title citations have no
 * number to match, so the list stays an unordered one for those.
 *
 * Each entry goes through `inlineMarkdownToHtml` rather than a plain
 * `escapeHtml` — `renderBibliographyEntry`'s own `*italic*` markers (APA/
 * MLA/Chicago all italicize a venue or standalone title) need resolving
 * into real `<em>` tags; `inlineMarkdownToHtml` does that *and* escapes
 * everything else exactly the way `escapeHtml` alone used to.
 */
export function referencesHtml(nodeMap: Map<string, EssayNode>, sources: Map<string, Source>, style: BibliographyStyle = 'plain', numbered: boolean = false, opts: TrailingFieldsOptions = {}): string {
  return referencesHtmlFromCited(citedSources(nodeMap, sources), style, numbered, opts)
}
