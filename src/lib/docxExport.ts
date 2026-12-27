/**
 * Turns an essay into a `.docx` file, formatted to read like a real,
 * 12pt/1in-margin/double-spaced `amsart` LaTeX article: "Manuscript" print
 * mode's own typography (`ExportDialog.tsx`'s double-spaced, footnote-
 * citation PDF export — same Times New Roman 12pt body / 10pt footnotes,
 * `MANUSCRIPT.*` below; Word's own default body font is nowhere close, and
 * the page-count parity this feature is explicitly for depends on getting
 * these two sizes right, not just "a serif font"), same 1in margins, same
 * double line-spacing, the same footnote-placed, author-year citations
 * plus a References list in whichever `BibliographyStyle` is already
 * selected — combined with "Mathlike" mode's own heading/section
 * treatment (`applyMathlikeHeadings`): the title, a root-level `\section`,
 * and "References" are centered, all-caps, and body-size rather than a
 * bigger heading font (`HEADING_SIZE_HALF_PT`'s own doc comment); a
 * subsection becomes a bold run-in lead folded into its own paragraph,
 * full decimal number and period included, with no separate heading
 * element or extra spacing; and ordinary paragraphs get a first-line
 * indent, except the one a subsection's own run-in lead was folded into.
 *
 * Deliberately reuses that *exact* PDF pipeline rather than walking the
 * essay's own document model a third time (LaTeX export already does it
 * once, Markdown/PDF export does it a second time): `pmEssayToMarkdown`/
 * `essayToMarkdown` with `citationOptions` forced to `{style:
 * 'author-year', placement: 'footnote'}` (manuscript mode's own default,
 * and not reconsidered here — see this module's own doc comment on
 * `buildManuscriptBodyHtml` for why docx hard-codes it rather than
 * following whatever citation settings happen to be selected for the
 * *other* formats), through `markdownToHtml`/`addPrintChrome`/
 * `moveFootnoteCitationsPastPeriod`/`ensureCitationSpacing`/
 * `addAuthorAttribution`/`pmReferencesHtml`/`applyMathlikeHeadings` exactly
 * as `exportPdf` already calls them for its own "Mathlike" mode. What's
 * left for this module is turning *that* already-built HTML into `docx`
 * library calls — one well-scoped problem (a DOM walk) instead of three
 * different "what does the document actually say" implementations to
 * keep in sync.
 *
 * Equations: see `docxMath.ts`'s own doc comment — rasterized (as an
 * embedded SVG, with a plain-text PNG fallback) rather than converted to
 * Word's native OMML format, which has no accessible, trustworthy
 * LaTeX-to-OMML converter to lean on.
 */
import {
  AlignmentType,
  BorderStyle,
  Document,
  ExternalHyperlink,
  FootnoteReferenceRun,
  HeadingLevel,
  ImageRun,
  Packer,
  Paragraph,
  Table,
  TableCell,
  TableRow,
  TextRun,
  convertInchesToTwip,
  type IRunOptions,
  type ParagraphChild,
} from 'docx'
import {
  addAuthorAttribution,
  addPrintChrome,
  applyMathlikeHeadings,
  collectUsedSourceIds,
  citedSources,
  essayToMarkdown,
  ensureCitationSpacing,
  markdownToHtml,
  moveFootnoteCitationsPastPeriod,
  pmCitedSources,
  pmEssayToMarkdown,
  pmReferencesHtml,
  referencesHtml,
  type BibliographyStyle,
} from './export'
import { rasterizeKatexHtml } from './docxMath'
import type { Node as PMNode } from 'prosemirror-model'
import type { Essay, EssayNode, Source } from '../models/types'

/** Manuscript mode's own typography, as plain numbers `docx` wants them in — half-points for font sizes (Word's own unit for `w:sz`), twentieths-of-a-point ("twips") for line spacing (`240` is single spacing). Kept as one small, named block specifically because "the total page number should approximately match" lives or dies on the body size/line-spacing numbers, the same values `ExportDialog.tsx`'s own manuscript CSS uses (`body{line-height:2}`, default 16px/12pt body text) — not a close guess at "a manuscript-ish look". Footnotes deliberately diverge from the PDF path's own `.pagedjs-footnote{font-size:0.85em; line-height:1.4}` on *line-height* specifically (10pt stays 10pt either way) — a real Word footnote area reads as single-spaced, and 1.4x looked wrong sitting right under Word's own single-line footnote separator. */
const MANUSCRIPT = {
  font: 'Times New Roman',
  bodySizeHalfPt: 24, // 12pt
  footnoteSizeHalfPt: 20, // 10pt — real footnotes, footnote-placed citations, and the "thanks" author note (all rendered as real Word footnotes, so all three share this one style)
  bodyLine: 480, // double-spaced (240 = single)
  footnoteLine: 240, // single-spaced, same reasoning as the References list below — a double- (or even 1.4x-) spaced footnote area looks wrong next to Word's own single-line footnote separator
  smallSizeHalfPt: 22, // 12pt * 0.92, rounded — the abstract/venue/date lines' own smaller size (`.print-abstract/.print-venue/.print-date{font-size:0.92em}`)
}

/**
 * Heading sizes, in half-points (same unit as `MANUSCRIPT.bodySizeHalfPt`).
 * The title (h1) and a root-level `\section` (h2 — "References" included,
 * see `convertReferencesSection`) are deliberately the *same* size as body
 * text, not a browser-default-sized heading — an `amsart` article's own
 * `\maketitle`/`\section` read that way (bold/centered/caps carries the
 * emphasis, not a bigger font), and `ExportDialog.tsx`'s own mathlike print
 * CSS makes the same choice (`h1, h2 { font-size: 1em; }`) for the PDF
 * path. h3-h6 never actually reach `headingDefaults` any more — every
 * subsection becomes a same-size bold run-in via `applyMathlikeHeadings`
 * before the DOM walk even starts — so these are dead weight kept only so
 * a stray, deeper-than-expected heading degrades to *something* reasonable
 * rather than a crash.
 */
const HEADING_SIZE_HALF_PT = [24, 24, 28, 24, 20, 16] // h1, h2 == MANUSCRIPT.bodySizeHalfPt; h3-h6 unused, see above

const PAGE_MARGIN_TWIPS = convertInchesToTwip(1)
const ABSTRACT_INDENT_TWIPS = convertInchesToTwip(0.5) // approximates manuscript CSS's own `.print-abstract{margin:0 8%}` at a US Letter page's own 6.5in text width
const BLOCKQUOTE_INDENT_TWIPS = convertInchesToTwip(0.4)
const LIST_HANGING_INDENT_TWIPS = convertInchesToTwip(0.3)
const PARAGRAPH_FIRST_LINE_INDENT_TWIPS = convertInchesToTwip(0.5) // amsart's own \parindent-ish first-line indent on ordinary body paragraphs

export interface DocxAuthorOptions {
  name: string
  affiliation?: string
  authorNote?: string
  venue?: string
  /** `Essay.date`'s own raw stored value (an `<input type="date">`'s "YYYY-MM-DD", or left unset) — passed straight through to `addAuthorAttribution`, which resolves it to a real display string (`attributionDateText`, defaulting to today when unset) itself; a caller that's already formatted this into display text would end up handing that back through `attributionDateText` a second time and getting "Invalid Date" out. */
  date?: string
}

export interface DocxExportOptions {
  bibliographyStyle: BibliographyStyle
  includeUrlWhenDoi: boolean
  author?: DocxAuthorOptions
}

/**
 * Builds exactly the same body HTML `exportPdf`'s own manuscript mode
 * does — `citationOptions` hard-coded to manuscript's own default
 * (`{style: 'author-year', placement: 'footnote'}`), not whatever
 * `citationStyle`/`citationPlacement` the dialog's shared selects
 * currently hold for the *other* export formats: "formatting as close as
 * possible to manuscript formatting" means manuscript's own citation
 * convention specifically, the one thing the "Manuscript" PDF mode is
 * named for (`<option value="manuscript">Manuscript (double-spaced,
 * footnote citations)</option>`), not whichever citation style happens to
 * be selected. `bibliographyStyle`/`includeUrlWhenDoi` — which apply
 * uniformly across every export format already, with no per-mode default
 * of their own — are the one part of this still taken from the dialog's
 * shared settings.
 */
function buildManuscriptBodyHtml(essay: Essay, nodeMap: Map<string, EssayNode> | undefined, doc: PMNode | null | undefined, sources: Map<string, Source>, opts: DocxExportOptions): string {
  const orderedSourceIds = (doc ? pmCitedSources(doc, sources) : citedSources(nodeMap!, sources)).map((s) => s.id)
  const base = { style: 'author-year' as const, placement: 'footnote' as const, orderedSourceIds, bibliographyStyle: opts.bibliographyStyle }
  const md = doc ? pmEssayToMarkdown(essay.title, doc, sources, { citationOptions: base }) : essayToMarkdown(essay, nodeMap!, { citationOptions: { ...base, sources } })
  let bodyHtml = addPrintChrome(markdownToHtml(md))
  bodyHtml = moveFootnoteCitationsPastPeriod(bodyHtml)
  bodyHtml = ensureCitationSpacing(bodyHtml)
  if (opts.author?.name) bodyHtml = addAuthorAttribution(bodyHtml, opts.author.name, { authorNote: opts.author.authorNote, affiliation: opts.author.affiliation, venue: opts.author.venue, date: opts.author.date })
  bodyHtml += doc ? pmReferencesHtml(doc, sources, opts.bibliographyStyle, false, { includeUrlWhenDoi: opts.includeUrlWhenDoi }) : referencesHtml(nodeMap!, sources, opts.bibliographyStyle, false, { includeUrlWhenDoi: opts.includeUrlWhenDoi })
  // Mathlike PDF mode's own `\subsection`-style treatment (ExportDialog.tsx),
  // reused here too — a root-level `\section` already gets its own
  // centered-all-caps styling directly in this module's own heading/run
  // defaults below, so the combination of the two matches a real `amsart`
  // article's own heading hierarchy, not just Manuscript's typography.
  bodyHtml = applyMathlikeHeadings(bodyHtml)
  return bodyHtml
}

/** Every `<li id="fn-...">` from `markdownToHtml`'s own trailing `<ol class="print-footnotes">` — each `sup.print-footnote-ref` marker's real content, looked up by the label in its own `href="#fn-<label>"`. The `<ol>` itself is never walked as visible body content (see `convertBlocks`) — only ever read through this map. */
function collectFootnoteContent(doc: Document2): Map<string, Element> {
  const map = new Map<string, Element>()
  for (const li of Array.from(doc.querySelectorAll('ol.print-footnotes > li[id]'))) {
    const id = li.id.replace(/^fn-/, '')
    map.set(id, li)
  }
  return map
}

// `Document` is both this module's own import (the docx library's `Document`
// class) and the global DOM `Document` interface — aliased so a plain HTML
// walk can still talk about the latter by name.
type Document2 = globalThis.Document

interface WalkCtx {
  footnotesById: Map<string, Element>
  /** The font-size (CSS px) equations should rasterize at in whatever context is currently being walked — body text, the smaller abstract/venue/date size, or footnote text — so an equation embedded in a footnote doesn't come out visibly larger than the footnote text around it. */
  equationFontSizePx: number
  /** Bumped once per top-level list, so two separate `<ul>`/`<ol>`s elsewhere in the document don't look like one continuous list (not that numbering visibly depends on this — see `convertList`'s own doc comment — just kept for a future real Word-numbering implementation to have an obvious place to hang per-list state off of). */
  listCounter: { next: number }
  /**
   * Direct (inline) font/size/all-caps to stamp on every `TextRun` built
   * while this context is active, instead of leaving them to inherit a
   * named style. `children2` (footnote content) sets this for the same
   * reason explained there: a real footnote's own paragraphs/runs, as
   * `docx`/real Word write them, carry no explicit `w:pStyle`/`w:rStyle`
   * reference at all — relying entirely on a reader resolving unstyled
   * content inside `footnotes.xml` against the "FootnoteText"/
   * "FootnoteTextChar" style *implicitly*, a real but easy-to-miss OOXML
   * convention (spec'd for the footnotes/endnotes parts specifically,
   * unlike the document body's own implicit "Normal"). Word and
   * LibreOffice both honor it; Google Docs' own importer is not confirmed
   * to — direct run-level formatting sidesteps the question entirely
   * rather than betting the footnote's own font size/line-spacing on any
   * particular importer's style resolution. `convertBlocks`/
   * `convertReferencesSection` set it too, for a root-level `\section`/
   * the title/"References" (`allCaps: true`, body-size `size`) — same
   * belt-and-suspenders reasoning on top of this module's own named
   * `heading1`/`heading2` style definitions (below), not just `size`/`font`.
   */
  textRunDefaults?: { font: string; size: number; allCaps?: boolean }
}

const PT_TO_PX = 96 / 72

/** Word's own half-point font size (what every `MANUSCRIPT.*SizeHalfPt` constant is) converted to CSS px — what `rasterizeKatexHtml` actually wants, since KaTeX sizes everything in `em`s of its container's `font-size`. */
function halfPtToPx(halfPt: number): number {
  return (halfPt / 2) * PT_TO_PX
}

/** One equation (`.katex`/`.katex-display`) rasterized and ready to embed — `docxMath.ts`'s own `rasterizeKatexHtml`, wrapped so every call site here can just say "give me the runs/paragraph for this element" without repeating the SVG-plus-fallback `ImageRun` construction. */
async function equationImageRun(el: Element, fontSizePx: number): Promise<ImageRun> {
  const r = await rasterizeKatexHtml(el.outerHTML, fontSizePx)
  return new ImageRun({
    type: 'svg',
    data: r.svgDataUri,
    fallback: { type: 'png', data: r.fallbackPngDataUri, transformation: { width: r.fallbackWidthPx, height: r.fallbackHeightPx } },
    transformation: { width: r.widthPx, height: r.heightPx },
  } as unknown as ConstructorParameters<typeof ImageRun>[0])
}

/** Inline formatting marks threaded down through a recursive `convertInline` walk — `bold`/`italics`/`underline` each just `true`/`false`, since nothing here ever needs more than "on or off" (no color, no font-size change) the way `inlineHtmlToLatex`'s own `ctx` doesn't either. */
interface InlineMarks {
  bold?: boolean
  italics?: boolean
  underline?: boolean
}

async function convertInline(node: Node, marks: InlineMarks, ctx: WalkCtx): Promise<ParagraphChild[]> {
  if (node.nodeType === Node.TEXT_NODE) {
    const text = node.textContent ?? ''
    if (!text) return []
    const run: IRunOptions = {
      text,
      bold: marks.bold,
      italics: marks.italics,
      underline: marks.underline ? {} : undefined,
      font: ctx.textRunDefaults?.font,
      size: ctx.textRunDefaults?.size,
      allCaps: ctx.textRunDefaults?.allCaps,
    }
    return [new TextRun(run)]
  }
  if (node.nodeType !== Node.ELEMENT_NODE) return []
  const el = node as Element
  const tag = el.tagName.toLowerCase()
  const children = async (m: InlineMarks) => {
    const out: ParagraphChild[] = []
    for (const child of Array.from(el.childNodes)) out.push(...(await convertInline(child, m, ctx)))
    return out
  }
  if (tag === 'strong' || tag === 'b') return children({ ...marks, bold: true })
  if (tag === 'em' || tag === 'i') return children({ ...marks, italics: true })
  if (tag === 'u') return children({ ...marks, underline: true })
  if (tag === 'br') return [new TextRun({ text: '', break: 1, font: ctx.textRunDefaults?.font, size: ctx.textRunDefaults?.size, allCaps: ctx.textRunDefaults?.allCaps })]
  if (tag === 'a') {
    const href = el.getAttribute('href')
    const inner = await children(marks)
    if (!href) return inner
    return [
      new ExternalHyperlink({
        link: href,
        children: inner.length ? inner : [new TextRun({ text: href, font: ctx.textRunDefaults?.font, size: ctx.textRunDefaults?.size, allCaps: ctx.textRunDefaults?.allCaps })],
      }),
    ]
  }
  if (tag === 'sup' && el.classList.contains('print-footnote-ref')) {
    const a = el.querySelector('a[href^="#fn-"]')
    const label = a?.getAttribute('href')?.replace(/^#fn-/, '')
    const li = label ? ctx.footnotesById.get(label) : undefined
    const footnoteRunDefaults = { font: MANUSCRIPT.font, size: MANUSCRIPT.footnoteSizeHalfPt }
    const footnoteChildren: ParagraphChild[] = li ? await children2(li, ctx) : [new TextRun({ text: '?', ...footnoteRunDefaults })]
    return [
      new FootnoteReferenceRun({
        children: [
          new Paragraph({
            // `style` (an explicit `w:pStyle`/named-style reference) plus
            // direct `spacing`/per-run `font`/`size` below — belt and
            // suspenders, since a real footnote's own paragraph/runs
            // otherwise carry no explicit style reference at all, relying
            // on an OOXML convention (see `WalkCtx.textRunDefaults`'s own
            // doc comment) not every reader is confirmed to implement.
            style: 'FootnoteText',
            spacing: { line: MANUSCRIPT.footnoteLine, lineRule: 'auto', after: 0 },
            children: footnoteChildren.length ? footnoteChildren : [new TextRun({ text: '', ...footnoteRunDefaults })],
          }),
        ],
      }),
    ]
  }
  if ((tag === 'span' && el.classList.contains('katex')) || (tag === 'span' && el.classList.contains('katex-display'))) {
    return [await equationImageRun(el, ctx.equationFontSizePx)]
  }
  // Unrecognized inline element (shouldn't normally occur in this app's own
  // generated HTML) — best-effort degrade: keep its text content, the same
  // "lose the specific effect, keep the text" choice `convertInline` in
  // `latexImport.ts` makes for an unknown LaTeX command.
  return children(marks)
}

/** A footnote's own `<li>` content is always plain inline markup (see `markdownToHtml`'s own footnote-definition handling: `<li id="fn-${label}">${inlineMarkdownToHtml(...)}</li>`, never block-level tags) — walked directly into one footnote paragraph's worth of runs, at the smaller footnote font-size context. */
async function children2(li: Element, ctx: WalkCtx): Promise<ParagraphChild[]> {
  const footnoteCtx: WalkCtx = {
    ...ctx,
    equationFontSizePx: halfPtToPx(MANUSCRIPT.footnoteSizeHalfPt),
    textRunDefaults: { font: MANUSCRIPT.font, size: MANUSCRIPT.footnoteSizeHalfPt },
  }
  const out: ParagraphChild[] = []
  for (const child of Array.from(li.childNodes)) out.push(...(await convertInline(child, {}, footnoteCtx)))
  return out
}

function headingParagraph(level: number, children: ParagraphChild[], withRuleBorder: boolean): Paragraph {
  const headingLevels = [HeadingLevel.HEADING_1, HeadingLevel.HEADING_2, HeadingLevel.HEADING_3, HeadingLevel.HEADING_4, HeadingLevel.HEADING_5, HeadingLevel.HEADING_6]
  // Centered directly on the paragraph too, not just via the named
  // heading1/heading2 style below — belt and suspenders, same reasoning as
  // `WalkCtx.textRunDefaults`'s own doc comment for footnotes: direct
  // formatting doesn't depend on a reader resolving a named style at all.
  return new Paragraph({
    heading: headingLevels[Math.min(level, 6) - 1],
    alignment: level <= 2 ? AlignmentType.CENTER : undefined,
    children,
    border: withRuleBorder ? { bottom: { style: BorderStyle.SINGLE, size: level === 1 ? 32 : 8, color: level === 1 ? '1A1A1A' : 'BBBBBB', space: 8 } } : undefined,
  })
}

/** `ul`/`ol` -> one paragraph per `<li>`, each starting with a manually-written "• "/"N. " prefix rather than Word's own native list numbering — the same simplification `pmMigration.ts`'s own footnote-flattening already makes for a list nested inside a footnote (`out.push({type:'text', text: tag === 'ol' ? \`${n++}. \` : '• '})`), here applied everywhere a list appears: a one-shot export has no ongoing "renumber if reordered" need real Word numbering exists for, and a plain text prefix sidesteps an entire extra layer of the OOXML numbering schema for no visible difference in the output. */
async function convertList(listEl: Element, ctx: WalkCtx, indentLevel: number): Promise<Paragraph[]> {
  const ordered = listEl.tagName.toLowerCase() === 'ol'
  const out: Paragraph[] = []
  let n = 1
  for (const li of Array.from(listEl.children)) {
    if (li.tagName.toLowerCase() !== 'li') continue
    const inlineChildren: ParagraphChild[] = []
    const nestedLists: Element[] = []
    for (const child of Array.from(li.childNodes)) {
      const childTag = child.nodeType === Node.ELEMENT_NODE ? (child as Element).tagName.toLowerCase() : ''
      if (childTag === 'ul' || childTag === 'ol') nestedLists.push(child as Element)
      else inlineChildren.push(...(await convertInline(child, {}, ctx)))
    }
    const prefix = ordered ? `${n++}. ` : '• '
    out.push(
      new Paragraph({
        children: [new TextRun(prefix), ...inlineChildren],
        indent: { left: LIST_HANGING_INDENT_TWIPS * (indentLevel + 1), hanging: LIST_HANGING_INDENT_TWIPS },
      }),
    )
    for (const nested of nestedLists) out.push(...(await convertList(nested, ctx, indentLevel + 1)))
  }
  return out
}

async function convertTable(tableEl: Element, ctx: WalkCtx): Promise<Table> {
  const rows: TableRow[] = []
  for (const tr of Array.from(tableEl.querySelectorAll('tr'))) {
    const cells: TableCell[] = []
    for (const cell of Array.from(tr.children)) {
      if (cell.tagName.toLowerCase() !== 'td' && cell.tagName.toLowerCase() !== 'th') continue
      const bold = cell.tagName.toLowerCase() === 'th'
      const runs: ParagraphChild[] = []
      for (const child of Array.from(cell.childNodes)) runs.push(...(await convertInline(child, { bold }, ctx)))
      const borderSide = { style: BorderStyle.SINGLE, size: 4, color: '999999' } as const
      cells.push(new TableCell({ children: [new Paragraph({ children: runs })], borders: { top: borderSide, bottom: borderSide, left: borderSide, right: borderSide } }))
    }
    rows.push(new TableRow({ children: cells }))
  }
  return new Table({ rows })
}

/** Walks the manuscript body's own top-level block elements into `docx` paragraphs/tables/images, in document order — `h1`…`h6` (with `addPrintChrome`'s own numbering already baked into their text), `p`, `blockquote`, `ul`/`ol`, `table`, `div.print-abstract`, the trailing `h2.print-references-heading` + its `ul`/`ol.print-references-list`, a top-level `span.katex-display` (a display equation sitting on its own, the same way `markdownToHtml` emits one — never nested inside a `<p>`), and `hr` (consumed as a border on the heading right before it, not its own paragraph — see `headingParagraph`). `ol.print-footnotes` — the trailing footnote-definition list `sup.print-footnote-ref` markers already pull their content from via `ctx.footnotesById` — is the one top-level element deliberately *not* rendered here at all. */
async function convertBlocks(body: Element, ctx: WalkCtx): Promise<(Paragraph | Table)[]> {
  const out: (Paragraph | Table)[] = []
  const children = Array.from(body.children)
  for (let i = 0; i < children.length; i++) {
    const el = children[i]
    const tag = el.tagName.toLowerCase()
    if (/^h[1-6]$/.test(tag)) {
      const level = Number(tag[1])
      const next = children[i + 1]
      // Only the title gets a rule under it — a real amsart `\section`
      // doesn't have one, just the bold centered-caps heading text itself.
      // The `hr.print-section-rule` `addPrintChrome` still emits right
      // after a root-level section heading is simply left unconsumed here
      // and silently dropped by the generic `tag === 'hr'` fallback below.
      const hasRule = !!next && next.tagName.toLowerCase() === 'hr' && next.classList.contains('print-title-rule')
      // The title (h1) and a root-level `\section` (h2) — "References"
      // included, via its own separate `convertReferencesSection` — are
      // all-caps at body size, not whatever size/case their own text
      // content happens to already be; h3+ never reach this branch at all
      // any more (`applyMathlikeHeadings` already folded them into a plain
      // bold run-in paragraph before this walk started).
      const isTopLevel = level <= 2
      const headingCtx: WalkCtx = isTopLevel ? { ...ctx, textRunDefaults: { font: MANUSCRIPT.font, size: MANUSCRIPT.bodySizeHalfPt, allCaps: true } } : ctx
      const inline: ParagraphChild[] = []
      for (const child of Array.from(el.childNodes)) inline.push(...(await convertInline(child, {}, headingCtx)))
      out.push(headingParagraph(level, inline, hasRule))
      if (hasRule) i++ // the <hr> itself became that heading's own border — skip it as a separate node
      continue
    }
    if (tag === 'hr') continue // an <hr> not immediately following a heading (shouldn't occur in this app's own output) — nothing meaningful to render on its own
    if (tag === 'p') {
      const isMeta = el.classList.contains('print-author') || el.classList.contains('print-venue') || el.classList.contains('print-date')
      const isSmall = el.classList.contains('print-venue') || el.classList.contains('print-date')
      const isAuthor = el.classList.contains('print-author')
      // `applyMathlikeHeadings` marks the paragraph a `\subsection`-style
      // run-in lead got folded into with this class — real `amsart`
      // suppresses that paragraph's first-line indent the same way it
      // does right after a `\section` itself, so every *other* ordinary
      // paragraph gets the indent and this one specifically doesn't.
      const isLead = el.classList.contains('mathlike-lead')
      const metaCtx: WalkCtx = isSmall ? { ...ctx, equationFontSizePx: halfPtToPx(MANUSCRIPT.smallSizeHalfPt) } : ctx
      const inline: ParagraphChild[] = []
      for (const child of Array.from(el.childNodes)) inline.push(...(await convertInline(child, { italics: isMeta || undefined }, metaCtx)))
      out.push(
        new Paragraph({
          alignment: isAuthor ? AlignmentType.CENTER : undefined,
          indent: isMeta || isLead ? undefined : { firstLine: PARAGRAPH_FIRST_LINE_INDENT_TWIPS },
          children: inline,
          run: isSmall ? { size: MANUSCRIPT.smallSizeHalfPt } : undefined,
        }),
      )
      continue
    }
    if (tag === 'blockquote') {
      const inline: ParagraphChild[] = []
      for (const child of Array.from(el.childNodes)) inline.push(...(await convertInline(child, {}, ctx)))
      out.push(new Paragraph({ children: inline, indent: { left: BLOCKQUOTE_INDENT_TWIPS, right: BLOCKQUOTE_INDENT_TWIPS } }))
      continue
    }
    // `ol.print-footnotes` must be checked *before* the generic `ul`/`ol`
    // handling right below — it's an `ol` too, so the generic branch would
    // otherwise catch it first and render it as a second, real, visible
    // numbered list (each footnote/citation's own content, a second time)
    // sitting right in the body, on top of it already correctly becoming a
    // real Word footnote via `ctx.footnotesById` — exactly what this
    // function's own doc comment says doesn't happen, and silently didn't
    // actually hold, in every renderer (not a Google Docs-specific quirk):
    // confirmed by unzipping a real generated .docx and finding the same
    // footnote text duplicated in both `document.xml` and `footnotes.xml`.
    if (tag === 'ol' && el.classList.contains('print-footnotes')) continue
    if (tag === 'ul' || tag === 'ol') {
      ctx.listCounter.next++
      out.push(...(await convertList(el, ctx, 0)))
      continue
    }
    if (tag === 'table') {
      out.push(await convertTable(el, ctx))
      continue
    }
    if (tag === 'div' && el.classList.contains('print-abstract')) {
      const abstractCtx: WalkCtx = { ...ctx, equationFontSizePx: halfPtToPx(MANUSCRIPT.smallSizeHalfPt) }
      for (const p of Array.from(el.children)) {
        if (p.tagName.toLowerCase() !== 'p') continue
        const inline: ParagraphChild[] = []
        for (const child of Array.from(p.childNodes)) inline.push(...(await convertInline(child, {}, abstractCtx)))
        out.push(new Paragraph({ children: inline, indent: { left: ABSTRACT_INDENT_TWIPS, right: ABSTRACT_INDENT_TWIPS }, run: { size: MANUSCRIPT.smallSizeHalfPt } }))
      }
      continue
    }
    if (tag === 'span' && el.classList.contains('katex-display')) {
      out.push(new Paragraph({ alignment: AlignmentType.CENTER, children: [await equationImageRun(el, halfPtToPx(MANUSCRIPT.bodySizeHalfPt))] }))
      continue
    }
    // Unrecognized top-level block (shouldn't normally occur) — fall back
    // to its own plain-text paragraph rather than silently dropping it.
    out.push(new Paragraph({ children: [new TextRun(el.textContent ?? '')] }))
  }
  return out
}

/** `h2.print-references-heading` + its `ul`/`ol.print-references-list` (`referencesHtml`/`pmReferencesHtml`, appended after `addPrintChrome` already ran — see that function's own doc comment for why it's deliberately outside the numbering pass) needs its own small pass: `convertBlocks` above treats a bare `h2` as a *numbered* section heading, which this one specifically isn't. */
async function convertReferencesSection(headingEl: Element, listEl: Element, ctx: WalkCtx): Promise<(Paragraph | Table)[]> {
  const out: (Paragraph | Table)[] = []
  const headingChildren: ParagraphChild[] = []
  // "References" is a root-level heading same as any numbered `\section`
  // (see `HEADING_SIZE_HALF_PT`'s own doc comment) — same centered,
  // all-caps, body-size treatment, direct-formatting belt-and-suspenders
  // included.
  const headingCtx: WalkCtx = { ...ctx, textRunDefaults: { font: MANUSCRIPT.font, size: MANUSCRIPT.bodySizeHalfPt, allCaps: true } }
  for (const child of Array.from(headingEl.childNodes)) headingChildren.push(...(await convertInline(child, {}, headingCtx)))
  out.push(new Paragraph({ heading: HeadingLevel.HEADING_2, alignment: AlignmentType.CENTER, children: headingChildren }))
  const refCtx: WalkCtx = { ...ctx, equationFontSizePx: halfPtToPx(MANUSCRIPT.smallSizeHalfPt) }
  for (const li of Array.from(listEl.children)) {
    if (li.tagName.toLowerCase() !== 'li') continue
    const inline: ParagraphChild[] = []
    for (const child of Array.from(li.childNodes)) inline.push(...(await convertInline(child, {}, refCtx)))
    out.push(new Paragraph({ children: inline, indent: { left: LIST_HANGING_INDENT_TWIPS * 3, hanging: LIST_HANGING_INDENT_TWIPS * 3 }, spacing: { line: 240 }, run: { size: MANUSCRIPT.smallSizeHalfPt } }))
  }
  return out
}

export async function essayToDocxBlob(essay: Essay, nodeMap: Map<string, EssayNode> | undefined, doc: PMNode | null | undefined, sources: Map<string, Source>, opts: DocxExportOptions): Promise<Blob> {
  const bodyHtml = buildManuscriptBodyHtml(essay, nodeMap, doc, sources, opts)
  const parsed = new DOMParser().parseFromString(bodyHtml, 'text/html')
  const footnotesById = collectFootnoteContent(parsed)
  const ctx: WalkCtx = { footnotesById, equationFontSizePx: halfPtToPx(MANUSCRIPT.bodySizeHalfPt), listCounter: { next: 0 } }

  // The references heading/list are the body's own very last two top-level
  // elements (everything above builds them in exactly that order, right
  // after `addPrintChrome`'s pass — see `buildManuscriptBodyHtml`) — pulled
  // out and walked separately (`convertReferencesSection`) before the
  // generic pass sees them, since a bare, unmarked `h2` there would
  // otherwise read as a numbered section heading like any other.
  const refHeading = parsed.querySelector('h2.print-references-heading')
  const refList = refHeading?.nextElementSibling
  if (refHeading) refHeading.remove()
  if (refList && (refList.tagName.toLowerCase() === 'ul' || refList.tagName.toLowerCase() === 'ol') && refList.classList.contains('print-references-list')) refList.remove()

  const children = await convertBlocks(parsed.body, ctx)
  if (refHeading && refList) children.push(...(await convertReferencesSection(refHeading, refList, ctx)))

  const headingDefaults = (sizeHalfPt: number, opts: { centered?: boolean; allCaps?: boolean } = {}) => ({
    run: { font: MANUSCRIPT.font, bold: true, size: sizeHalfPt, allCaps: opts.allCaps || undefined },
    paragraph: { alignment: opts.centered ? AlignmentType.CENTER : undefined, spacing: { before: 240, after: 120, line: MANUSCRIPT.bodyLine, lineRule: 'auto' as const } },
  })

  const document = new Document({
    styles: {
      default: {
        document: { run: { font: MANUSCRIPT.font, size: MANUSCRIPT.bodySizeHalfPt }, paragraph: { spacing: { line: MANUSCRIPT.bodyLine, lineRule: 'auto', after: 0 } } },
        // Title (h1) and a root-level `\section`/"References" (h2) are
        // centered, all-caps, body-size — see `HEADING_SIZE_HALF_PT`'s own
        // doc comment for why. `headingParagraph`/`convertReferencesSection`
        // also stamp alignment and `WalkCtx.textRunDefaults` directly on
        // top of these (same belt-and-suspenders reasoning as footnotes).
        heading1: headingDefaults(HEADING_SIZE_HALF_PT[0], { centered: true, allCaps: true }),
        heading2: headingDefaults(HEADING_SIZE_HALF_PT[1], { centered: true, allCaps: true }),
        heading3: headingDefaults(HEADING_SIZE_HALF_PT[2]),
        heading4: headingDefaults(HEADING_SIZE_HALF_PT[3]),
        heading5: headingDefaults(HEADING_SIZE_HALF_PT[4]),
        heading6: headingDefaults(HEADING_SIZE_HALF_PT[5]),
        footnoteText: { run: { font: MANUSCRIPT.font, size: MANUSCRIPT.footnoteSizeHalfPt }, paragraph: { spacing: { line: MANUSCRIPT.footnoteLine, lineRule: 'auto', after: 0 } } },
        footnoteTextChar: { run: { font: MANUSCRIPT.font, size: MANUSCRIPT.footnoteSizeHalfPt } },
        hyperlink: { run: { color: '0000EE', underline: {} } },
      },
    },
    sections: [
      {
        properties: {
          page: {
            size: { width: convertInchesToTwip(8.5), height: convertInchesToTwip(11) },
            margin: { top: PAGE_MARGIN_TWIPS, bottom: PAGE_MARGIN_TWIPS, left: PAGE_MARGIN_TWIPS, right: PAGE_MARGIN_TWIPS },
          },
        },
        children,
      },
    ],
  })

  return Packer.toBlob(document)
}
