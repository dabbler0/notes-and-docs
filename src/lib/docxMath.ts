/**
 * Turns one already-rendered KaTeX equation (a `.katex`/`.katex-display`
 * element's own `outerHTML`, exactly as `renderMathHtml`/`markdownToHtml`
 * produced it — see that module's own doc comment) into an SVG image
 * `docxExport.ts` can embed, for `.docx`'s own equation handling: `.docx`
 * has no equivalent of a browser rendering live HTML/CSS inline, and
 * converting LaTeX into Word's own native OMML equation format isn't
 * attempted here at all (no accessible, trustworthy converter for
 * arbitrary LaTeX exists to lean on, and hand-rolling one is its own
 * multi-month project) — reproducing exactly what the app already
 * renders everywhere else keeps every export format visually consistent
 * with the live editor, at the cost of an equation that isn't natively
 * editable in Word, which is the trade-off "preserve equations as closely
 * as possible" actually calls for here.
 *
 * The obvious way to get *some* kind of image out of rendered HTML — an
 * SVG `<foreignObject>` wrapping it, loaded into an `<img>` and drawn to a
 * `<canvas>` — turns out to be a dead end for embedding in a `.docx`
 * specifically, for two separate reasons each confirmed directly rather
 * than assumed:
 *
 * - Reading pixels back out of that canvas throws `SecurityError: Tainted
 *   canvases may not be exported`, unconditionally: the Canvas spec marks
 *   an SVG image "not origin-clean" the moment it contains a
 *   `foreignObject`, regardless of same-origin-ness or embedded fonts,
 *   since the HTML it wraps isn't something the canvas pixel model can
 *   audit the way it can a plain `<img>`.
 * - Even sidestepping that (embedding the `foreignObject` SVG directly,
 *   via `docx`'s own `ImageRun` `type: "svg"`, rather than ever
 *   rasterizing it) doesn't help either: confirmed directly, LibreOffice
 *   renders that kind of SVG as a blank box. A plain SVG with only
 *   `<text>`/`<rect>`/`<path>` elements (no `foreignObject`), by contrast
 *   — including one using a custom embedded `@font-face`, confirmed
 *   directly too — renders correctly. Vanishingly few embedded SVG
 *   renderers implement `foreignObject` at all (it means embedding an
 *   actual HTML layout engine), and there's no real reason to expect
 *   Word's own one does either where LibreOffice's doesn't.
 *
 * So this walks the equation's own *already laid out* DOM (mounted live
 * in the page first — see `rasterizeKatexEquation`'s own doc comment) and
 * rebuilds it as a plain SVG by hand: one `<text>` per run of real text
 * (positioned from `Range.getClientRects()`, styled from
 * `getComputedStyle()` — KaTeX's own CSS classes each resolve to exactly
 * one concrete `font-family`/`font-style`/`font-weight`, confirmed by
 * reading `katex.min.css` directly, so there's no ambiguous fallback list
 * to resolve), one `<rect>` for a border-drawn rule (a fraction bar, an
 * overline — KaTeX draws these as an empty element's own CSS
 * `border-top`) or a background fill (`\colorbox`), and KaTeX's own
 * already-real, already-safe nested `<svg>` elements (radical signs and a
 * few other symbols) copied straight through, repositioned to where they
 * actually rendered. Not a pixel-perfect reproduction — a `<text>`
 * element's own baseline is approximated from its bounding box rather
 * than read from real font metrics, so a tall or deeply-nested equation
 * can come out with text very slightly off its exact baseline — but close
 * enough to read correctly for the ordinary equations (arithmetic,
 * fractions, exponents, radicals, Greek letters) this is actually for.
 */

const BASELINE_RATIO = 0.8 // see this file's own top doc comment on why this is an approximation, not exact font metrics

function escapeXmlText(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}
function escapeXmlAttr(s: string): string {
  return escapeXmlText(s).replace(/"/g, '&quot;')
}

/** Builds the `<text>`/`<rect>`/`<svg>` body (not the outer `<svg>` wrapper, which `rasterizeKatexEquation` adds once it also knows the overall size) for one already-mounted, already-laid-out KaTeX subtree — see this file's own top doc comment for the general approach. */
function katexDomToSvgBody(root: HTMLElement): string {
  const rootRect = root.getBoundingClientRect()
  const parts: string[] = []

  function walkText(node: Text) {
    const text = node.textContent
    if (!text || !text.trim()) return
    const parentEl = node.parentElement
    if (!parentEl || parentEl.closest('.katex-mathml')) return // the visually-hidden MathML annotation tree (accessibility only) — never actually shown, so never worth drawing
    const style = getComputedStyle(parentEl)
    if (style.visibility === 'hidden') return
    const range = document.createRange()
    range.selectNodeContents(node)
    const fontFamily = style.fontFamily.replace(/['"]/g, '')
    const fontSize = parseFloat(style.fontSize)
    for (const rect of Array.from(range.getClientRects())) {
      if (rect.width <= 0 || rect.height <= 0) continue
      const x = rect.left - rootRect.left
      const y = rect.top - rootRect.top + fontSize * BASELINE_RATIO
      parts.push(
        `<text x="${x.toFixed(2)}" y="${y.toFixed(2)}" font-family="${escapeXmlAttr(fontFamily)}" font-size="${fontSize.toFixed(2)}" font-style="${style.fontStyle}" font-weight="${style.fontWeight}" fill="${style.color}">${escapeXmlText(text)}</text>`,
      )
    }
  }

  function walkElement(el: Element) {
    if (el.closest('.katex-mathml')) return
    if (el.tagName.toLowerCase() === 'svg') {
      // KaTeX's own embedded SVG (radical signs, a handful of other
      // symbols) — already real, foreignObject-free SVG; copy its own
      // markup through directly rather than trying to redraw it as text,
      // repositioned/resized to wherever it actually ended up rendering.
      const rect = el.getBoundingClientRect()
      if (rect.width > 0 && rect.height > 0) {
        const viewBox = el.getAttribute('viewBox')
        const x = rect.left - rootRect.left
        const y = rect.top - rootRect.top
        parts.push(`<svg x="${x.toFixed(2)}" y="${y.toFixed(2)}" width="${rect.width.toFixed(2)}" height="${rect.height.toFixed(2)}"${viewBox ? ` viewBox="${escapeXmlAttr(viewBox)}" preserveAspectRatio="none"` : ''}>${el.innerHTML}</svg>`)
      }
      return // its own children are part of that copied markup, not walked again as generic elements
    }
    const style = getComputedStyle(el)
    // A fraction bar / overline / similar rule — KaTeX draws these as a
    // plain empty element with a CSS border, never real border-having
    // prose content, so unconditionally drawing one for *any* element
    // with a visible top border never collides with ordinary text runs.
    const borderTopWidth = parseFloat(style.borderTopWidth)
    if (style.borderTopStyle !== 'none' && borderTopWidth > 0) {
      const rect = el.getBoundingClientRect()
      if (rect.width > 0) {
        const x = rect.left - rootRect.left
        const y = rect.top - rootRect.top
        parts.push(`<rect x="${x.toFixed(2)}" y="${y.toFixed(2)}" width="${rect.width.toFixed(2)}" height="${Math.max(1, borderTopWidth).toFixed(2)}" fill="${style.borderTopColor}"/>`)
      }
    }
    // A background fill (`\colorbox`, `\fcolorbox`) — skipped for the
    // outermost `.katex`/`.katex-display` root as a precaution, since
    // nothing meaningful should ever paint the equation's own full outer
    // box solid, only an inner, deliberately-colored span.
    const bg = style.backgroundColor
    if (bg && bg !== 'rgba(0, 0, 0, 0)' && bg !== 'transparent' && !el.classList.contains('katex') && !el.classList.contains('katex-display')) {
      const rect = el.getBoundingClientRect()
      if (rect.width > 0 && rect.height > 0) {
        const x = rect.left - rootRect.left
        const y = rect.top - rootRect.top
        parts.push(`<rect x="${x.toFixed(2)}" y="${y.toFixed(2)}" width="${rect.width.toFixed(2)}" height="${rect.height.toFixed(2)}" fill="${bg}"/>`)
      }
    }
    for (const child of Array.from(el.childNodes)) walk(child)
  }

  function walk(node: Node) {
    if (node.nodeType === Node.TEXT_NODE) walkText(node as Text)
    else if (node.nodeType === Node.ELEMENT_NODE) walkElement(node as Element)
  }
  walk(root)
  return parts.join('')
}

export interface RasterizedEquation {
  /** A self-contained `image/svg+xml` data URI — KaTeX's own fonts embedded (`docxMathFonts.ts`), sized and positioned to match the live rendering exactly (see this file's own top doc comment on the one respect in which that isn't quite exact). */
  svgDataUri: string
  /** The OOXML-mandated non-SVG fallback image, required alongside any SVG `ImageRun` for a reader that predates SVG support — Word itself never actually shows it. A plain canvas-drawn rendering of the equation's own raw LaTeX source as literal text (pulled from KaTeX's own MathML annotation, always present in `renderMathHtml`'s output), not a rasterization of the typeset equation — unlike the main SVG, that's genuinely unreachable here (see this file's own top doc comment on why a canvas can't read pixels back out of typeset HTML at all), and it exists only for the rare reader that can't use the real SVG anyway. */
  fallbackPngDataUri: string
  fallbackWidthPx: number
  fallbackHeightPx: number
  /** The equation's own real, typeset dimensions, in CSS px at the font-size it was rendered at — what `ImageRun`'s own `transformation.width/height` should use; `fallbackWidthPx`/`fallbackHeightPx` are the separate, usually differently-sized, plain-text fallback's own size. */
  widthPx: number
  heightPx: number
}

const FALLBACK_FONT_SIZE = 14
const FALLBACK_PADDING = 6

/** The raw LaTeX source behind an already-rendered KaTeX element — recovered from its own MathML annotation (`renderMathHtml` always includes one), not re-derived or stored separately anywhere. */
function latexSourceFromKatexHtml(katexHtml: string): string {
  const doc = new DOMParser().parseFromString(katexHtml, 'text/html')
  return doc.querySelector('annotation[encoding="application/x-tex"]')?.textContent?.trim() ?? '[equation]'
}

/** A plain, origin-clean (no tainting — see this file's own top doc comment) canvas rendering of `text`, for the OOXML-mandated non-SVG fallback image. Not a typeset equation — just its own raw LaTeX source as literal monospace text, wrapped to a sensible width. */
function renderFallbackPng(text: string): { dataUri: string; widthPx: number; heightPx: number } {
  const measurer = document.createElement('canvas').getContext('2d')!
  measurer.font = `${FALLBACK_FONT_SIZE}px monospace`
  const maxWidth = 480
  const words = text.split(/\s+/)
  const lines: string[] = []
  let current = ''
  for (const word of words) {
    const candidate = current ? `${current} ${word}` : word
    if (measurer.measureText(candidate).width > maxWidth && current) {
      lines.push(current)
      current = word
    } else {
      current = candidate
    }
  }
  if (current) lines.push(current)
  if (lines.length === 0) lines.push(text)

  const lineHeight = FALLBACK_FONT_SIZE * 1.3
  const widthPx = Math.max(1, Math.ceil(Math.max(...lines.map((l) => measurer.measureText(l).width)) + FALLBACK_PADDING * 2))
  const heightPx = Math.max(1, Math.ceil(lines.length * lineHeight + FALLBACK_PADDING * 2))

  const canvas = document.createElement('canvas')
  const scale = 2
  canvas.width = widthPx * scale
  canvas.height = heightPx * scale
  const ctx = canvas.getContext('2d')!
  ctx.scale(scale, scale)
  ctx.fillStyle = '#ffffff'
  ctx.fillRect(0, 0, widthPx, heightPx)
  ctx.fillStyle = '#000000'
  ctx.font = `${FALLBACK_FONT_SIZE}px monospace`
  ctx.textBaseline = 'top'
  lines.forEach((line, i) => ctx.fillText(line, FALLBACK_PADDING, FALLBACK_PADDING + i * lineHeight))
  return { dataUri: canvas.toDataURL('image/png'), widthPx, heightPx }
}

/**
 * `fontSizePx` is the equation's own font-size *in the final document* —
 * KaTeX sizes everything relative to its container's `font-size` (`em`s
 * throughout), so this has to match the manuscript body/footnote text size
 * it's being dropped into, or the equation comes out a visibly different
 * size than the surrounding text.
 *
 * Mounts `katexHtml` into the live page first (a `position: fixed` host
 * well off-screen, not `display: none` — an element that never lays out
 * at all has no real size or glyph positions to read back) so the real,
 * already-loaded `katex.min.css` (`main.tsx`) lays it out exactly as it
 * would anywhere else in the app, with no font-loading race to wait out —
 * `katexDomToSvgBody` then reads that live layout directly, and
 * `docxMathFonts.ts`'s own self-contained stylesheet is only needed on
 * the *output* SVG, for whatever actually ends up opening the `.docx`.
 */
export async function rasterizeKatexHtml(katexHtml: string, fontSizePx: number): Promise<RasterizedEquation> {
  const host = document.createElement('div')
  host.style.cssText = `position:fixed; left:-99999px; top:0; white-space:nowrap; display:inline-block; font-size:${fontSizePx}px; line-height:normal;`
  host.innerHTML = katexHtml
  document.body.appendChild(host)
  let widthPx: number
  let heightPx: number
  let svgBody: string
  try {
    if (document.fonts?.ready) await document.fonts.ready
    const rect = host.getBoundingClientRect()
    widthPx = Math.max(1, Math.ceil(rect.width))
    heightPx = Math.max(1, Math.ceil(rect.height))
    svgBody = katexDomToSvgBody(host)
  } finally {
    host.remove()
  }

  const { selfContainedKatexCss } = await import('./docxMathFonts')
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${widthPx}" height="${heightPx}" viewBox="0 0 ${widthPx} ${heightPx}"><style>${selfContainedKatexCss()}</style>${svgBody}</svg>`
  const svgDataUri = `data:image/svg+xml;base64,${btoa(unescape(encodeURIComponent(svg)))}`

  const fallback = renderFallbackPng(latexSourceFromKatexHtml(katexHtml))
  return { svgDataUri, fallbackPngDataUri: fallback.dataUri, fallbackWidthPx: fallback.widthPx, fallbackHeightPx: fallback.heightPx, widthPx, heightPx }
}
