/**
 * A fully self-contained copy of KaTeX's own stylesheet — every `@font-face`
 * `url(fonts/KaTeX_*.woff2)` rewritten to the matching font file inlined as
 * a base64 `data:` URI — for `docxMath.ts`'s own equation rasterization,
 * which can't rely on the live page's already-loaded `katex.min.css`
 * (`main.tsx` imports it normally, which is what every *live* KaTeX render
 * in the app otherwise uses).
 *
 * That's unusable for rasterization specifically because turning a chunk of
 * rendered HTML into a flat image means handing it to a *new*, isolated
 * rendering context (an `<img>` loading an `image/svg+xml` document, the
 * only reliable cross-browser way to rasterize arbitrary HTML via
 * `<foreignObject>` + `<canvas>` — see `docxMath.ts`'s own doc comment) —
 * and an SVG rendered as an image is deliberately sandboxed: no external
 * stylesheet or font `url()` ever actually loads inside it (by design, the
 * same restriction that blocks scripting and interactivity there too), so
 * it falls back to generic system fonts instead of KaTeX's own glyphs
 * unless every font a given equation might need is already embedded,
 * data-URI and all, directly in markup the image's own isolated context
 * never has to fetch anything to use.
 *
 * Built from the raw, unprocessed `katex.min.css` text (`?raw`, not the
 * `?inline` copy `ExportDialog.tsx` already imports for the print/PDF
 * path — that one's own `url()`s already got rewritten by Vite's normal
 * asset pipeline to hashed `/assets/...` paths, which is exactly right for
 * a same-origin print-preview window but not self-contained the way this
 * needs) plus one `?inline` import per `.woff2` file KaTeX ships (Vite's
 * own way of getting a binary asset back as a base64 `data:` URI string,
 * the same pattern `ExportDialog.tsx` already uses for its own embedded
 * Garamond faces) — confirmed by reading `katex.min.css` directly: exactly
 * 20 distinct font files, one `@font-face` each. Every declaration's own
 * `.woff`/`.ttf` fallback `url()`s (every modern browser already in scope
 * for this app supports `.woff2` — see e.g. `lib/compression.ts`'s own
 * "assume a modern evergreen browser" bar) are dropped rather than also
 * inlined — tripling the embedded-font payload for formats nothing here
 * ever actually falls back to.
 *
 * Lazily imported (`docxMath.ts`'s own dynamic `import()`) specifically so
 * this ~400KB of base64 font data only ever loads for someone who actually
 * exports to `.docx` with at least one equation in it, not as dead weight
 * in the main bundle for everyone else.
 */
import katexCssRaw from 'katex/dist/katex.min.css?raw'

import amsRegular from 'katex/dist/fonts/KaTeX_AMS-Regular.woff2?inline'
import caligraphicBold from 'katex/dist/fonts/KaTeX_Caligraphic-Bold.woff2?inline'
import caligraphicRegular from 'katex/dist/fonts/KaTeX_Caligraphic-Regular.woff2?inline'
import frakturBold from 'katex/dist/fonts/KaTeX_Fraktur-Bold.woff2?inline'
import frakturRegular from 'katex/dist/fonts/KaTeX_Fraktur-Regular.woff2?inline'
import mainBold from 'katex/dist/fonts/KaTeX_Main-Bold.woff2?inline'
import mainBoldItalic from 'katex/dist/fonts/KaTeX_Main-BoldItalic.woff2?inline'
import mainItalic from 'katex/dist/fonts/KaTeX_Main-Italic.woff2?inline'
import mainRegular from 'katex/dist/fonts/KaTeX_Main-Regular.woff2?inline'
import mathBoldItalic from 'katex/dist/fonts/KaTeX_Math-BoldItalic.woff2?inline'
import mathItalic from 'katex/dist/fonts/KaTeX_Math-Italic.woff2?inline'
import sansSerifBold from 'katex/dist/fonts/KaTeX_SansSerif-Bold.woff2?inline'
import sansSerifItalic from 'katex/dist/fonts/KaTeX_SansSerif-Italic.woff2?inline'
import sansSerifRegular from 'katex/dist/fonts/KaTeX_SansSerif-Regular.woff2?inline'
import scriptRegular from 'katex/dist/fonts/KaTeX_Script-Regular.woff2?inline'
import size1Regular from 'katex/dist/fonts/KaTeX_Size1-Regular.woff2?inline'
import size2Regular from 'katex/dist/fonts/KaTeX_Size2-Regular.woff2?inline'
import size3Regular from 'katex/dist/fonts/KaTeX_Size3-Regular.woff2?inline'
import size4Regular from 'katex/dist/fonts/KaTeX_Size4-Regular.woff2?inline'
import typewriterRegular from 'katex/dist/fonts/KaTeX_Typewriter-Regular.woff2?inline'

const FONT_DATA_URIS: Record<string, string> = {
  'KaTeX_AMS-Regular.woff2': amsRegular,
  'KaTeX_Caligraphic-Bold.woff2': caligraphicBold,
  'KaTeX_Caligraphic-Regular.woff2': caligraphicRegular,
  'KaTeX_Fraktur-Bold.woff2': frakturBold,
  'KaTeX_Fraktur-Regular.woff2': frakturRegular,
  'KaTeX_Main-Bold.woff2': mainBold,
  'KaTeX_Main-BoldItalic.woff2': mainBoldItalic,
  'KaTeX_Main-Italic.woff2': mainItalic,
  'KaTeX_Main-Regular.woff2': mainRegular,
  'KaTeX_Math-BoldItalic.woff2': mathBoldItalic,
  'KaTeX_Math-Italic.woff2': mathItalic,
  'KaTeX_SansSerif-Bold.woff2': sansSerifBold,
  'KaTeX_SansSerif-Italic.woff2': sansSerifItalic,
  'KaTeX_SansSerif-Regular.woff2': sansSerifRegular,
  'KaTeX_Script-Regular.woff2': scriptRegular,
  'KaTeX_Size1-Regular.woff2': size1Regular,
  'KaTeX_Size2-Regular.woff2': size2Regular,
  'KaTeX_Size3-Regular.woff2': size3Regular,
  'KaTeX_Size4-Regular.woff2': size4Regular,
  'KaTeX_Typewriter-Regular.woff2': typewriterRegular,
}

let cached: string | null = null

/** The self-contained stylesheet text described above — built once per session and reused, since it's the same every time (KaTeX's own CSS, with the same 20 font files, never changes mid-session). */
export function selfContainedKatexCss(): string {
  if (cached) return cached
  const withFontsInlined = katexCssRaw.replace(/url\(fonts\/([^)]+\.woff2)\)/g, (_, filename: string) => {
    const dataUri = FONT_DATA_URIS[filename]
    if (!dataUri) throw new Error(`docxMathFonts: no embedded font data for "${filename}" — katex.min.css references a font file this module doesn't know about (katex upgraded?).`)
    return `url(${dataUri})`
  })
  // Drop every remaining `,url(fonts/....woff) format("woff")`/`.ttf`
  // fallback — see this module's own top doc comment for why only
  // `.woff2` survives.
  cached = withFontsInlined.replace(/,url\(fonts\/[^)]+\.(?:woff|ttf)\)\s*format\("[^"]+"\)/g, '')
  return cached
}
