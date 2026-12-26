# Marginal — an essay & source workbench (prototype)

A local-first workflow manager for writing essays/papers: a searchable
library of cited sources (PDFs with BibTeX + extracted text, or bare
citations), a quote bank of excerpts saved out of those PDFs independently
of any one essay, and a draft editor — presented as one continuous,
collapsible document rather than a file tree — with an explicit per-section
version history, inline commenting, inline citation/quote insertion,
footnotes, and a per-essay "graveyard" for text cut from the document
without discarding it outright. An existing paper can also be brought in
wholesale by importing a zipped LaTeX project, converted into that same
section-tree shape.

Runs entirely in the browser, local-first — no server of its own. Data
lives in **IndexedDB** on every device, both structured records and PDF
blobs (see the storage note below for why blobs aren't in OPFS despite that
being the more obvious fit); an optional, rudimentary sync layer (see
"Syncing across devices" below) can reconcile that local copy with your own
Firebase project, encrypting anything sensitive before it ever leaves the
device.

## Quick start

```
npm install
npm run dev          # local dev server
npm run build:onefile  # produces dist/index.html: everything inlined, open it from disk
npm test             # runs the sync test suite (vitest) — no network/emulator needed
```

`npm run build` produces a normal multi-file build (faster to iterate on);
`npm run build:onefile` is the one to hand someone as a single portable file.

## How it's organized

- `src/storage/` — the only layer that touches IndexedDB. Everything else
  talks to the `Backend` interface (`docs` for JSON records, `blobs` for
  PDFs — both IndexedDB-backed; see the comment on `IndexedDbBlobStore` in
  `localBackend.ts` for why blobs live there rather than OPFS).
  `googleDriveBackend.ts` is an unimplemented skeleton showing how a
  Drive-backed `Backend` would slot in without touching any other module —
  see the comment at the top of that file.
- `src/models/` — data types plus repository functions (`sourcesRepo.ts`,
  `essaysRepo.ts`, `quoteBankRepo.ts`, `graveyardRepo.ts`,
  `latexImportRepo.ts`) that implement the actual domain logic on top of
  the storage layer.
- `src/lib/` — BibTeX parsing, PDF text extraction/rendering (pdf.js), DOM
  Range helpers used by the editor's citation/quote/split actions,
  `childMarkers.ts` (how a node's content embeds its subsections — see
  below), `treeNumbering.ts` ("Section 2.3.1"-style placeholder titles for
  newly split-off sections), `export.ts` (Markdown/LaTeX conversion for the
  export dialog — see below; the LaTeX path is zipped up with the `jszip`
  package, also used for backups and for `latexImport.ts` — the parser
  behind importing a zipped LaTeX project, see "Importing a LaTeX project"
  below).
- `src/components/sources/` and `src/components/essays/` — the UI.
  `EssayWorkspace.tsx` is the whole document: a sticky toolbar acting on
  "whichever section currently has the cursor," plus a recursive
  `SectionBlock.tsx` per section (its own small `contentEditable` shards,
  its own collapse state, its own version-history button, its own
  footnotes list). `src/components/Icon.tsx` is the one small hand-drawn
  (inline SVG, no icon font or CDN — see its own doc comment) icon set used
  for cite/quote/link/subsection/footnote/underline/lists in the editor
  toolbar and for comment/graveyard/export/import/backup/sync wherever they
  appear, instead of emoji or a bare text label.
- `src/sync/` and `src/components/sync/` — the optional cross-device sync
  layer: `firebaseClient.ts` (Google sign-in plus the Firestore/Auth
  connections), `syncEngine.ts` (the actual push/pull pass, plus the
  automatic encryption-policy migration described below), `account.ts`
  (the local, per-Google-account encryption key — never uploaded),
  `accountMeta.ts` (the remote key-fingerprint check and account reset),
  `collections.ts` (the list of synced collections and the current
  encryption-policy version — its own small module purely so
  `accountMeta.ts` and `syncEngine.ts` can each use it without importing
  each other), `firebaseConfig.ts` (what's stored locally to make sync
  possible at all), `autoSync.ts` (the polling loop), `qr.ts`
  (pairing-code generation), and `SyncSettingsDialog.tsx`/`QrScanner.tsx`
  for the UI. See "Syncing across devices" below for the full design and
  setup steps.
- `src/test/` — in-memory fakes for Firestore, Auth, and a device's local
  storage, plus a small `deviceHarness.ts` that assembles them into
  simulated "devices" sharing one fake cloud; `src/sync/__tests__/` uses
  it to run the real sync code (`npm test`) against multi-device
  scenarios — see "Syncing across devices" below for what's covered.
- `src/lib/useIsMobile.ts` plus the mobile branches inside `Modal.tsx` and
  `EssayWorkspace.tsx` — see "Mobile layout" below.

## Data model notes

**Sources.** A `Source` is always a BibTeX entry plus a free-text comment;
a PDF and its per-page extracted text are optional. The global "Search
PDFs" tab does a substring search over every source's extracted page text.

Every field of an existing source can be edited after the fact from its
detail dialog, not just at creation: "Edit" on the BibTeX pane turns it into
a raw-text textarea (pre-filled with the current entry re-serialized), and
"Save" re-parses it with the same lenient BibTeX parser the "Add a source"
dialog uses — an entry that fails to parse is left untouched with an error
message rather than silently discarded. The PDF side supports adding a PDF
to a source that never had one, replacing an existing one, and removing one
outright (`setSourcePdf`/`removeSourcePdf` in `sourcesRepo.ts`). Attaching a
new PDF always mints a *fresh* blob id rather than overwriting the old blob
in place — the same reasoning as the demote/split blob-id convention
elsewhere: sync tracks "have I pushed this blob id" by id, so reusing one
for different bytes would let a device that already pushed the old PDF
believe there's nothing left to push. The old blob is only deleted locally
once the new one is safely stored. Either way, `updateSource` bumps
`updatedAt`, so the edit propagates through sync like any other change.

**Pagination cost scaling with document length, not page complexity.**
Clicking Prev/Next in `SourceDetailDialog.tsx` calls `setPage`, which
re-renders the whole dialog — including a line, `isScanned`, that decides
whether to offer OCR by calling `looksLikeScannedPdf` on
`source.pageHtml.map(htmlToPlainText)`. `htmlToPlainText` does a real
`DOMParser` parse and tree-walk per page; left unmemoized, that `.map()`
ran over *every page in the document* on *every render* of the dialog, so
turning to the next page re-parsed the entire document from page 1, not
just whatever page was becoming visible. A short document's total page
count is cheap regardless, so this was invisible there; a long one paid
for its full page count on every single click, while the actual page being
viewed — simple or complex — never mattered, which is exactly the
"pagination is slow for long documents even though no single page is more
complex" symptom this caused. `isScanned` is now `useMemo`'d on
`source.pageHtml` (and `pdfBlobId`), so it's recomputed only when the
extracted text actually changes (a fresh extraction, an OCR pass) rather
than on every page turn. Measured directly against a synthetic 600-page
PDF (each page a full page of extracted text, not a trivial one-liner —
this had to be dense enough for `htmlToPlainText`'s per-page parse to cost
something real, or the effect doesn't show up): unfixed, each Next click
took roughly 90–160ms with growing jitter; fixed, every click is a flat
~65ms regardless of which page you're on.

**Pasting a formatted citation.** Not every source you want to add gives you
BibTeX — many sites' own "Cite this" button hands you a pre-formatted
citation string instead (APA, MLA, Chicago, IEEE, Harvard, ...), with no
structured export at all. "Add a source" has a second textarea, right above
the manual fields, for exactly this: paste the citation, click "Parse
citation," and `parseCitationFields` (`lib/citationParse.ts`) does a
best-effort extraction into the same Title/Author/Year/URL/DOI/Journal
fields the manual-entry path already has, using a battery of regex
heuristics rather than a single fixed template, since the actual formatting
varies a lot between styles and between sites' own house variants of a
style. It pulls a DOI or bare URL out from anywhere in the string, prefers a
parenthesized year (APA/Harvard/Chicago-author-date) but falls back to a
bare one (IEEE often puts it last, unparenthesized), and looks for a quoted
title (double quotes preferred, a bare single-quoted one as a Harvard
fallback) to anchor where the author list ends and the venue/pages begin.
Author-list splitting handles the "Last, First and Last, First" and "Last,
First, First Last, and First Last" (MLA's 3+-author comma convention)
shapes, collapses a trailing "et al." into a literal `others` (matching
BibTeX's own convention for it), and deliberately declines to guess when
the text before the anchor doesn't look enough like a name list at all
(more than four space-separated words with no comma or "and" in it) rather
than mislabeling a long author-less title as a person's name.

This is explicitly a best-effort parse, not a guarantee: every field it
fills in is the same plain editable input as the manual-entry path, and
`handleParseCitation` only ever *sets* a field the parse found something
for — it never blanks one, so a field you've already corrected by hand
survives a second "Parse citation" click on revised text. Known gaps
(documented in `citationParse.ts` itself rather than solved for): Vancouver
style's abbreviated author lists without periods, non-Western name
ordering, and a citation whose title comes before an unparenthesized year
with no other delimiter to anchor on.

The detail dialog itself (`SourceDetailDialog.tsx`) splits BibTeX/comment
editing and PDF viewing/quoting into two tabs ("BibTeX & notes" and "PDF &
quotes") rather than showing them side by side. They used to share a
`.side-by-side` two-column layout, but a PDF page is rendered at a fixed
size and doesn't shrink to fit a column the way text does, so a wide page
would overflow its half of the dialog and overlap the BibTeX pane next to
it. Giving each concern the full dialog width instead removes the
constraint that caused the overlap in the first place. Opening the dialog
with `initialPage` set (as the Quotes tab's "View in source" link does)
opens straight to the PDF tab, since there's no reason to land on BibTeX
first when the whole point was to jump to a specific page.

**How much space a source is using.** Since everything lives in the
browser's own IndexedDB rather than someone else's server, storage is a
finite, visible resource — a source's card (in the Sources grid) and its
own detail dialog both show a size, computed by `getSourceStorageBytes` in
`sourcesRepo.ts`: the attached PDF blob's own byte size if it has one, or
the byte size of its extracted text if it doesn't (`formatBytes` in
`lib/format.ts` renders that as "26 KB", "3.4 MB", etc). It's read lazily,
through `useSourceStorageBytes` — an IndexedDB blob read is cheap but still
async, so a card shows no size for an instant before its own hook resolves
rather than blocking the whole grid on it.

**Pages are HTML, not plain text.** `Source.pageHtml` — what
`extractPageHtml` (`lib/textExtraction.ts`) produces and `TextViewer`
renders — is real HTML per page, not a flat string, specifically so it can
be *enriched*: styled, positioned, illustrated, whatever a given extractor
manages to recover, rather than capped at whatever a plain string can
represent. The default extractor (`'plain'`) still only recovers reading-
order prose — the same line/paragraph-preserving reflow described below,
now baked into markup via `plainTextToHtml` (a `<p>` per paragraph, a
`<br>` per line break, nothing else) instead of returned as a bare string —
but the experimental `'layout'` one (see its own section further down)
uses the extra room to reproduce a page's actual visual appearance.
Wherever this needs to be *searched*, scanned for "does this look like a
scanned PDF," or shown as a short plain-text snippet rather than rendered,
`htmlToPlainText` reduces it back down to plain text first (walking the
parsed HTML, turning a `<br>` into a line break and a `<p>`/`<div>`
boundary into a paragraph break, an `<img>` into nothing) — every one of
`hasQuotableText`, `looksLikeScannedPdf`, `searchPdfBank`, and both
viewers' own in-document search goes through it rather than assuming
`pageHtml` is plain text.

A source saved before `pageHtml` existed (when this field held plain text
directly, as `pageTexts: string[]`) is upgraded the moment it's next
loaded: `normalizeSource` in `sourcesRepo.ts`, run by both `listSources` and
`getSource` on every doc they hand back, converts a lingering `pageTexts`
into the equivalent `pageHtml` via `plainTextToHtml` — by construction, an
identical rendered appearance to what the old plain-text rendering used to
produce — and persists the upgraded shape (see "Compressed at rest" below
for the *current* on-disk shape it's upgraded *to*) rather than through
`updateSource`, deliberately *not* bumping `updatedAt`: this is a one-time,
purely local storage-shape fix, not a real edit, and every device converges
on the identical result from the same source data on its own, so there's
nothing that actually needs to sync. Idempotent and cheap to call
unconditionally — a source already on the current shape just passes
through untouched.

**Compressed at rest.** `pageHtml` is often the large majority of a
source's footprint, and it's also some of the most repetitive text this app
ever stores: the layout extractor's own inline `style` attributes repeat
the same handful of CSS property names on every single run, and either
extractor's output can carry a sizeable base64 image on top of that. Two
ways to shrink it were on the table — a lean custom binary format (text
runs plus binary position/color/size fields and binary image data, with its
own renderer) versus compressing the existing HTML at rest — and the
second won out. A hand-rolled binary format would trade the sanitizer/
sandboxed-iframe pair (`sanitizePageHtml`, `TextViewer`'s iframe — see
"Rendering arbitrary HTML as content" above) for a different set of
security considerations, not zero ones: a binary parser and renderer is new
attack surface of its own (bounds-checked position/size fields, image
decoding, resource-exhaustion guards against a malformed or hostile
record), and years less battle-tested than "the browser's own HTML/CSS
engine, sandboxed." It would also mean giving up everything that engine
already provides for free — text layout, font fallback, native selection —
and reimplementing it, badly, in a renderer built to be small. Compression
gets most of the same space back for a much smaller, lower-risk change,
and it keeps the app's storage in an existing, well-understood shape rather
than inventing a new one only this app's own code can ever read back.

`sourcesRepo.ts` is the only module that knows about this: `pageHtml` is
gzip-compressed (`lib/compression.ts`, via the browser's own
`CompressionStream`/`DecompressionStream` — no extra dependency) into
`pageHtmlCompressed` the moment a source is written (`persistSource`, the
one function every write path funnels through), and decompressed back to
the plain `string[]` shape the rest of the app already expects the moment
it's read (`normalizeSource`, alongside the older `pageTexts`/uncompressed-
`pageHtml` migrations above). Nothing above this module — `TextViewer`,
search, the scanned-PDF check — ever sees or needs to know
`pageHtmlCompressed` exists at all. The size win scales with how repetitive
a given page's markup is: a plain-extracted page's `<p>`/`<br>` prose
compresses well (rough measurement on a real PDF: about half the size),
while a layout-extracted page carrying a cropped chart or photo compresses
less dramatically in *proportion* (rough measurement on the same PDF: a bit
over a quarter smaller) simply because a base64 PNG is already
near-incompressible — gzip is squeezing genuinely redundant text out, not
performing magic on data that has none left to give up.

This also flows straight through to sync: `pageHtmlCompressed` (not
`pageHtml`) is what's actually in `SENSITIVE_FIELDS` in
`sync/syncEngine.ts` now, so it's the *compressed* bytes that get
encrypted and uploaded — compression happens before encryption, never
after, since encrypted ciphertext is high-entropy noise that gzip can't
shrink at all, so doing it in that order is the only one that gets both
properties (small *and* encrypted) rather than one masquerading as the
other. Carrying a `Uint8Array` through the existing per-field
encrypt/decrypt pipeline needed one small addition: `encryptJson`/
`decryptJson` (`lib/crypto.ts`) previously assumed every sensitive field
was plain JSON-safe data, and `JSON.stringify` has no native way to
represent a byte array (it would serialize one as `{"0":31,"1":139,...}` —
both wrong to read back and far larger than the bytes it's supposed to
represent) — a small replacer/reviver pair now transparently base64-encodes
a `Uint8Array` on the way in and decodes it back on the way out, so every
other sensitive field (still plain strings/numbers/objects) is completely
unaffected. `SENSITIVE_FIELDS` also still lists the older `pageHtml`/
`pageTexts` names alongside the current one, purely as a safety net: sync
reads a source's *raw* stored shape directly, bypassing the
`normalizeSource` migration `sourcesRepo.ts`'s own read path runs, so a
source that predates this device's upgrade and hasn't been opened (and
thus migrated) yet could still be sitting in local storage under an older
field name the moment a sync pass runs — dropping those names the moment
the field was renamed would have pushed that doc's still-sensitive page
content as *plaintext* metadata instead of encrypting it.

One implementation gotcha worth recording: `value instanceof Uint8Array`
is *not* how that replacer checks for a byte array, deliberately — under
this project's own test setup (Vitest's worker pool), a `Uint8Array`
produced via a Web Stream (`gzipCompress`'s `Response.arrayBuffer()`) and
then round-tripped through `structuredClone` came back as a `Uint8Array`
from a *different realm* than the one the checking code ran in: its own
`Object.prototype.toString` and constructor name both plainly said
`Uint8Array`, but `instanceof` returned `false` anyway, since `instanceof`
compares against a specific realm's constructor identity rather than
asking "what kind of thing is this." Confirmed directly — it manifested as
sync hanging indefinitely, since JSON.stringify's default (misidentifying
the byte array as a plain object and serializing it byte-by-byte) fed a
corrupted record forward until something further down blocked, not as an
outright thrown error. `Object.prototype.toString.call(value) ===
'[object Uint8Array]'` sidesteps the whole issue, since it reads the
value's own internal tag rather than comparing against any particular
realm's constructor.

The PDF blob itself gets the same treatment, in `storage/localBackend.ts`'s
`IndexedDbBlobStore` rather than `sourcesRepo.ts` (a PDF's bytes live in a
completely separate blob store, addressed only by id, so this doesn't
interact with `SENSITIVE_FIELDS`/`encryptJson` at all — sync already
encrypts a PDF blob's bytes on its own separate path, chunked through
Firestore, see `sync/syncEngine.ts`): `put` always writes the current
`{ compressed, type }` shape, and `get` tells that apart from a legacy
value — whatever `blobs.put` was ever handed directly before this
compression existed — by checking for the `compressed` field the current
shape alone has, migrating a legacy one to the current shape the moment
it's read, the same lazy pattern as `pageHtml`'s own migration. That
detection shape isn't incidental: a first version instead pattern-matched
the *old* shape, checking whether the stored value's own
`Object.prototype.toString` tag read `[object Blob]` (chosen over
`instanceof Blob` for the same realm-identity reason `lib/crypto.ts`'s
`Uint8Array` check has), which broke every PDF already in storage outright
— `sourcesRepo.ts` has only ever handed `blobs.put` a `File` straight from
the upload `<input>`, never a plain `Blob`, and a `File`'s own tag is
`[object File]`, not `[object Blob]`. Checking for the new shape's own
marker field instead of the old shape's class doesn't care what a legacy
value's class was — `Blob`, `File`, or anything else — since either way
it's whatever wasn't already the compressed record.

Usually a smaller win here than for `pageHtml`: a PDF's own internal
streams are very often already Flate/DCT-compressed, so gzip has much less
redundancy left to squeeze out (a real PDF measured directly: about 4%
smaller) — a real one for the PDFs that aren't (a scan with uncompressed
raster pages, say), for the same cost either way.

Compressing the PDF blob introduced its own real, measured cost, though,
and it's worth recording since it isn't obvious from the code alone: the
Sources tab's own "how much space is this using" badge on each card
(`SourceCard`, via `useSourceStorageBytes`/`getSourceStorageBytes`) used
to just read `blob.size` off whatever `blobs.get` returned — cheap when
that was a plain, uncompressed `Blob`, but once `get` on a compressed blob
means *decompressing the entire PDF first*, doing that for every card in a
list is a lot of needless work: measured directly, decompressing 100
several-MB PDFs at once (one per card, since every card mounts and fires
its own effect around the same time) took nearly 2 seconds, which is
exactly the kind of thing that shows up as "the Sources tab takes a while
to populate." `BlobStore` gained a `sizeOf(id)` method for this reason —
it reads a compressed record's own `compressed.byteLength` (the real
on-disk footprint, which is what this badge should show anyway) straight
off the stored record, without decompressing anything, and
`getSourceStorageBytes` now calls that instead of `blobs.get(...).size`.
Measured effect: the same 100-card badge computation dropped from ~1.9s to
~20ms.

The remaining, much smaller cost in populating that tab is `listSources`
itself, which decompresses every source's `pageHtml` on the way out (real
but modest: on the order of 2ms/source for a typical layout-mode page, so
noticeable mainly for a large library, not a rounding error but not the
dominant cost either) — `SourcesView` tracks its own `loading` state
distinctly from "the list came back empty," rather than folding both into
one check the way it used to, so a library that just hasn't finished
loading yet shows "Loading sources…" instead of flashing the same "No
sources yet" a genuinely empty library shows; the two used to be visually
identical, which is what made the tab's own true load time read as worse
than it was.

**Trading the PDF for its text.** A PDF is usually the large majority of a
source's footprint, while the reason it's there at all — being able to
read it and pull quotes out of it — is served just as well by its already-
extracted text for most papers. "Discard PDF, keep text only," next to the
size readout in the PDF tab, calls `convertSourceToTextOnly` in
`sourcesRepo.ts`: it deletes the PDF blob for good and sets a new
`Source.textOnly` flag, keeping the `pageHtml` that was already extracted
at upload time. This is one-way (there's no PDF byte left to reconstruct
from, only "attach a new one" via the ordinary Replace flow, which clears
the flag again), so the button confirms first. A text-only source falls
back to `TextViewer` — see below — everywhere `PdfViewer` would otherwise
show the PDF itself, so viewing and quoting keep working exactly as before,
just from the extracted text instead of the rendered page.

The same choice is offered up front, too: "Add a source"'s file picker
reveals an "Extract text only" checkbox the moment a PDF is chosen. Checked,
`createSource` (`sourcesRepo.ts`) never writes the PDF's bytes to the blob
store at all — not stored-then-deleted, just never `put` in the first
place — only its extracted `pageHtml` and a `textOnly` source are created
directly. The point isn't just local disk space: a PDF large enough to be
worth discarding is also large enough to be worth never risking a sync
upload of, and skipping the write here means it's simply never in local
storage for a sync pass to pick up, rather than relying on the user to
remember to convert it away again before that happens.

`TextViewer.tsx` renders a source's `pageHtml` (not built up as Preact
vnodes — see its own doc comment for why: the experimental layout
extractor's output needs real markup, and the plain extractor's simpler
`<p>`/`<br>` markup renders identically either way), with the same
page-by-page navigation, in-document search (via the `usePageSearch` hook
and `PageSearchBar` component both viewers now share — factored out of what
used to be `PdfViewer`'s own search box, since the underlying logic never
actually depended on there being a PDF at all, just a page of plain text —
now `htmlToPlainText` over `pageHtml` rather than a `pageTexts` array
directly), and drag-to-quote that `PdfViewer` offers, but backed by
ordinary DOM text instead of a canvas rendering plus a synthetic selectable
text layer — a real practical difference, not just an implementation
detail, since it's what makes text-only mode strictly lighter than keeping
the PDF around for these purposes.

Rendering arbitrary HTML as content — rather than escaping it and printing
it as text — is only safe because of two independent layers, neither
trusted alone to catch everything: **sanitization** and a **sandboxed
iframe**. `sanitizePageHtml` (`lib/sanitizeHtml.ts`, built on DOMPurify)
allowlists exactly the tags and attributes either extractor ever produces
(`<p>`/`<br>`/`<div>`/`<span>`/`<img>`, `style`/`src`/`alt`) and nothing
else — no `<script>`, no event-handler attributes, no `<iframe>`/`<link>`/
`<meta>`/`<object>`, and every URL-bearing attribute restricted to `data:`
URIs, closing off network loads through `src`/`href` outright. It also
patches a real gap in DOMPurify's default behavior: DOMPurify doesn't
inspect a `style` attribute's own CSS value, so `style="background:
url(https://evil.example/track.png)"` would otherwise sail through
untouched even though `src="https://..."` wouldn't — a custom
`uponSanitizeAttribute` hook drops any `style` attribute containing a
non-`data:` `url(...)` instead, safe because neither extractor's inline
styles (position, size, font, color) ever legitimately need one. This runs
twice, by design: once at *extract time* (`plainTextToHtml` and
`extractLayoutPageHtml` in `lib/textExtraction.ts` both sanitize their own
output before returning it) and again at *render time*, immediately before
`TextViewer` builds the markup it's about to display — extraction alone
would trust every other way HTML can land in `pageHtml` (synced from
another device, restored from a backup, migrated from an old plain-text
source) to have gone through the same code path; render alone would leave
whatever's actually stored one bug away from being dangerous the moment
some other path skips it. Neither pass is assumed sufficient by itself.

On top of that, the sanitized HTML is never handed to `innerHTML` on a
plain element — it's rendered inside a sandboxed `<iframe>`, built fresh via
`srcdoc` on every render rather than a persistent `src`. The `sandbox`
attribute is set to `allow-same-origin` and nothing else — no
`allow-scripts` — so the iframe's document can never execute script
regardless of what's in it (the well-known sandbox-escape trick only
applies when `allow-scripts` and `allow-same-origin` are combined; this
iframe never sets the former). A restrictive CSP is embedded directly in
the `srcdoc` document itself, as a `<meta http-equiv="Content-Security-
Policy">` tag (a `srcdoc` iframe has no real HTTP response to attach a
header to): `default-src 'none'; img-src data:; script-src 'none';
base-uri 'none'; form-action 'none'`, plus `style-src 'unsafe-inline'`
since every layout-mode run carries its own inline `style` attribute and
the CSP has no way to tell that apart from an injected `<style>` block —
the sanitizer's own `style`-attribute hook and `img-src data:` together
close off the one thing that concession could otherwise reopen (a
CSS-triggered network load). `allow-same-origin` is what makes the iframe
usable at all despite the sandboxing: a `srcdoc` iframe with that flag
inherits the embedding page's origin, so the parent can freely read
`iframe.contentDocument`/`contentWindow` — needed both for search
highlighting (which now walks and rewrites the iframe's own document, not
the parent's) and for drag-to-quote, which now reads
`iframe.contentDocument.getSelection()` instead of the parent document's.
Since iframes, unlike a plain `<div>`, have no content-driven height, it's
measured (`contentDocument.documentElement.scrollHeight`) and set
explicitly once the iframe's `load` event fires, capped the same way the
old plain-`<div>` rendering capped an overly tall page, with the iframe's
own document scrolling internally past that cap rather than the page
growing without bound. It's available
from the "Text" toggle next to a PDF-backed source's viewer, from
`SourceDetailDialog` directly for a text-only source (no toggle needed —
there's no PDF to switch back to), and from `QuoteInsertDialog`'s "From a
source" tab, which now offers it for a text-only source the same way it
already did for a PDF, rather than falling back to typing the quote in by
hand the way it still does for a source with neither.

Extraction only ever runs when a PDF is first attached or swapped for a
new one — a source added before some improvement to the extractor (the
line-break-preserving reflow described below, the experimental layout mode,
or any future one) keeps whatever its `pageHtml` looked like at the time
forever, since nothing re-derives it from the still-stored PDF
automatically. "Re-extract text," next to "Discard PDF, keep text only," is
the escape hatch: it re-runs extraction against the same PDF bytes the
source already has and overwrites `pageHtml` with the result, without
needing to re-upload the file (which would also mean re-finding it on
disk) or losing anything else about the source — "Re-extract (experimental
layout)" right next to it does the same thing with the other extractor (see
below). Both are only available while there's still a real PDF to
re-extract from, naturally — a text-only source has no PDF bytes left to
re-run extraction against.

**OCR for scanned PDFs.** A photographed or scanner-produced PDF has no
text layer at all — just a raster image of each page — so extraction on
its own finds nothing to extract. `looksLikeScannedPdf` in `lib/ocr.ts`
flags a source this way whenever its extracted text (`htmlToPlainText`
over `pageHtml`) comes back essentially empty across the board (a stray
character or two per page, like a scanned page number, doesn't disqualify
it — the bar is "next to nothing," not "literally zero"), and the PDF tab
shows an "OCR this PDF" prompt in place of the usual "Discard PDF, keep
text only" line whenever that's true.

`ocrPdf` (`lib/ocr.ts`) runs entirely in the browser, using
[tesseract.js](https://github.com/naptha/tesseract.js) — a WebAssembly
port of the Tesseract OCR engine — rather than sending the document
anywhere: for each page, it renders a higher-resolution canvas than the
one used for on-screen viewing (OCR accuracy is sensitive to image
resolution), asks tesseract.js to recognize it, and asks specifically for
its `pdfTextOnly` output — a single-page PDF containing *only* an
invisible text layer positioned to match the recognized words, no
re-rendered image. `overlayTextLayer` then uses
[pdf-lib](https://pdf-lib.js.org/) to embed that text-only page as an
object on top of the corresponding page of the *original* PDF, stretched
to exactly match its own dimensions (tesseract sizes its output to the
canvas's pixel dimensions, not the original page's point dimensions, so
this stretch is what re-aligns everything correctly) — `drawPage` adds to
a page's existing content rather than replacing it, so the page's own
original image is left completely alone underneath the new, invisible
text. The result is a PDF that behaves exactly like one that had real text
all along: `extractPageHtml` (in its default `'plain'` mode; see below)
finds real words in it, `PdfViewer`'s drag-to-select and `Search PDFs` both
work against it, and "Discard PDF, keep text only" becomes available on it
too. Since the whole point of OCR is adding text, the resulting PDF is
re-extracted and saved back through the ordinary `setSourcePdf` path — the
same one an "Add PDF" or "Replace" upload goes through — rather than
through the text-only path.

**Downloading a source's PDF.** "Download," next to a PDF-backed source's
"Remove" button, hands back the exact bytes originally uploaded
(`getSourcePdfBlob` + `downloadBlob`) under the original filename
(`pdfFileName`, recorded at upload time) — nothing re-derived or
re-encoded, the same file you'd get back out of any other document store.

**Experimental: downloading extracted text as a sectioned EPUB.**
"Download as EPUB (experimental)," available on any source with extracted
`pageHtml` (PDF-backed or text-only, either extraction mode), best-effort
reconstructs the document's own structure — section headings, running
headers/footers/page numbers, footnotes, scene breaks — well enough to
build a real EPUB an e-reader can show a proper table of contents for and
jump around in, rather than one long undifferentiated wall of text. All of
the actual work lives in `lib/epub/`:

- `layoutParser.ts` reduces one page of `'layout'`-mode `pageHtml` (see
  above) back down to an ordered list of lines, each carrying the position
  and font-size metadata a plain reading-order string doesn't have —
  deliberately reusing the extractor's own `<br>`/`<br><br>` markup to tell
  a line-wrap from a paragraph break, rather than re-deriving that from raw
  coordinates and risking a second opinion that disagrees with the
  extractor's own gap heuristic (`separatorForGap`).
- `classify.ts` turns those lines (or, for a `'plain'`-mode source with no
  position/size data at all, its bare `<p>`/`<br>` structure) into an
  ordered list of typed blocks — heading, paragraph, footnote, section
  break. A *running* header/footer/page-number is recognized by
  repetition: the same normalized text (digits folded to a placeholder, so
  a page number "repeats" against itself) recurring near the top or bottom
  of a large enough fraction of pages, which only kicks in past a 3-page
  minimum since there's no meaningful "repeats across pages" signal below
  that. A heading is a single, isolated line meaningfully larger than the
  document's own weighted-mode body font size (or, lacking that, an
  all-caps short line at body size) — font size buckets, largest first, map
  to heading levels 1-3. A footnote is a contiguous run of undersized lines
  trailing off the bottom of a page, split into individual notes at
  `\d+\.`/`*`/`†`-style markers. A section break is a paragraph-to-paragraph
  gap unusually large *relative to this document's own typical paragraph
  spacing* — comparing it against same-paragraph line-wrap spacing instead
  (an earlier version's actual bug, caught by downloading a real generated
  PDF's EPUB and finding a spurious break between two perfectly ordinary
  paragraphs) meant almost every paragraph boundary looked "unusually
  large" by comparison and got misflagged. A lightweight cross-page
  merge (previous page's last paragraph doesn't end in sentence-ending
  punctuation, next page's first paragraph starts with a lowercase letter)
  stitches a sentence PDF pagination broke across a page boundary back into
  one paragraph rather than leaving it split in two. None of this is exact
  — same spirit as `lib/citationParse.ts`'s best-effort citation
  parsing — and it works meaningfully better on `'layout'`-mode text (real
  position/size to work from) than `'plain'`-mode (repetition and a few
  textual conventions only, no way to confirm a footnote by its font size
  at all). Which classifier a source's `pageHtml` actually needs is decided
  by checking `isLayoutHtml` (the presence of both `position: absolute` and
  `font-size` — only a text `<span>` ever carries the latter, an `<img>`
  never does) against *every* non-empty page, not just the first: a real
  bug produced a completely empty EPUB whenever a genuinely layout-mode
  document's first page happened to have no text at all — an image-only
  cover or masthead page, most commonly — since sampling only that page
  made the whole document look like `'plain'`-mode, which looks for `<p>`
  tags the layout extractor never produces; every page then parsed to zero
  lines. Checking every page instead only needs to find *one* real text
  page to route correctly, which any document worth exporting has.
- `buildEpub.ts` assembles an actual EPUB 3 file (a zip with the format's
  required internal structure — `mimetype` first and stored uncompressed,
  `META-INF/container.xml`, `content.opf`, an EPUB3 `nav.xhtml` plus a
  `toc.ncx` for older readers, one XHTML file per detected top-level
  section) via `jszip`, one chapter per heading so a reader's own table of
  contents can jump straight to any of them. A footnote becomes an
  `<aside epub:type="footnote">`, semantically set apart from body text, in
  the same reading-order position it was found — not cross-linked to an
  inline marker in its paragraph, since reliably locating *which* word in
  the body a given footnote marker belonged to turned out to be far less
  certain than finding the footnote's own text in the first place, so
  that's left undone rather than risk a wrong link.

Direct download only for now — not wired into sync, backup, or anywhere
else a generated file would need to be kept around, per its "experimental"
label.

Tesseract.js does fetch its OCR engine and English-language model from a
CDN the first time OCR actually runs — the same jsDelivr-hosted pattern
this app already relies on for pdf.js's own cmap/font data (see
`PDFJS_VERSION` in `lib/pdf.ts`) — since bundling that (tens of megabytes,
even for one language) locally would work against the whole point of also
shipping as a single, reasonably-sized portable HTML file. That's the OCR
*software*, never anything derived from the document itself, which never
leaves the browser; but it does mean OCR specifically (unlike the rest of
the app) needs a working internet connection the first time it's used in
a given browser, and won't work in a fully offline or heavily
network-restricted setting.

**Re-running OCR.** OCR isn't always right the first time — a "Re-run OCR"
link sits next to "Re-extract text" whenever a source has a PDF that isn't
currently flagged as scanned (`!isScanned`; a genuinely scanned PDF still
gets its own first-OCR prompt instead, since there's nothing yet to lose by
overwriting it right away). Re-OCRing isn't just `ocrPdf` a second time,
though: that function draws its new invisible text layer *on top of*
whatever a page already has, which is exactly right the first time (nothing
there yet to collide with) but would leave two overlapping, simultaneously-
selectable text layers behind on a page that already has one — every
re-recognized page would extract as its own text doubled up and
interleaved with itself. `reOcrPdf` (`lib/ocr.ts`) avoids that by rebuilding
each page from a blank slate instead of layering onto the existing one:
render it to an image (discarding whatever content — real text, a prior
OCR pass's invisible layer, doesn't matter — the page already had), embed
that image as the new page's entire content, then lay a single fresh
invisible text layer over it with the same `overlayTextLayer` `ocrPdf`
uses. Same visual result, same "runs entirely in the browser" and
CDN-on-first-use caveats as `ocrPdf`, just always starting clean.

The bigger difference from first-time OCR is that `reOcrPdf`'s result never
gets saved automatically — a re-OCR is a gamble that might not pay off, so
`SourceDetailDialog` stages it as a standalone blob instead
(`stageOcrPreview` in `sourcesRepo.ts`, which uploads the file without
touching the source's own saved data at all) and swaps the PDF/text viewer
over to it via a throwaway, not-persisted `Source`-shaped object pointing
at that staged blob (`previewSource`/`displaySource`) — so it can be
browsed, searched, and quoted from exactly like the real thing while a
banner offers "Use this OCR" (`commitOcrPreview`, which reassigns the
source's `pdfBlobId` to the already-uploaded staged blob and deletes the
old one — no second upload needed) or "Keep the original"
(`discardOcrPreview`, which just deletes the staged blob and leaves the
source untouched). Every other PDF-management action is disabled while a
preview is pending, forcing that decision before anything else happens to
the PDF; closing the dialog (or deleting the source outright) without
deciding discards the staged preview rather than leaving it as an orphaned
blob in storage forever.

**Experimental: layout-preserving extraction.** The default `'plain'`
extractor only ever recovers reading-order prose — real HTML now (see
"Pages are HTML, not plain text" above), but still just paragraphs and line
breaks, nothing about how the original page actually *looked*. The
experimental `'layout'` extractor (`extractLayoutPageHtml` in
`lib/textExtraction.ts`) goes further: each run of text keeps its own
position, size, and color from the original page, and images are pulled
back out and reinserted where they were. Offered as a checkbox ("Add a
source"'s file picker, the moment a PDF is chosen) or a link
("Re-extract (experimental layout)," next to "Re-extract text," for a
source that already has a PDF) — labeled experimental deliberately, since
none of what it recovers beyond position/size is exact:

- **Position** comes straight from the same raw pdf.js text-item transforms
  `reflowTextItems` already uses — reliable, not a heuristic. **Size**
  prefers pdf.js's own `item.height`/`item.width` ("device space," already
  in the same units as the transform) over deriving them from the
  transform matrix directly, which disagreed with pdf.js's own metrics most
  often for exactly the runs likeliest to look wrong afterward — footnotes,
  and other text at a size that differs from the surrounding body text.
  Width is then actively *enforced*, not just recorded: a run's natural
  rendered width (measured with a scratch canvas, at the same
  font-size/family the `<span>` will actually use) is compared against
  `item.width`, and a CSS `transform: scaleX(...)` squeezes the run down to
  fit whenever the browser would otherwise render it wider than the PDF
  says it should be — the same technique pdf.js's own built-in text layer
  uses to keep its selectable text aligned with the canvas rendering
  underneath it. This matters most for an OCR'd PDF's own text layer, where
  a word's box width comes from Tesseract's guess rather than real font
  metrics: without it, a run routinely rendered wider than its box and
  spilled into whatever was positioned next to it, which is what "text
  gets mis-sized too large and runs into each other" looked like in
  practice, worst for Tesseract output because its many independently
  placed word/line boxes give it the most neighbors to run into.
- **Color** has no equivalent in pdf.js's `getTextContent()` at all (it
  reports position, size, and font, never fill color) — actually
  interpreting the PDF's own content stream operators would be its own
  project. Instead, `sampleTextColor` renders the page to a canvas (like
  OCR does, at a similarly higher-than-viewing resolution) and samples a
  grid of pixels across where each run's glyphs should sit — several
  positions along the run *and* several heights above the baseline, not
  just one — picking whichever looks most like ink rather than background.
  A single sampling height (this function's first version) missed real ink
  more often than not: a fixed height above the baseline lands inside the
  x-height band for some glyphs but in the gap above or below the ink for
  others, so a short run sampled at just one or two points along that one
  height would often catch nothing but an anti-aliased edge or bare
  background — which looks exactly like "much brighter shade of gray, or
  almost white" instead of black for perfectly ordinary black text.
  Sampling several heights fixes the common miss directly; as a backstop
  for whatever it still misses, a result that comes back both colorless
  *and* clearly lighter than near-black is snapped to plain black outright,
  since real body text is overwhelmingly black or a very dark near-black —
  a colorless sample lighter than that is far more likely a missed sample
  than genuinely light-gray ink. Genuinely colorful text (a blue link, a
  red heading) is untouched, since it isn't colorless to begin with. Can
  still sample the wrong pixel for light text on a dark background, a
  rotated run, or text sitting on a busy image.
- **Images** come from two different sources, since not everything that
  looks like a picture on a page was painted with an image operator:
  - Raster images aren't decoded from the PDF's own embedded XObject data
    at all (variable color spaces and filters make that its own project
    too) — `computeImageRegions` instead walks the page's operator list
    purely to find *where* an image was painted, tracking the same
    save/restore/transform state a real PDF renderer would to place it
    correctly, and `cropImageRegion` then crops that exact rectangle back
    out of the already-rendered canvas rather than touching the image's own
    data. Simple and always visually correct for what it does capture, but
    it only finds axis-aligned-enough regions and won't separate two images
    placed right next to each other with nothing in between. A region is
    skipped entirely, though, when `regionIsMostlyText` finds it's already
    mostly covered by text runs that are about to be rendered as their own
    `<span>`s anyway — the shape of a page that's been run through OCR,
    where the "image" is a raster of the very words an invisible text layer
    already reproduces on top of it. Keeping that image would double the
    page's size for a picture of text sitting directly under the same
    text, defeating the point of extracting text at all. Distinguishing a
    real full-page scan from an ordinary chart or figure with a lot of its
    own labels turned out to need more than a single area-coverage number —
    a chart's title and axis ticks can themselves cover a real fraction of
    its own area — so `regionIsMostlyText` only trusts a high area ratio
    outright for the unambiguous case, and otherwise clusters the region's
    overlapping text into rows and requires *several* of those rows to each
    be densely covered end to end, the shape genuine OCR'd paragraph text
    has that a chart's comparatively sparse, scattered labels don't.
  - A chart or diagram, though, is very often drawn with the PDF's own
    vector path-fill/stroke operators instead of an image operator at all —
    invisible to `computeImageRegions`, and walking every fill/stroke/clip
    operator to figure out which ones belong to the same picture would be a
    much bigger job than the handful of image-paint ops it already handles.
    `detectVectorArtRegions` finds these anyway by working backwards from
    the rendered pixels: once every raster image and every (padded) text
    run is accounted for, whatever non-background ink is left over,
    clustered into connected regions on a coarse grid, is — by elimination —
    vector-drawn content, and gets cropped out and re-inserted as its own
    `<img>` the same way a real raster image would be. A text run that
    turns out to sit almost entirely inside one of these captured
    images — an axis label or a chart title that's both baked into the
    cropped picture *and* present as its own real text item in the PDF — is
    left out of the `<span>` layer rather than drawn a second time directly
    on top of itself, which otherwise showed up as faintly doubled or
    bolded text exactly where a chart's own labels were.
- There's no paragraph structure at all in the result — every run is its
  own absolutely-positioned element, with an `&nbsp;` or a `<br>` (the same
  gap heuristic as `reflowTextItems`, via `separatorForGap`) sitting
  between two runs to carry the whitespace that belongs there, rather than
  a plain space or `\n` character. That's not a style choice: a native
  selection dragged across two independently-positioned elements silently
  drops a plain space or newline sitting between them when it serializes
  (confirmed directly while building this — the same whitespace bug
  `pdfSelection.ts` already had to work around for `PdfViewer`'s own
  synthetic text layer), while `&nbsp;` (which never collapses away) and
  `<br>` (which a browser always serializes as a real line break) both
  survive it with no extra reconstruction logic needed. That's what lets an
  ordinary drag-selection across a layout-mode page still pick up real
  spaces and line breaks the way it would from flowing text.

Whichever extractor made a given page, `TextViewer` renders it the exact
same way (see "Pages are HTML" above) and `htmlToPlainText` reduces it back
to plain text the exact same way for search — layout mode's positioned
spans and invisible separators fold back down to ordinary reading-order
text just like plain mode's `<p>`/`<br>` does, since `htmlToPlainText`
only special-cases those same few tags either extractor could produce.

**Quoting a source with nothing to select from.** A source with no PDF and
no extracted text used to be a dead end for the quote bank — its detail
view just said "BibTeX + comment only" and left it at that, even though
`QuoteInsertDialog`'s own "From a source" tab already let a quote be typed
in by hand for exactly this case. The detail view's "Add to quote bank"
now offers the same manual path: a plain textarea plus an optional page
number, saved through the same `addQuoteToBank` any other quote goes
through. `saveQuoteToBank` tracks two separate page values — the PDF/text
viewer's own current page when there is one, and a standalone `manualPage`
(defaulting to 0, meaning "none," the same convention `QuoteInsertDialog`
already used) when there isn't — and picks whichever one actually applies
rather than pretending a manually-typed quote has a "current page" to draw
from. A saved quote with no page now also displays without a stray ", p. 0"
in both the Quotes tab and the quote-bank picker inside `QuoteInsertDialog`,
which used to show the page number unconditionally.

Retyping a quote from a photo or screenshot by hand is exactly the
busywork OCR exists to skip, so both places offer "Attach image to OCR"
right next to the manual textarea whenever there's no PDF or text to
select from instead: `ocrImage` (`lib/ocr.ts`) runs tesseract.js against
the single image directly (no PDF/canvas rendering step needed, unlike
`ocrPdf`) and drops the recognized text straight into the quote box, the
same way drag-selecting text in a PDF would. Failures here — most likely
the same CDN reachability the OCR engine needs on first use — surface as a
plain, specific alert (`describeOcrError` in `lib/ocr.ts` turns whatever
tesseract.js's worker actually rejected with, which can be a bare string
or a value with no usable `.message` depending on where it failed, into a
readable one) rather than a silent failure or a raw `undefined`.

Getting readable text out of a PDF in the first place took a bit of care:
pdf.js hands back text items in reading order but with no structural markup
at all, not even line breaks, so a naive join would flatten every page
into one giant run-on line — fine for substring search, unusable for
actually reading. `reflowTextItems` in `lib/pdf.ts` rejoins those items
using a heuristic on the vertical gap between each item's baseline and the
one before it, relative to that text's own font height: a tiny gap is the
next word on the same line, joined with a plain space; a moderate gap is a
real line break in the source document — PDF text is never soft-wrapped
the way HTML is, so every line's items are genuinely, explicitly positioned
by the document itself — joined with a single `\n`; a gap noticeably
larger than a normal line height is a new paragraph, joined with a blank
line instead. `plainTextToHtml` (`lib/textExtraction.ts`) then bakes that
straight into real markup — a `<p>` per paragraph, a literal `<br>` per
single line break — rather than leaving the `\n`s as plain characters for
`TextViewer`'s own CSS to reinterpret; `white-space: pre` on
`.text-viewer-page p` still matters (never soft-wrapping a line the
original PDF never wrapped, no matter how narrow the reading column gets),
just not for turning `\n` into a line break anymore, since a `<br>` renders
as one regardless. The reading column itself grows to fit whichever
line on the page is actually the widest (`width: max-content` on
`.text-viewer-page`, capped by `max-width: 100%` of the space the dialog
actually has), so a normal paragraph still reads at a comfortable ~640px
column while a long bibliography line or table row gets however much
width it needs, up to the dialog's own edge; only past that does the box
fall back to horizontal scrolling within itself; a page reads with the
same line and paragraph structure the original PDF had, not just as one
wrapped block of prose. It's not real layout analysis — an unusual layout
(multi-column text, dense tables) can reflow oddly — but it's enough to
make most PDFs read naturally.

`reflowTextItems`'s heuristic only ever benefited *extracted* text —
drag-selecting a quote straight out of `PdfViewer` still went through the
browser's own `Selection.toString()`, which quietly drops whitespace
wherever the text layer's absolutely-positioned `<span>`s (one per pdf.js
text item) don't happen to have an actual space character between them in
the DOM. Normally that only cost line breaks, since same-line words are
often bundled into one item's own string; but for a PDF whose text layer
came from tesseract OCR (`ocrPdf` in `lib/ocr.ts`) every *word* is typically
its own item, so a drag-selected quote from one of those lost every space
between words too. The fix reuses the exact same gap heuristic instead of
sidestepping it: `textItemHeight` and `separatorForGap` in `lib/pdf.ts` are
`reflowTextItems`'s own decision logic pulled out into standalone functions,
and `reconstructSelectedText` (`lib/pdfSelection.ts`) applies them to a live
selection — `PdfViewer` tags each span with the index of the raw
`{str, transform}` item it was built from, and on mouseup walks the
selection's `Range.cloneContents()` output text node by text node, inserting
the same space/`\n`/`\n\n` a matching pair of items would get during bulk
extraction, based on each text node's nearest tagged ancestor. A search hit
can split one item's text into multiple DOM text nodes (the highlighted
`<mark>` and the plain text around it); those share one tag, so they're
recognized as the same item and never get a spurious separator inserted
between them.

Preserving those line breaks meant search needed a small adjustment to
match: a query typed with an ordinary space needs to still find a phrase
that happens to wrap across one of these breaks, where a plain substring
search would fail because a space and a newline aren't the same character.
`buildSearchRegex` in `lib/pdf.ts` builds a case-insensitive regex where
any run of whitespace *in the query* matches any run of whitespace *in the
text* — used by `findPdfMatches` (in-document search in both viewers),
`TextViewer`'s own match highlighting, and `findPdfBankMatches`/
`searchPdfBank` (the global "Search PDFs" tab), so all three keep finding
matches exactly as they did before line breaks were added back into the
extracted text. The "Search PDFs" tab's own result snippets still collapse
any such break back down to a single space, since a snippet is meant to
read as a short, single-line preview rather than reproduce the source's own
line layout.

The "Search PDFs" tab itself runs off the main thread, in
`pdfBankSearchWorker.ts` (driven by `usePdfBankSearch.ts`), rather than
calling `searchPdfBank` directly the way it used to — for a PDF bank with
many sources, decompressing and text-extracting every one of them is real
work, enough to visibly freeze the UI if run straight from a render, the
same reasoning `searchWorker.ts` already applies to in-document search.
Unlike that worker (handed already-extracted plain text, since the cost
there is just the final regex scan), this one does the whole pipeline
itself — its own IndexedDB connection, its own decompression, its own
HTML-to-text step (`htmlToPlainTextForSearch`, a regex-based stand-in for
`textExtraction.ts`'s own DOM-based `htmlToPlainText` — DOMParser's
support inside a Worker is inconsistent enough across browsers that this
worker can't rely on it; see that function's own doc comment for the
closed-grammar assumption that makes a regex approach safe here, and
`__tests__/htmlToPlainTextForSearch.test.ts` for the parity tests against
the real one) — and reports progress back (sources scanned so far) after
each source, which the "Search PDFs" tab renders as a real, numeric
progress bar rather than an indeterminate spinner. `searchPdfBank` itself
still exists, unchanged in behavior, for any caller (the tests included)
that wants a single plain `Promise<PdfSearchHit[]>` with no worker
involved — both it and the worker run the same matching logic,
`findPdfBankMatches`.

**Essay trees & versioning.** An essay is a tree of `EssayNode`s (sections/
subsections). Each node has:
- `draftContent` — a live, freely-editable working copy of its own text.
  Ordinary typing only ever touches this; it is *not* versioned.
- `versions` — an explicit, append-only history. "Make a new version"
  snapshots the current draft; "revert" points the draft/head back at an
  older snapshot. Reverting a node never touches any other node.

There is deliberately no separate child-list field. A node's subsections
are embedded directly inside `draftContent`, modeled on how HTML embeds
child elements: a subsection is a literal (non-editable) marker element
sitting wherever the text it was carved out of used to be, with ordinary
text free to come before, after, or between markers (`src/lib/childMarkers.ts`).
"What are this node's children, in what order" is simply "whatever markers
its content currently contains" — so a node is completely free to keep its
own text after gaining subsections; nothing pushes text off of a node just
because it has children.

The live editor never mounts a marker literally — `SectionBlock` parses a
node's content into a (text, child, text, child, …) sequence and renders
each text run as its own small `contentEditable` shard with a recursive
`SectionBlock` for each embedded child mounted in between, in the same
order they appear in the markup. With nothing collapsed, this is deliberately
styled to read like one piece of ordinary prose — no placeholder copy, no
faint borders except a subtle one on hover — the section headings are the
only seams. Saving reverses the parse: it walks the *live* DOM
(`reconstructContent` in `childMarkers.ts`) and rebuilds the content string
from whatever's actually in the shards and which children are mounted
where. There are three structural actions, and all three only ever move
already-written text — nothing is duplicated or discarded:
- **Split into subsection** (select text, click Split) — the only way new
  subsections get created — lifts the selection into a new child node
  right where it was, like promoting a run of text into its own element.
  Whatever came before and after the selection is simply left alone as
  this node's own text, now with the new subsection's marker sitting
  between the two halves (or before/after all of it, if the selection ran
  to one end). There's no dedicated way to add *interstitial* text between
  two existing subsections — short of demoting one back out — since that
  would need inventing text from nothing; splitting only ever redistributes
  text that's already there.
- **Demote** (the ⤴ button in a subsection's header) is the only removal
  action, and it's non-destructive: it un-wraps the section, splicing its
  own current text directly back into its parent's content at the marker's
  position. Any grandchildren embedded in it come along for free, since
  they're just more markers inside that same content string — nothing but
  the now-redundant node record itself goes away.
- **Drag-and-drop** in the restored tree sidebar (`NodeTree.tsx`) reorders
  siblings (drop on the top/bottom edge of a row) or reparents a section
  under a different one (drop on the middle of a row) — dropping is
  rejected if the target is the dragged section itself or one of its own
  subsections, which would create a cycle. This only ever moves an
  existing marker from one content string to another (`moveNode` in
  `essaysRepo.ts`); it never touches any node's version history, on
  purpose — dragging a section around isn't itself a version-worthy edit
  to anyone's text.

Every node's own text is really a *sequence* of shards — one per run of
text between (or before/after) its embedded children — so a single screen
position can simultaneously be "the end of" several different nodes at
once: a node's own last shard sits immediately after its last child's
entire rendered subtree, which is also right where *that child's own*
last shard just ended, one level in, and so on up through however many
ancestors are themselves a last child. Each such shard is a real,
separately clickable line, indented to match its own node's depth.
`.node-content:empty:last-child` gives a node's own trailing shard — when
it has nothing in it yet — the same hover-revealed dashed outline every
other editable shard already gets on hover (`.leaf-outline`'s own rule,
just above): invisible at rest, so it doesn't clutter a document that
ends normally, but sweeping the cursor down past the last visible text
reveals each stacked level's own line, at its own indentation, one at a
time as the cursor passes it. Typing in one replaces it with ordinary
text, same as always. Suppressed in Comment mode, which hides every
other editing affordance the same way.

On top of that, the ordinary spacing between one section and the next
(`.section-header`'s own margin) still runs *between* two such stacked
shards belonging to different nodes, with nothing rendered there to catch
a click — a click landing in that specific gap used to hit
`.section-body`/`.editor-scroll` itself, not editable, so focus simply
stayed wherever it already was, and anything typed afterward landed
somewhere else in the document entirely (whatever was last focused,
easily an ancestor several levels up — the actual "my text ended up on
the wrong section" bug this all started from). `EssayWorkspace.tsx`'s
`handleDocMissClick` catches exactly that case — a click that hit the
document area but no actual shard — and falls back to whichever shard is
vertically closest, placing the cursor at its end, the same way Google
Docs (and most block editors) already handle a click below or between
real content instead of leaving it a no-op.

**Comments.** Comments attach to a specific version's own content (so they
show up in that version's history entry and in the version-compare view),
with a resolved checkbox. Turning on Comment mode (top right, next to
Export) is itself what makes that true everywhere at once: it walks every
section in the essay and freezes any with unsaved draft changes into a new
version immediately, rather than lazily one section at a time as you
happen to select text in each — unlike the version pill's own freeze
action, this does *not* clear a section afterward, since the point is to
keep reading/writing on live text, not to open a compare view. Selecting
text and commenting a moment later, in a section edited *after* entering
comment mode, still freezes just that one section first as a safety net,
but the common case (every section already dirty when you turn comment
mode on) is handled up front. Comment mode also turns off contentEditable
and hides every per-section editing control (version pill, history, "make
new version," demote) and the toolbar's own formatting buttons, so the
document reads close to a print view — selecting text to comment on still
works normally either way, since that only ever needed native text
selection, not editing. Commenting itself happens in a small popover
anchored right under the selection (`.comment-widget` in
`EssayWorkspace.tsx`) rather than a modal, so the document stays visible
and in place behind it; clicking anywhere outside the widget or pressing
Escape dismisses it without commenting.

Once added, a comment shows up in the margin to the right of the document,
vertically aligned with its own `<mark class="comment-anchor" data-comment-id>`
in the text — like Google Docs — rather than in a flat, unordered list
(`CommentsPanel.tsx`). That column doesn't scroll on its own: it's a
fixed-height window over a tall inner canvas shifted up by the *document's*
own scroll offset, so a card tracks its anchor as the document scrolls
without the two ever needing to share one scrolling element. Cards that
would overlap (two comments anchored close together) get pushed down just
enough to stay legible, closest-anchor-first. Adding a comment wraps its
anchor text in a `<mark>` right there in the draft, which would normally
read as an unsaved change against the version comment mode just froze —
that's folded straight back into the same version's own content instead of
triggering *another* freeze (and a fresh version) the next time a comment
gets added in that section, since an anchor mark is metadata about where a
comment points, not a new revision of the prose.

Two bugs used to make comments disappear from the margin far more often than
they should have. First, `.comments-panel`'s own box has no in-flow content
at all — the count badge, the empty-state message, and the scrolling canvas
of cards are all `position: absolute` — so left to its `auto` height it
collapsed to zero, and `overflow: hidden` then clipped every one of its
children out of view entirely rather than just suppressing an independent
scrollbar; it now carries `flex: 1; min-height: 0` so it actually fills the
height of the column-direction `.comments-panel-shell` it sits in, the same
"absolutely-positioned children don't establish a size" trap `min-width: 0`
already works around elsewhere in this file (see `.side-by-side > div`).
Second, a comment anchored inside a *collapsed* section (or a section whose
ancestor is collapsed) used to compute its card's position from that
anchor's `getBoundingClientRect()` even though the anchor sits inside a
`display: none` subtree, where that call degrades to all zeroes — pinning
every such comment to the very top of the margin, stacked on top of each
other and the count badge, rather than near the collapsed section it
actually belongs to. `recompute()` in `CommentsPanel.tsx` now checks
whether the anchor mark (or the plain section-header fallback used when no
mark is found) is actually laid out — `offsetParent !== null` — and if not,
walks up through `nearestVisibleHeader()` to the nearest ancestor section
that *is* visible, all the way to the root if every ancestor between it and
the comment is collapsed, so the card lands at the outermost collapsed
section's header instead of vanishing.

Third: a comment's own record — body, resolved flag, everything but the
`<mark>` itself — lives on whichever version was head at the moment it was
added (`addComment`'s own `versionId` argument), but `commitNewVersion`
always starts a fresh version's `comments` array empty (`makeVersion`), even
though that version's `content` snapshot carries the mark right along with
it (marks are just markup already in `draftContent`, not something
versioning knows to treat specially). `CommentsPanel`'s row list and
`SectionBlock`'s per-section open-comment badge both used to read only
`headVersion(node).comments` — so the instant *any* later edit anywhere in
that section triggered a new version (entering Comment mode with unsaved
changes elsewhere, "make a new version," reverting and re-editing), every
comment recorded against the version that had just stopped being head
vanished from both, with no way back short of digging through version
history — while its `<mark class="comment-anchor" data-comment-id>` kept
sitting right there in the visible text the whole time, looking exactly
like an unaddressed comment with nothing to click on. `commentIdsInContent`
(`essaysRepo.ts`) reads the marks actually present in a node's *current*
`draftContent`, independent of any one version, and `findComment` looks up
each mark's underlying `Comment` across every version of the node rather
than just head; `CommentsPanel` and `SectionBlock`'s badge both build their
comment lists this way now; resolving/unresolving a comment
(`setCommentResolved`) is likewise pointed at the version `findComment`
actually found it on, not whatever's head at the time, since a stale
comment's id was never in the current head's own `comments` array. A
comment whose version has fallen behind head this way gets a small "From a
previous version" note above it in the margin/list card, so it's clear the
comment is talking about text that may have moved on since — it's still
resolvable and still anchored exactly where its mark sits, just against
older content.

**Quoting a source.** One toolbar button ("Insert a quote from a source")
opens `QuoteInsertDialog` — one quote-*selection* interface with two tabs
("From a source": pick any source, drag-select text in its embedded
`PdfViewer` if it has a PDF attached, or type/paste the excerpt straight
into the textarea either way — a source with no PDF just skips the viewer
entirely and asks for the quote (and, optionally, a page number) by hand;
"From the quote bank": search and pick from whatever's already saved there,
see below) feeding two insert *actions* at the bottom, since "block or
inline" is a question about how the
excerpt should land in the document, orthogonal to which excerpt it is —
asking it twice (once per tab, as two near-duplicate dialogs used to) would
just be the same question asked in the wrong place. "Insert as block quote"
drops in a `<blockquote class="quote">` of its own, followed by a citation
in its own paragraph — for an excerpt that should read as set apart from
the surrounding prose. "Insert as inline quote" instead wraps the excerpt in
a `<span class="quote-inline">` with literal curly quote marks and inserts
it, plus its citation, right at the cursor with no paragraph break — for a
shorter excerpt meant to read as part of the sentence it's dropped into
(`insertQuote`/`insertInlineQuote` in `EssayWorkspace.tsx`). Both actions
pass a `page` through to the citation chip and, for the block form, to the
`data-page` attribute the quote itself carries. Neither export path
(Markdown/LaTeX/print) needs to special-case `quote-inline`: unlike a
`blockquote`, which markdown/LaTeX export both recognize and reformat, the
inline span's surrounding quote marks are literal characters in the
content, so it falls through the same plain-inline-text handling a citation
or source link already gets.

**Exiting a block quote.** A bare contentEditable `<blockquote>` has no
built-in way to "leave" it — with nothing else after it to click or arrow
past whenever the inserted quote (plus its citation paragraph right after,
which `insertQuote` always adds alongside it) is the last thing in a
section, typing there by default just keeps extending the quote or its
citation, which used to mean getting stuck inside either one. `SectionBlock`
now implements the same gesture most block editors use for quotes and lists
alike: pressing Enter right at the trailing edge of the block breaks out
into a fresh, ordinary paragraph after it instead. `handleShardKeyDown`
resolves the caret to the top-level child of the shard it sits within or
right after (the blockquote and its citation `<p>` are always direct
children of the shard, however deep inside one — e.g. inside the citation's
own `<cite>`/`<a>` — the caret actually is); if that's the blockquote itself
or the citation paragraph immediately following one, and there's nothing
left to the right of the caret inside it, Enter is intercepted: a new empty
paragraph is inserted right after the pair (escaping from the quote text
itself skips past its citation too, so either trailing edge exits the whole
unit in one keystroke) and the caret moves into it. Pressing Enter in the
*middle* of a quote's own text is untouched — that still splits the quote
in place, same as any other paragraph. Since this bypasses the browser's
own default (`preventDefault()`) rather than dispatching a real `input`
event, the shard's own input handling is invoked manually afterward (a
synthetic `input` event, same handler `autoListify` already runs through)
so the change gets picked up and saved exactly like any other edit. Shift+Enter
at the same trailing edge deliberately does nothing special — it's excluded
from the gesture up front, so it falls through to the browser's own default
Shift+Enter handling (a plain `<br>`, in place), for anyone who actually
wants to keep extending the quote or citation by hand.

The matching gesture the other direction: Backspace or Delete inside a
block quote that's been emptied out (its own text selected and deleted some
other way — the Enter-exit gesture never leaves one empty itself)
removes the blockquote wrapper entirely, converting it to a plain, empty
paragraph in place — `handleEmptyQuoteDeletion` in `SectionBlock.tsx`,
sharing `handleShardKeyDown`'s same caret-resolution setup. Without this, a
bare contentEditable `<blockquote>` with nothing left inside it just sits
there taking up an indented, styled line forever, since deleting inside an
empty block normally merges it with whatever's before or after instead of
removing the formatting. Only fires when the blockquote's `textContent` is
genuinely empty (not just visually — an emptied blockquote still holds a
`<br>` after the last character goes), so Backspace/Delete anywhere inside
quote text that's still there behaves normally (deletes one character, same
as any other line).

A citation chip, inline quote, or "link to source" — every inline element
the editor's own insert tools tag `data-source-id` (`EssayWorkspace.tsx`),
as opposed to the block-level blockquote above — has a sharper version of
the same problem: unlike a `<blockquote>`, which a browser leaves behind
(empty but present, holding a `<br>`) once its content is gone, an inline
element like `<cite>` or `<a>` is often cleaned up automatically by the
browser the instant it empties out — but that cleanup is a browser-specific
nicety, not something contentEditable guarantees, and it isn't consistent
across engines. A browser that *doesn't* clean it up leaves a technically-
empty, but no-longer-focusable, husk behind — and since there's then no
valid caret position left inside it (or, it turned out, even reliably
*next* to it) to interact with, the entire section reads as permanently
stuck: nothing in it can be clicked into, typed into, or deleted, which is
exactly the bug reported and reproduced here. `handleSourceChipEmptying`
(`SectionBlock.tsx`) stops relying on that cleanup: it intercepts the exact
Backspace/Delete keystroke that would empty one of these chips — the last
character going by Backspace or Delete, or the whole chip's text getting
selected and deleted in one shot — and removes the whole element itself
first, so the outcome is the same, deterministic "back to plain text"
everywhere, regardless of what a given browser would have done on its own.

That still leaves any chip that was already stuck empty *before* this fix
existed (or synced in from a browser that left one behind) with no way for
the keystroke-based fix above to ever reach it — there's no caret position
inside a truly empty, unfocusable chip to trigger a keydown from in the
first place. The DOM-resync effect right above `handleShardKeyDown` in
`SectionBlock.tsx` (see the next paragraph for the rest of what it does)
closes that gap: every time it runs against an unfocused shard — on load
included — it also sweeps that shard for any already-empty
`[data-source-id]` chip and removes it (`removeEmptySourceChips`),
persisting the fix via the normal debounced save. A previously-broken
document self-heals the moment it's reopened, with no need to ever
interact with the broken chip directly.

This gesture is only reliable because of a second fix alongside it, in the
DOM-resync effect right above `handleShardKeyDown` in `SectionBlock.tsx`.
Every insert-a-citation/quote/footnote/link action ends in a `reload()`
(`EssayWorkspace.tsx`), which hands every `SectionBlock` a freshly *refetched*
node object — a different reference even when the content string hasn't
actually changed for this node — and that reload can finish a beat after the
insert itself, i.e. after the user has already kept typing (pressed Enter to
exit the quote, say) but before that keystroke's own debounced save has
flushed. The old resync effect treated any such reference change as reason
enough to blindly overwrite the shard's `innerHTML` from the (now
one-keystroke-stale) refetched content — silently eating whatever was just
typed, or worse: if the browser's *own* default Enter-in-`<blockquote>`
handling won the race instead of `handleShardKeyDown`'s `preventDefault()`,
it would just extend the blockquote (a second, sibling `<blockquote>`)
rather than exit it, which is what "pressing Enter makes a new blockquote"
actually was. The effect now does two things before touching any shard:
skips it outright while it's the one currently focused (nothing overwrites
live typing out from under the user), and only writes `innerHTML` when it
actually differs from the incoming segment — so an already-correct,
unfocused shard is left alone, while a genuinely stale one (an external sync
pull, a version revert) or a freshly (re)mounted empty one (a demote,
reshaping which shards exist at all) still gets populated exactly as before.

**Searching within a PDF.** `PdfViewer` — used both from a source's own
detail view and from the "From a source" tab of `QuoteInsertDialog` — has its
own search box above the page controls, independent of the global "Search
PDFs" tab (which finds *which source* to open, not a spot within one already
open). Typing a query jumps straight to its first hit, wherever in the
document that is, and the ↑/↓ buttons (or Enter/Shift+Enter in the box)
step through every occurrence in reading order, crossing page boundaries as
needed and reporting an overall "N of M" count. The search itself
(`findPdfMatches` in `lib/pdf.ts`) runs against the source's already-extracted
`pageHtml` (reduced to plain text via `htmlToPlainText`) rather than re-parsing
the PDF, so it can count matches on pages
that aren't even the one currently rendered — which is what lets it jump
pages at all. Only the *currently rendered* page's matches get visually
highlighted (a `<mark>` wrapped around the hit within the invisible text
layer, with the active occurrence in a darker shade), since that's the only
page with real text-item positions to highlight against; a query that happens
to be split across two adjacent text items (rare, but possible mid-line) is
still found and counted by `findPdfMatches`, just not highlighted, since
highlighting works item-by-item.

The matching itself (`findPdfMatches`/`buildSearchRegex`, now in their own
`lib/pageSearchCore.ts` — `lib/pdf.ts` just re-exports them, for every
caller that still imports from there) doesn't run on the main thread at
all: it's a plain regex scan over a whole document's extracted text, real
work for a long one (confirmed directly: enough to visibly freeze
typing/painting if run straight from a render), so `usePageSearch`
dispatches it to `searchWorker.ts` — a tiny dedicated Web Worker with no
dependency on anything else in `lib/pdf.ts` (deliberately not just
importing that module into the worker, which would drag pdf.js's own
worker setup and CDN URLs along for no reason) — and applies whatever
result comes back once it does. Built via Vite's `?worker&inline` import
suffix rather than the plainer `?worker` — the plain form emits the
worker as its own separate physical chunk file, which `vite-plugin-
singlefile` doesn't know how to fold into the single HTML file
`build:onefile` promises (confirmed directly: it left a stray
`searchWorker-*.js` sitting next to `index.html`, unreachable once that
file is opened on its own elsewhere); `&inline` embeds the worker's own
bundled code as a blob URL string right inside the importing chunk
instead, so there's never a separate file to lose track of in either
build mode.

Two things keep this from turning into a burst of overlapping searches,
one per keystroke, each racing the last: the query is debounced (200ms —
long enough that typing a whole word collapses into one dispatched
search, short enough that pausing to read still feels immediate) before
it's ever sent to the worker, and every dispatch carries a `requestId`
the worker echoes back untouched — a reply whose id isn't the *latest*
one dispatched gets dropped rather than momentarily flashing stale
results, in case a slow reply for an older query ever arrives after a
newer one was already sent. Between the two, at most one search's result
is ever live at a time. Verified directly: three keystrokes typed within
the debounce window produced exactly one dispatched search, and an
800,000-match scan across 200 synthetic pages left the main thread
ticking at roughly its normal rate the entire time it ran.

That worker/debounce rewrite shipped with a real bug of its own, worth
recording since it's an easy one to reintroduce: the effect that
re-dispatches a search when `pageTexts` changes depended on `pageTexts`
by *reference*, and `TextViewer.tsx` was computing its own `pageTexts`
(`pageHtml.map(htmlToPlainText)`) fresh, unmemoized, on every render —
`PdfViewer.tsx` already wrapped the equivalent line in a `useMemo` keyed
on `source.pageHtml`, but this one didn't. A fresh array has a new
identity every render even when its contents are identical, so the
effect fired on *every* render, dispatching a new search each time — and
since a search's reply updates state (jumping back to the first match),
that triggered another render, which dispatched another search, forever.
From the outside this looked exactly like "the document never finishes
rendering, endlessly snapping back to the first match" — because that's
what was actually happening. Fixed at the source (`TextViewer.tsx` now
memoizes the same way `PdfViewer.tsx` already did), and hardened in
`usePageSearch` itself so the same mistake in some future caller can't
reproduce it: the effect depends on a cheap content *fingerprint* (each
page's own `.length`, summed — never scanning characters) computed from
`pageTexts`, not the array reference itself, so a fresh array with
unchanged content no longer looks like a change at all.

The "Page N of M" control between the Prev/Next buttons — `PageControls`,
shared by `PdfViewer` and `TextViewer` the same way `PageSearchBar` is —
is a real input, not just a label: typing a number and pressing Enter (or
clicking away) jumps straight there, clamped to the document's actual page
range in either direction (typing `0` or a blank box jumps to page 1;
typing something past the last page jumps to the last page instead), so
finding a specific page doesn't mean clicking Next repeatedly. It stays in
sync with the current page whenever that changes some other way — Prev/
Next, a search landing on a different page, switching sources entirely.

**Page numbers in citations.** A quote's `page` field always tracks the raw
PDF/text-viewer page it was taken from — the same one "View in source"
navigates back to — but that's not necessarily the page number a citation
should actually *show*. Two source-level settings (`Source.noPageNumbers`
and `Source.pageOffset` in `types.ts`, edited from the "Page numbering in
citations" section of a source's BibTeX & notes tab) let a citation diverge
from it: a source with no meaningful pagination of its own (a web page, a
source that was never really paginated in the first place) can be marked
"has no page numbers of its own," which drops the page suffix from every
citation drawn from it, whatever `page` happens to be on file for any given
quote; a PDF with some number of unnumbered pages before the document's own
page 1 (a cover, a title page) can instead be given a page offset, so a
quote from raw PDF page 12 with an offset of 3 cites as page 9 — matching
the document's own printed numbering instead of the PDF viewer's. The
offset can run negative too, for the opposite shape of mismatch: a journal
article whose PDF starts on page 1 of the *file* but page 153 of the
*volume* it was excerpted from gets an offset of -152, so raw PDF page 1
cites as page 153 and PDF page 2 as page 154 — same subtraction either way,
just adding back what a negative offset takes away. Both are
applied in exactly one place, `citationPage` in `lib/bibtex.ts` — it takes a
raw page and returns either the shifted number or `null` (also `null` for an
offset large enough to push the result to zero or below, since that's not a
real page to cite) — and everywhere a page number is ever displayed next to
a citation (`citationHtml` itself, the quote bank's own list, and the
quote-insertion dialog's "From the quote bank" tab) calls it rather than
formatting `page` directly, so the two settings can't drift out of sync
between where a citation gets inserted and where a saved quote gets
browsed. Nothing about how pages are *recorded* changes — quoting, "View in
source," and the PDF/text viewers themselves all keep working exclusively
in raw PDF/viewer page numbers throughout; only the final displayed label
in a citation is ever adjusted.

**The quote bank.** A `QuoteBankEntry` (`quoteBankRepo.ts`) is a quote saved
out of a source's PDF independently of any essay — from a source's own
detail view (Sources tab), drag-select text in its embedded `PdfViewer` (or
type/paste one in) and "+ Add to quote bank" with an optional annotation
explaining why it's worth keeping. Saved quotes are browsable and
searchable on their own in the "Quotes" tab (title/author, page, and
annotation all match a search), each with a "View in source" link that
reopens that source's detail view straight to the page it was quoted from
(`SourceDetailDialog`'s `initialPage` prop) — and, from any essay, in
the quote-insertion dialog's own "From the quote bank" tab, so a quote saved
once can be reused across as many drafts as it's actually relevant to,
rather than living wherever it first got quoted. "View in source" only
shows up when there's actually something left to view — gated on
`hasQuotableText` (`sourcesRepo.ts`), the same PDF-or-extracted-text check
`QuoteInsertDialog` uses to decide whether a source can be drag-selected
from at all — so it shows for a source with a PDF *or* one that's
text-only (reopening straight into `TextViewer` at the right page, same as
a PDF reopens into `PdfViewer`), but not for a plain BibTeX-only source
with nothing to jump back to. A quote whose source has since been deleted
stays listed (nothing here is ever cascade-deleted along with its source —
same tombstone convention as everything else) but loses its "View in
source" link and drops out of the insertion dialog's bank tab either way,
since there's no citation left to attach it to.

**The graveyard.** "Send to graveyard" (the cross-and-ground-line icon, at
the end of the formatting toolbar) cuts the current selection out of the
document — same as a delete — but keeps it, verbatim HTML and all, as a
`GraveyardFragment` (`graveyardRepo.ts`) attached to the essay it came from,
rather than discarding it. Unlike the insert-a-quote/citation tools, this
acts directly on whatever's currently selected instead of opening a dialog
first — there's nothing to pick, so there's no reason to risk losing the
live selection to a dialog stealing focus. Fragments are browsed from a
right-hand panel that now shows either Comments or the Graveyard — never
both, since it's genuinely one column with a small tab switcher
(`.right-panel-tabs`) at its top, not two independently-toggleable panels —
with Copy (plain text, via the clipboard API where available) and Delete on
each card; sending a selection there automatically switches the panel to
the Graveyard tab so it's obvious where the cut text went. A fragment
remembers the node it came from (id *and* a title snapshot taken at the
moment of removal) purely as a reference — that reference is never
dereferenced to decide whether to show the fragment, specifically so it
keeps showing up even once that node is gone (deleted outright, split away,
merged elsewhere): the title snapshot is what keeps a fragment reading
sensibly once that's happened, since the live node title obviously isn't
there to ask anymore.

A long enough graveyard scrolls on its own, inside `.graveyard-panel`,
rather than growing the whole workspace taller than the screen — the same
`flex: 1; min-height: 0` fix `.comments-panel` already needed and explains
in its own doc comment. A flex item's default `min-height` is its own
intrinsic content size, not zero, so without `min-height: 0` here too, a
tall enough list of fragments would just keep growing `.comments-panel-shell`
past the height `.workspace` actually has to give it — nothing in that
chain has an `overflow: hidden` of its own to stop it, so the overflow
bled out into `.main-area`, scrolling the *entire* workspace (topbar, tree,
editor, all of it) together, rather than staying put while just the
graveyard column scrolled internally the way `overflow-y: auto` was always
meant to make it.

**Autoformatting lists.** Typing `- ` or `* ` at the very start of an
otherwise-empty line turns it into a bulleted list; `1. ` (any number, not
just 1) turns it into a numbered one — the same shorthand most word
processors support, so a list rarely needs the toolbar's own list buttons
at all. `autoListify()` in `SectionBlock.tsx` checks this on every `input`
event, but only actually does anything the instant the just-typed
character is the space that completes one of those two markers
(`e.data === ' '` on the native `InputEvent`) — never mid-word, never
while deleting. "Very start of an otherwise-empty line" is enforced by
reading the *whole* line's text up to the cursor (a `Range` from the start
of the nearest block ancestor to the caret, not just the current text
node) and requiring it to be *exactly* the marker: `See item 1. really`
never triggers, since there's real text before the `1. `. Once confirmed,
it strips the marker text from the DOM and calls the same
`document.execCommand('insertOrderedList' | 'insertUnorderedList')` the
toolbar's own list buttons use — this is DOM-first rather than going
through Preact state deliberately, for the same reason `persist`'s own
doc comment gives: a shard is an uncontrolled `contentEditable`, so this
is just another direct edit to the live DOM the browser's already editing,
exactly like a toolbar click would be.

**Footnotes.** "Insert footnote" (a small baseline with a raised digit)
drops a `<sup class="footnote-ref" data-footnote-id>` marker at the cursor
and hands focus straight to the new footnote's own body, listed right under
that section's text, ready to type into immediately — the same "create it,
then focus its editable surface" shape "Split into subsection" already uses
for a new child's title. A footnote's actual content lives in
`EssayNode.footnotes` (see the `Footnote` type in `models/types.ts`), not
inline in the marker itself — the marker is just a reference, exactly like
a subsection marker references a child node — so numbering is never stored
anywhere: it's purely how many footnote-ref markers precede this one in
the node's own content, computed with a CSS counter scoped to each node's
own `.section-body` for the inline superscripts, and independently for the
list underneath (see the CSS's own comment on why those are deliberately
*separate* counters, not one shared one). Footnotes aren't versioned —
there's no per-footnote history the way a node's own text has `versions` —
they just always reflect whatever's currently in `node.footnotes`,
comparing-a-version or not. `node.footnotes` is optional precisely so a
node saved before this feature existed doesn't need any migration: every
read goes through `essaysRepo.nodeFootnotes()`, which treats "the field is
absent" and "the field is an empty array" identically everywhere in the
app, export included.

The marker itself carries no visible number (see above) *but does* carry
one real, invisible character right after its closing tag: a zero-width
space (`​`), as a plain sibling text node, never inside the `<sup>`
itself. A genuinely empty inline element has no content for a browser to
place a caret before-or-after relative to at a text boundary — confirmed
directly against a real browser, this used to mean clicking (or continuing
to type) right where a footnote sits at the end of a paragraph could land
the caret *before* the marker instead of after it, silently inserting new
text ahead of the footnote rather than extending the paragraph past it. The
more obvious-looking fix — putting the zero-width space *inside* the
`<sup>` as its own child text node — was tried first and made things worse:
with real content inside it, the browser treats a caret sitting right after
the marker as still inside its inline formatting context, and pressing
Enter there carried the `<sup>` (`data-footnote-id` and all) onto the
freshly-created paragraph, duplicating one footnote's marker under two
different pieces of text. A plain sibling text node avoids both: a real,
unambiguous caret position immediately after the marker that was never
part of it to begin with.

Deleting a footnote works two ways now, not just one. The "×" on its own
row in the footnote list (`handleDeleteFootnote` in `SectionBlock.tsx`)
still explicitly removes both the record and the marker (plus its trailing
zero-width space, now just a stray invisible character with nothing left
to anchor) in one step, for whenever you want to remove a footnote without
first hunting down its marker in the text. But deleting the marker
*itself* — selecting the superscript in the running text and backspacing
or deleting it, the ordinary way anyone would expect a reference to
disappear — used to leave the footnote's own body sitting in the list
forever, with no automatic connection back to the text it no longer
referenced (the "×" button was the *only* way to get rid of it, and
nothing suggested you needed to go find it there). `saveNode`
(`essaysRepo.ts`) now prunes any footnote whose marker isn't referenced by
the live draft *or* any saved version's own content — checking every
version, not just the current draft, matters here specifically: right
after "Make a new version" clears the live draft for fresh writing, a
footnote's only remaining marker briefly lives solely in the version that
was just frozen, and pruning purely off the live draft would destroy that
footnote's body the instant the freeze happened, long before reverting to
that version could ever need it back. Since `node.footnotes` is mutated in
place, a component already holding that same `node` object sees the prune
immediately on its own — except React doesn't know an in-place array
mutation happened and won't re-render for it on its own, so `saveNode`
reports whether it actually pruned anything and `SectionBlock`'s debounced
autosave asks for an explicit re-render when it did, rather than leaving a
just-deleted footnote looking like it's still there until something
unrelated happens to refresh the page.

**Linking to a source.** "🔗 Link to source" wraps the current selection
(or, with nothing selected, the source's own title) in a real hyperlink to
that source's URL — picked from the same source-search dialog citations
use, filtered down to sources that actually have one — and always tacks on
a citation right after it, so a reader can tell which source a bare link
points to without following it. A source's URL is one of the optional
fields (alongside DOI, journal/venue, and a note) in the "Add a source"
dialog's manual-entry fields; when a source has a URL, its citation chip
becomes a real link to it too (`citationHtml()` in `lib/bibtex.ts`) instead
of the inert `<cite>` used when there's nowhere to send you.

**Exporting a draft.** The topbar's "⬇ Export" opens a dialog with three
paths (`lib/export.ts`, `ExportDialog.tsx`), all walking the node tree the
same way the editor renders it — `parseSegments()` on each node's own
`draftContent`, recursing into embedded children in document order — so
what's exported matches what's on screen rather than some separately
versioned snapshot:
- **Markdown** — headings by depth, bold/italic, links, and blockquotes;
  citations keep their plain visible label text rather than becoming
  footnotes. Real footnotes (from `node.footnotes`, not citations) *do*
  become proper Markdown footnotes — `[^fn3]` inline, with a `[^fn3]: ...`
  definition collected at the very end of the document under a `---` rule.
  Labels are a document-wide running count (`fn1`, `fn2`, ...), never the
  per-node-local number the editor itself shows next to a footnote — since
  a real Markdown renderer matches `[^label]` document-wide, reusing small
  per-node numbers as labels would silently conflate two different
  sections' own "footnote 1."
- **PDF** — the exact same Markdown, rendered back to a printable HTML
  page in a new tab, which then opens the browser's own print dialog;
  "Save as PDF" there is the actual PDF-generation step, so this needs no
  PDF-writing library of its own. `markdownToHtml()` understands its own
  sibling function's footnote syntax specifically (not general Markdown
  footnote syntax) — an inline `[^label]` becomes a superscript link, and
  the trailing `[^label]: ...` lines become a numbered list at the very
  end of the page, both connected by a matching `#fn-label` anchor.
- **LaTeX project** — a `main.tex` using `\section`/`\subsection`/
  `\subsubsection` and, past that depth, `\paragraph`/`\subparagraph`, with
  citations rendered as `\cite` or `\footcite` (a dialog toggle — the
  latter switches the preamble to `biblatex`/`\printbibliography` instead
  of `natbib`/`\bibliography`) plus a `references.bib` built from exactly
  the sources actually cited in the essay, zipped together with JSZip. Real
  footnotes round-trip the cleanest of the three formats here: LaTeX's own
  `\footnote{...}` is inline and self-numbering, so a footnote-ref marker
  converts straight to one, no separate label or definition needed.
  `buildLatexDocument` (`lib/export.ts`, shared by both the old-model and
  PM-doc exporters) assembles the preamble: `\documentclass[12pt]{amsart}`,
  1in margins (`geometry`), double-spaced (`setspace`'s `\doublespacing`).
  An essay's own abstract (its root's first child, titled exactly
  "Abstract") becomes a real `\begin{abstract}...\end{abstract}`
  environment placed *before* `\maketitle` — not the one-argument
  `\abstract{}` macro this used to emit: confirmed directly, `amsart`
  doesn't define that macro at all (it fails outright, not just a
  warning), and even the environment form needs to precede `\maketitle` or
  `amsart` warns about it. `formatBibtex` (`lib/bibtex.ts`) escapes a raw
  `&`/`%` in a field value — confirmed directly, an unescaped `&` in an
  ordinary journal/publisher name ("Journal of Foo & Bar") crashes the
  whole document's citation resolution, not just that one entry, which is
  what "the `.bib` file has the entries but nothing cites correctly in
  Overleaf" usually turns out to mean. Deliberately narrower than
  `texEscape` (used for this app's own prose): the rest of a BibTeX field's
  own conventional LaTeX markup (accents, `\emph{}`, `{Capitalization}`
  protection) is left untouched. `\footcite`'s own `biblatex` load gets
  `citestyle=authortitle`, matching the author-title convention this
  app's own citation rendering already defaults to elsewhere
  (`bibtex.ts`'s `citationLabelAuthorTitle`). When the device-wide author
  name (`lib/authorPreference.ts`, Sync → Your name) is set — the same
  gate the PDF export's own author line uses — `buildLatexDocument` also
  fills in `\author{}` (institution on its own line via `\\`, from the
  same "Include institutional affiliation" checkbox the PDF export
  already has), `\date{}` (`attributionDateText`), and `\thanks{}` for
  the essay's own acknowledgements chip (`Essay.authorNote`) — as its own
  top-level command right after `\author{}`, not nested inside it the way
  plain `article` conventionally takes `\author{Name\thanks{...}}`:
  confirmed directly, `amsart` rejects that nesting outright with a fatal
  class-level error.
- **Word document (`.docx`)** (`lib/docxExport.ts`) — formatted as closely
  as a plain `.docx` can get to "Manuscript" print mode: same Times New
  Roman 12pt body/10pt footnotes, double-spaced, 1in margins as that
  mode's own CSS (not whatever `citationStyle`/`citationPlacement` the
  dialog's shared selects currently hold for the *other* formats —
  manuscript's own footnote-placed, author-year citations specifically,
  the same way LaTeX export hard-codes manuscript's own abstract/heading
  treatment rather than following per-format settings). Deliberately
  reuses `exportPdf`'s own exact HTML-building pipeline
  (`pmEssayToMarkdown`/`essayToMarkdown` → `markdownToHtml` →
  `addPrintChrome` → `moveFootnoteCitationsPastPeriod` →
  `ensureCitationSpacing` → `addAuthorAttribution` → `pmReferencesHtml`/
  `referencesHtml`) rather than walking the essay's own document model a
  third time, so this module's own job is one well-scoped DOM walk (that
  HTML into `docx` library calls) instead of a fourth "what does the
  document actually say" implementation to keep in sync with the other
  three. A citation becomes a real Word footnote
  (`FootnoteReferenceRun`), not a numbered endnote list; author name,
  institutional affiliation, date, and the acknowledgements chip
  (`Essay.authorNote`) carry over the same way they do for the PDF path,
  through the same `addAuthorAttribution` call.

  Equations are embedded as images, not converted to Word's native OMML
  format (no accessible, trustworthy LaTeX-to-OMML converter exists to
  lean on) — `docxMath.ts` rebuilds each already-rendered KaTeX equation
  as a *plain* SVG (`<text>`/`<rect>`/`<path>`, positioned and styled from
  `getComputedStyle()`/`getClientRects()` on a live-mounted copy; KaTeX's
  own already-real nested `<svg>`s, for radicals and a few other symbols,
  copied straight through) rather than the more obvious `foreignObject`
  wrapping — confirmed directly, a `foreignObject` SVG can't be
  rasterized at all (`SecurityError: Tainted canvases may not be
  exported` — the Canvas spec marks it unconditionally unsafe) *and*
  doesn't even render embedded directly either (LibreOffice shows it as a
  blank box; vanishingly few embedded SVG renderers implement
  `foreignObject`, and there's no reason to expect Word's does where
  LibreOffice's doesn't) — while a plain SVG, including one using a
  custom embedded `@font-face` (`docxMathFonts.ts`'s own self-contained
  copy of KaTeX's stylesheet, fonts inlined as base64 so the isolated
  rendering context an embedded image gets never needs to fetch
  anything), was confirmed directly to render correctly. Not pixel-exact
  (a `<text>` element's own baseline is approximated from its bounding
  box, not read from real font metrics) but correct enough to read for
  the ordinary equations this is actually for. `docx`/`docxMath.ts`/
  `docxMathFonts.ts` (the last one alone is ~400KB, almost entirely
  KaTeX's own embedded font files) are all dynamically `import()`ed from
  `ExportDialog.tsx`'s own click handler, so nobody pays for any of that
  weight by opening the export dialog, only by actually clicking "Download
  .docx".

**Making a new version.** Clicking a section's version pill (`vN`) is a
single explicit action, not a dialog: it freezes the current text into a
new version, clears the section back to blank, and opens an inline split
screen — the whole width the section normally occupies splits into the
frozen old version on the left and the section's own live, fully-featured
editing surface on the right, right in the document flow rather than a
modal. The left side is read-only, but otherwise deliberately looks like
the real document rather than a stripped-down preview: `FrozenPreview.tsx`
mirrors SectionBlock's own markup (same headings, same citation/quote
styling) and recurses into embedded subsections' *current* content the
same way the live editor does — there's no separate frozen snapshot of a
whole subtree, only this one node's own text was ever versioned, so
"what it currently contains" is the closest thing to "what this looked
like" and is what makes the two sides genuinely comparable rather than a
sea of "→ Section Title" placeholders. "Revert to this version" restores
the old text (`revertToVersion`, unchanged from before); "Done comparing"
just stops showing the comparison and keeps whatever's been written on
the right. Because a subsection is just a marker embedded in its parent's
text (see above), clearing a section's text also clears whatever markers
were in it — its subsections become unreferenced (not deleted — their own
node records and history are untouched, and `loadNodeMap` deliberately
still walks every version's content, not just the live draft, so an
orphaned section stays resolvable for exactly this kind of frozen-version
display) until either reverting restores the old markers or new ones get
split off the new text.

Every version a section has ever had is kept — nothing is pruned — and
the 🕓 button next to the version pill opens the full list (newest first,
current one marked), each with its own non-destructive "View" that shows
it side by side with whatever's currently there without freezing or
clearing anything. That's the only difference from clicking the version
pill itself: browsing history is just look-don't-touch, so reverting to
something several versions back doesn't require re-living every version
in between the way the version-pill's freeze-and-clear action would.

## Importing a LaTeX project

"Import LaTeX project" (Drafts tab) turns a zipped `.tex`/`.bib` project
into a real draft — the mirror image of the LaTeX export above, but
necessarily far less exact: it's a small, deliberately narrow parser
(`lib/latexImport.ts`), not a LaTeX engine, built to make sense of what a
typical single-author paper's own `.tex` file actually contains, not the
whole language. Anything it doesn't recognize degrades to plain text
rather than being silently dropped.

- **Unzipping and file selection** happen in the browser (JSZip, same
  library the backup/export features already use) — nothing is uploaded
  anywhere. Every `.bib` file found is concatenated and parsed with the
  same lenient BibTeX parser "Add a source" uses; every `.tex` file is a
  candidate for the *main* file, picked by which one actually contains
  `\begin{document}` (falling back to sheer file size if none do), then
  the shallowest path, then a conventional name (`main.tex`, `paper.tex`,
  ...) — see `pickMainTexFile()`.
- **Sources come first.** Every new bib entry becomes a real `Source`
  (skipping any whose key already matches an existing local source, so
  re-importing the same project twice doesn't create duplicates) *before*
  the `.tex` file is parsed, specifically so `\cite`/`\citep`/`\citet`/
  `\footcite{key}` can resolve straight to a real citation chip
  (`citationHtml()`, the exact same one the editor's own "Cite a source"
  tool inserts) while parsing, rather than needing a separate
  patch-up pass afterward. An unresolvable key still degrades gracefully —
  a plain `[key]` in the text plus a warning shown in the import summary —
  rather than being dropped.
- **Structure**: `\section`/`\subsection`/`\subsubsection` become nested
  child nodes (a level skip, e.g. a `\subsubsection` with no enclosing
  `\subsection`, just nests under the nearest real ancestor instead of
  fabricating a placeholder one); a `\begin{abstract}` becomes its own
  leading "Abstract" child if present; `\textbf`/`\textit`/`\emph`/
  `\underline` and a `quote` environment become their normal editor
  equivalents (`<b>`/`<i>`/`<u>`/`<blockquote class="quote">`).
- **Math**: inline `$...$` becomes a real `math-inline` equation marker,
  and both `\[...\]` and `$$...$$` (two spellings of the same thing)
  become a `math-block` one — `findNextBlockExtraction()` pulls a display
  equation out as its own block the same way `convertBody` already does
  for a `quote` environment, so it never ends up nested inside a `<p>` it
  isn't part of. The raw LaTeX source goes straight onto the marker's own
  `data-latex`, unescaped/unconverted (it's math source, not prose) — the
  same shape `export.ts`'s own `\documentclass`/PM-doc exporters already
  round-trip back out, and what `pmMigration.ts` already knows how to
  read into a real `math_inline`/`math_block` PM node.
- **Footnotes are the interesting case.** Every `\footnote{...}` is
  checked against the resolved bibliography *first*, through two matchers
  in `matchFootnoteToSource()` (`lib/latexImport.ts`):
  - A **shorthand-citation** check first, for a footnote that's *nothing
    but* a compact hand-typed citation — anchored to the whole trimmed
    footnote text, not just a prefix, which is what actually enforces "no
    extraneous text": a real sentence that happens to mention a name
    simply doesn't match this shape at all. Recognizes `Lastname`,
    `Firstname Lastname`, optionally followed by `, Title` (plain,
    `\textit{...}`-wrapped, or quoted — formatting is already gone by the
    time this runs) and/or a trailing page reference (`p. 12`, `p12`,
    `pp. 12-15`, `pp 12–15`, ...) in any combination — see
    `parseShorthandCitation()`/`resolveShorthandCitation()`. A bare last
    name, or last name + title with no year at all, is only ever accepted
    here when it resolves to a **unique** source; two sources sharing a
    surname fall back to the surname alone being ambiguous, get
    disambiguated by a given first name or by title-keyword overlap when
    either is present, and stay unresolved (never guessed at) otherwise.
  - Free-text scoring as a fallback, for a footnote embedded in an
    otherwise ordinary sentence: mentions a known source's year and/or
    author's last name, optionally reinforced by title-word overlap or a
    bare page reference, with a year or author match specifically required
    (title/page overlap alone is deliberately never enough, precisely so
    an ordinary aside that happens to share a word — or a number that
    looks like a page — with someone's paper doesn't get misidentified).
    Like the shorthand matcher, this only ever returns a *uniquely*
    top-scoring source — a tie is treated as no match, not a coin flip.

  Either way, a footnote that resolves becomes a real citation; one that
  doesn't clear either bar becomes an actual footnote (a fresh `Footnote`
  entry plus its `<sup>` marker, the same shape "Insert footnote" produces
  by hand). A `\footcite{key}` is never run through either matcher at all
  — it already names a bibtex key explicitly, so it's just a citation,
  resolved the same way `\cite` is.
- **What's imported** (a summary shown after the fact): how many
  bibliography entries were added vs. already existed locally, how many
  footnotes were recognized as citations vs. kept as real footnotes, and
  any warnings (an unresolved citation key, mainly).
- **Persistence** (`models/latexImportRepo.ts`) writes the parsed tree
  directly as `Essay`/`EssayNode` records with ids already assigned during
  parsing (rather than going through `essaysRepo.createEssay`/
  `createChildNode`, which each mint their own) — the one part of the
  whole flow that isn't a pure function, kept as thin as possible around
  the actual parser so the parser itself (unzipping and DB writes aside)
  stays fully unit-testable without a database at all
  (`lib/__tests__/latexImport.test.ts`).

## Mobile layout

Below a 720px viewport width, four things change; nothing else does —
splitting, versioning, comments, citations, and export all work exactly
the same way on mobile as on desktop.

- **The app-level topbar (brand, tabs, Backup/Sync) wraps onto two rows
  instead of one.** With four tabs, the single-row layout could run wider
  than a narrow phone's screen with nothing to indicate it — Backup/Sync
  would end up positioned off the right edge, reachable only by a
  horizontal scroll nothing invited you to try. `flex-wrap` on `.topbar`
  lets the tab row drop to its own line below brand/Backup/Sync (which
  stay short enough to always fit on the first line together), and that
  tab row is independently horizontally scrollable in case even four tabs
  alone don't fit a particularly narrow screen. `.essay-header` reuses the
  same `.topbar` class but doesn't have a `.tabs` child, so this never
  visibly changes anything there — its own content (an already-flexible
  title input) just shrinks to fit rather than needing to wrap.
- **Every modal is a full-screen view instead.** `Modal.tsx` is the one
  place every dialog in the app goes through (add/detail source, the
  citation/quote/link pickers, export, sync settings), so this is a single
  branch there: below the breakpoint it renders as `position: fixed; inset:
  0` with a pinned "← Back" bar, instead of a backdrop behind a centered
  card. No dialog anywhere had to change its own code for this.
- **The outline and comments aren't side columns.** There's no room for
  them to coexist with the document on a phone screen, so on mobile they
  simply aren't rendered as persistent columns at all — two toolbar buttons
  ("☰ Outline," "💬 Comments") open them as their own full-screen views
  (through the same `Modal`). Comments there render as a plain scrollable
  list (`CommentsPanel`'s `mode="list"`) rather than the desktop's
  margin-aligned cards, since there's no document visible alongside them to
  align a card against; tapping a row jumps back into the document at that
  section.
- **The version-compare split screen stacks vertically instead of
  side-by-side**, and — on both orientations, not just mobile — each pane
  scrolls independently rather than growing together with the surrounding
  page, so comparing a long old version against a long new one doesn't mean
  scrolling the whole page just to read the bottom of one side.

## Syncing across devices

Sync is opt-in and rudimentary by design: no realtime updates, no
conflict-resolution UI, one polling interval. What it does do: every
device keeps a full local copy of everything in IndexedDB (nothing here
changes that — sync is a reconciliation pass layered on top, not a
replacement for local storage), and PDFs and essay drafts are encrypted
before they ever leave the device.

**Two independent guards, not one.** An account is identified by signing
into a **Google account** (via Firebase Auth) — that's what a Firestore
security rule checks, so nobody without access to that specific Google
account can even fetch your ciphertext. Separately, an **AES-256 encryption
key never leaves the device it was created or imported on** — Google
sign-in is not a substitute for it, and vice versa: someone who somehow got
your Google session could read nothing but ciphertext, and someone who
somehow got your key still can't reach Firestore without also being signed
into the right Google account. Moving the key to a new device (QR code, key
file, or pasted text) is what "adding a device to your account" means;
there is no password and no separate signup, just Google sign-in plus that
key.

It talks to **Firestore only** — deliberately not Cloud Storage, even for
PDFs (see "PDFs through Firestore" below) — specifically so the whole
thing stays usable on Firebase's no-billing-required **Spark** (free)
plan. As of late 2024 Google requires the pay-as-you-go Blaze plan just to
*provision* a Cloud Storage bucket at all, even to stay within its own
free-tier limits, which would have made "free to run" and "uses Storage"
mutually exclusive.

**Setting up your own Firebase project.** This is a single static HTML
file with no server of its own, so it can't ship a working sync backend
out of the box — each install points at *your own* Firebase project:

1. Create a Firebase project (free tier is enough), enable **Firestore**,
   and under Authentication → Sign-in method enable **Google** (not
   Anonymous — the whole point now is a real, checkable identity).
2. Set these Firestore rules (`accounts/{userId}` here is the signed-in
   Firebase Auth **uid**, not a locally-generated id; the recursive
   `{document=**}` covers the flat essays/nodes/sources collections, the
   `meta/account` fingerprint doc, and the nested `blobs/{id}/chunks/{i}`
   subcollection PDFs live in, at any depth, with one rule):
   ```
   rules_version = '2';
   service cloud.firestore {
     match /databases/{database}/documents {
       match /accounts/{userId}/{document=**} {
         allow read, write: if request.auth != null && request.auth.uid == userId;
       }
     }
   }
   ```
   This is genuine per-account enforcement, not obscurity: Firestore itself
   refuses a request whose signed-in uid doesn't match the path, regardless
   of whether the caller knows or guesses another account's id.
3. In Project settings → "Your apps," add a web app (`firebase init
   hosting` typically already leaves you with one). Its config object is
   what Sync settings needs — but see the next section before pasting it
   in by hand.

**If this app is deployed on that same project's own Firebase Hosting**
(see "Deploying to Firebase Hosting" below), it doesn't need pasting in at
all: `detectHostingConfig()` in `sync/firebaseConfig.ts` fetches Hosting's
own reserved `/__/firebase/init.json` on startup, which Firebase Hosting
auto-serves with the project's config for exactly this purpose, and stores
whatever it finds (tagged `source: 'auto'`) — so every visit to that
hosted URL, on every device, is already connected to the right project
with nothing typed in. This only resolves to something real when actually
served *by* Firebase Hosting for a project that has a registered web app;
running the app any other way (`npm run dev`, a downloaded HTML file, a
different host) gets a 404 there, and Sync settings falls back to the
manual-paste form below. An explicitly pasted-in config is never
overwritten by auto-detection, even on an origin that also has one — the
"Use a different project" button in Sync settings is how a device opts
back into pointing at a project by hand.

Once one way or the other gets a config in place, the rest of setup is
the same:

**Signing in and setting up a key.** Sync settings' "Sign in with Google"
button uses Firebase Auth's normal OAuth popup flow — which needs a real
`https://` (or `localhost`) origin, so it doesn't work from a copy of this
app opened straight off disk over `file://`; use the hosted copy (or `npm
run dev`) to sign in, and the key can then be exported to a device running
however you like. Once signed in, what happens next depends on whether
this Google account has ever had a key set up anywhere before, which the
app checks via a small non-sensitive fingerprint doc it keeps in Firestore
(see "The key-fingerprint check" below) — never the key itself:

- **Never set up before** → "Create key" generates a fresh AES-256 key
  right there in the browser (or "Use an existing key" if you're deliberately
  restoring one from a backup file on a brand-new account).
- **Already set up, this device doesn't have it** → the app refuses to
  silently mint a second, conflicting key. Instead it prompts you to bring
  over the *existing* key: scanning another device's QR code, uploading its
  downloaded key file, or pasting the key JSON directly. Camera-based QR
  scanning needs a secure context (`https://`, or `localhost`) to get
  camera access at all; on an origin that can't get there it falls back to
  a plain message and the key-file/paste paths, which work everywhere. Each
  candidate key is checked against the account's stored fingerprint
  *before* being adopted, so pasting the wrong device's key is rejected
  with an explanation rather than silently corrupting sync.
- **Lost the key file entirely** → a deliberately buried "I've lost the key
  file — reset this account instead" link, behind a warning box, a
  type-"RESET"-to-confirm text box, and a native confirm dialog. This wipes
  every remote document for the account (structured records, PDF blob
  chunks, the fingerprint doc) and bootstraps a brand-new key — a genuine
  last resort, since it permanently orphans any other device still holding
  the old key, which is exactly why it's made this hard to reach by
  accident rather than offered as a normal option.

The key/bundle payload transferred by QR/file/paste is just `{ key, v }` —
the key alone; which account it belongs to is Google sign-in's job, not
the bundle's.

**What's encrypted, what isn't.** The policy (`SENSITIVE_FIELDS` in
`syncEngine.ts`) is: every user-editable field is AES-256-GCM encrypted
client-side before being written to Firestore, bundled as one `_enc:
{iv, data}` field per document — an essay's title, a section's title and
its `draftContent`/`versions` (so: the actual prose, and every comment
attached to any version), a source's whole BibTeX entry plus its
free-text comment and its PDF's original filename, a quote bank entry's
text/annotation/page number, a footnote's or graveyard fragment's own
HTML. PDF bytes are encrypted the same way before being chunked into
Firestore documents (see "PDFs through Firestore" below), with the IV
kept on the manifest document. Left as plaintext metadata: `id` and other
system-generated references — a node's `essayId`, an essay's
`rootNodeId`, a quote's `sourceId`, a PDF's `pdfBlobId`, and so on, none
of which are ever user-typed content, and which node has which parent
(implicit in `draftContent`'s markers, themselves inside the encrypted
prose) — plus `createdAt`/`updatedAt`/the deletion tombstone, which are
system-stamped rather than user-entered, and which for `updatedAt`
specifically *has* to stay plaintext no matter what: Firestore needs to
filter and sort on it server-side for incremental sync's own
`where('updatedAt', '>', cursor)` queries to work at all. This split is
deliberate, not laziness: it's what lets a device list which local docs
are dirty and pull only what's changed without decrypting everything
first, while still keeping every piece of actual user content — not just
the prose — unreadable to anyone who can merely read your Firestore data.

One of those plaintext metadata fields, `pdfBlobId`, is also optional —
`removeSourcePdf` sets it to `undefined` rather than deleting the key
outright, the ordinary "how an optional field is cleared" idiom everywhere
else in this codebase. `encodeForRemote` used to pass that straight
through into the plain object handed to `setDoc()`, which real Firestore
(confirmed directly) rejects outright — `Function setDoc() called with
invalid data. Unsupported field value: undefined` — the moment a source
with a since-removed PDF next got pushed. Unlike a *sensitive* field's
`undefined` (harmless: `JSON.stringify`, which sensitive fields go through
on their way into `_enc`, already drops an `undefined`-valued object
property on its own), a plain metadata field going straight to Firestore
needed handling here specifically. The fix just omits any metadata field
whose value is `undefined` from the object built for `setDoc()` at all: this
is already a plain (non-merge) `setDoc()` that replaces the whole remote
document, so a key that's simply not present in the object being written
ends up absent from the resulting document exactly as an explicit "delete
this field" sentinel would, with no need for one.

This wasn't always the policy — titles, a source's BibTeX/comment/PDF
filename, and a quote's page number used to sit in that same plaintext
metadata, unencrypted (`CURRENT_ENCRYPTION_VERSION` in
`sync/collections.ts` — bumped to 2 for this tightening, with the version
history documented right there). Rather than leaving already-synced
accounts stuck with old, less-encrypted remote data forever, each
account's own remote `meta/account` doc records the encryption version
its data is *confirmed* fully in; the next device to sign in and sync
checks that first, and if it's behind, runs `migrateAccountEncryption()`
before anything else that pass — a full read of every document in every
synced collection, decoding each one (already has to tolerate a doc that's
entirely old-shape, entirely new-shape, or any mix, since a doc can easily
have been pushed once years ago and never touched since) and re-encoding
it under the current policy, then writing it straight back. `updatedAt`
(and everything else that was never sensitive) passes through completely
unchanged, so this can never look like a real edit to any other device's
last-write-wins comparison — only the *shape* of the ciphertext changes,
never the content or its timestamp. This costs one full collection scan
per account, the first time any device syncs after the policy changes —
never once per device, since the migrated version is recorded remotely
the moment it finishes.

**PDFs through Firestore.** A Firestore document caps out at ~1MiB, so a
PDF (encrypted, then base64-encoded) is split into 700,000-character
chunks well under that cap: one manifest document
(`accounts/{uid}/blobs/{blobId}`, holding the encryption IV and a chunk
count) plus that many chunk documents in a `chunks` subcollection under it,
each just one base64 string field. A local blob not yet known to have been
pushed is uploaded once (blob ids are never reused for a different file,
so simple "pushed already?" membership is enough — no timestamp comparison
needed); a blob referenced by a synced Source but missing locally is
reassembled from its manifest and chunks and decrypted. The tradeoff for
staying on Firestore alone: a multi-MB PDF costs several Firestore
read/write operations instead of one Storage upload/download, which counts
against the Spark plan's daily quota (50K reads / 20K writes free per day)
faster than Storage's own free tier would have — worth knowing if syncing
many or large PDFs.

**When a document's own encrypted payload is too big for one field.** PDF
bytes aren't the only thing that can outgrow a single ~1MiB Firestore
field — a source's compressed page text can too, and unlike a PDF this
lives on the source's own document, inside `_enc`, not a separate blob. A
real account hit this directly: a long PDF's `pageHtmlCompressed` (already
gzipped) was itself past a megabyte, and by the time that's base64-tagged
for JSON (`jsonReplacer` in `lib/crypto.ts`, so the underlying
`Uint8Array` survives the trip through `JSON.stringify`) and the resulting
ciphertext is base64-encoded *again* to store as a Firestore string field,
it's roughly its own size times 1.8 — comfortably past the field cap
before anything else on the document even counts. Firestore's rejection
for this ("`Property _enc contains an invalid nested entity`") is
Firestore's own wording for an oversized *nested* field value specifically
— distinct from the plainer "Unsupported field value: undefined" it gives
for a top-level problem (see the `pdfBlobId` incident above) — which is
part of why this one took an actual production report, a real Firestore
emulator run to rule out several other theories, and a round of
document-identifying diagnostics (`describeLocalDoc`/`describeValue` in
`syncEngine.ts` — a shallow, content-free structural report of a failing
document's own fields, safe to log to the console since it only ever
shows shapes and byte counts, never real user text) before landing on the
actual cause.

The fix is the exact same chunking scheme PDF blobs already use, applied
to `_enc` itself: `encodeForRemote` checks the encrypted payload's own
base64 length before writing anything, and once it's over the same
700,000-character threshold, the `data` half moves out into an
`encChunks` subcollection under the document (small per-chunk docs, same
shape a blob's own `chunks` subcollection uses) while the field actually
left on the document becomes a small pointer —
`{iv, chunked: true, totalChunks}` — instead of the ciphertext directly.
`decodeFromRemote` checks for that pointer shape and, when present,
reassembles the chunks before decrypting; a document whose payload fits in
one field (the overwhelming majority) never touches any of this. Verified
directly with a dedicated sync test pushing a two-million-character
`draftContent` through the real chunking path — and, since the in-memory
fake Firestore these tests otherwise run against didn't actually enforce
any size limit at all (so this specific bug could have shipped without a
single test noticing), `fakeFirestore.ts`'s `setDoc` now also rejects an
oversized field the same way real Firestore does, with the same "nested vs.
top-level" wording distinction, so a future regression of this kind fails
locally instead of only ever surfacing in production.

Chunking a large payload immediately surfaced the next problem in the same
family: `"Write stream exhausted maximum allowed queued writes"` — a
Firestore client-SDK flow-control limit on how many mutations can be in
flight on its one write stream at once (around 500), not a Spark-plan
quota (those fail with a distinctly different, quota-specific error, and
are counted per *day*, not per moment). Both the PDF-blob chunking and the
`_enc` chunking above were firing every one of their chunk writes as
independent `setDoc()` calls via one `Promise.all` — fine for the common
case of a handful of chunks, but a many-page, heavily-illustrated PDF under
the experimental layout extractor (which embeds each page's own raster
images as base64 PNGs) can easily need several hundred 700,000-character
chunks, comfortably over that limit. `writeChunkedDocs` in `syncEngine.ts`
replaces both call sites: it pages the chunk writes into `WriteBatch`es of
at most 500 operations each (Firestore's own hard cap per batch) and
commits them one at a time — a batch is one atomic network round trip
rather than N independent streamed mutations, and awaiting each batch
before starting the next keeps the number of writes actually in flight at
any moment bounded by a single batch's worth, never a whole PDF's. Confirmed
against a genuinely paced write path directly: the in-memory fake Firestore
didn't model this failure mode at all until now either (every fake `setDoc`
resolved as fast as the synchronous code around it, so a `Promise.all` of a
thousand of them never actually got the chance to look like real concurrent
writes) — it now tracks how many `setDoc()` calls are simultaneously in
flight (via a real microtask yield inside the fake, deliberately *not* a
`setTimeout`, so a test using `vi.useFakeTimers()` isn't left waiting on a
timer nothing ever advances) and fails the same way real Firestore does
once too many overlap, plus enforces `writeBatch()`'s own 500-op cap — so a
dedicated test pushing 1,200 synthetic writes through `writeChunkedDocs`
directly (spanning three batches) actually exercises the pacing logic
itself, rather than only ever being validatable against real Firestore in
production after the fact.

**How sync actually decides what to send.** Every local record already
carries an `updatedAt`; each pass pushes anything newer than the last push,
and pulls anything remote newer than the last pull, applying a remote
change locally only if it's newer than what's already there
(last-write-wins, no merge) — via `backend.docs.put` directly rather than
through EssaysView/SourcesView's own state, which is why a pass that pulls
anything also fires a `sync/syncEvents.ts` notification those views
subscribe to, so a background sync doesn't leave an already-open list
looking stale until it happens to remount on its own. Deletion is a
tombstone (`deleted: true` plus a fresh `updatedAt` on the essay, source,
or node record — see the `deleted` field's own doc comment in
`models/types.ts`), not a hard delete, specifically so a deletion is itself
a synchronizable *change*; every list/read in `essaysRepo`/`sourcesRepo`
filters tombstoned records out, so nothing else in the app needs to know
this exists. Sync runs automatically every 30 seconds while the app is
open (toggle in Sync settings) and on demand via "Sync now."

**The security model, stated plainly.** This is genuine per-account access
control, not obscurity: the Firestore rule requires the caller's signed-in
Firebase Auth uid to match the path being read or written, which Firestore
itself enforces server-side — knowing or guessing someone else's account
id gets you nowhere. On top of that, independently, anything worth reading
is encrypted client-side with a key that never reaches Firebase at all —
so even a compromised or curious server operator (who, unlike an outside
attacker, *does* pass the Firestore rule for every account) sees only
ciphertext. The two guards protect against different things and neither
stands in for the other: Google sign-in without the key gets you
inaccessible ciphertext; the key without being signed into the right
Google account never gets Firestore to hand over anything to decrypt in
the first place.

**The key-fingerprint check.** So that a second device can tell "this
account already has a key, and it isn't the one I have" *before* touching
any real data, each account keeps one small Firestore doc
(`accounts/{uid}/meta/account`) holding a SHA-256 fingerprint of the raw
key bytes — never the key itself; a fingerprint doesn't let anyone
reconstruct or verify-by-brute-force the actual key any faster than
guessing at random. The Firestore rule above scopes that doc to the
account's own uid same as everything else, so only the signed-in owner can
even read whether one exists.

**Testing sync locally.** `?fbEmulator=host:firestorePort:authPort` on the
app's URL (e.g. `?fbEmulator=127.0.0.1:8180:9199`) points Firestore/Auth at
a local `firebase emulators:start` suite instead of the real project — for
trying out sync, or testing security-rule changes, against disposable
local data. Not something an end user ever needs to set.

**Known gaps.** No realtime listeners — a change on another device shows
up on the next 30-second tick or manual sync, not immediately. No conflict
UI — a genuine simultaneous edit on two devices just keeps whichever
timestamp is later, silently. Deleting a source removes its blob chunk
documents' *local* reference immediately but doesn't delete the remote
copies (a minor, unreclaimed storage cost, not a correctness issue). A
fresh device seeds its own local demo essay/source (see `seed.ts`) before
it ever syncs, so the first sync from a second fresh device will carry its
own separate copy of that same demo content in as a genuinely distinct
essay — harmless, just occasionally a mildly confusing duplicate the first
time two brand-new installs meet each other.

**The cursor watermarks, and two races that used to exist around them.**
Each device tracks its own local "pushed up to" and "pulled up to"
watermarks. Two subtleties in how those advance were found (via the
sync test suite — see below) and fixed:
- *Push could clobber a newer remote edit.* "Dirty since I last pushed"
  only meant "I have a change to send" — it said nothing about whether the
  remote copy had moved on without this device knowing (its first-ever
  sync of a doc it's actually had all along, after another device already
  pushed something newer). Push now reads the remote doc's own `updatedAt`
  before writing and skips if what's already there is newer — one extra
  read per dirty doc, making push symmetric with pull's own always-existing
  last-write-wins check.
- *An empty pull pass could poison future pulls.* The pull watermark used
  to be stamped with wall-clock "now" at the end of *every* pass, even one
  that pulled nothing. If another device later pushed something whose own
  `updatedAt` happened to predate that now-advanced watermark — which
  genuinely happens, not just in theory: restoring an old local backup
  (see "Backup & restore" below) deliberately preserves each record's
  original `updatedAt` rather than bumping it to "now," so a merge-mode
  restore can't overwrite newer local work with older backup content —
  this device would never pull it, having never actually seen it. The
  watermark now only ever advances to the latest `updatedAt` a pass
  actually *observed* in its own query results; an empty pass observes
  nothing, so it no longer moves the watermark at all, and nothing pushed
  later can end up "behind" a watermark that never legitimately passed it.
  Sync settings' "Force a full resync" button (next to "Sync now") remains
  as a manual fallback for the narrower race the fix doesn't fully close
  — two devices' pushes crossing paths within the same pass — by ignoring
  the watermarks entirely for one pass; it's always safe to run, since the
  per-doc last-write-wins check still applies underneath, just costlier
  (it re-reads everything instead of only what changed).

Both races, plus ordinary multi-device propagation, tombstoned deletions,
PDF blob round-tripping, the encryption-key fingerprint gate, account
reset, quote bank and graveyard propagation (including a graveyard
fragment staying listed after the node it references is deleted — see the
quote bank/graveyard section above), an account that predates the quote
bank/graveyard entirely syncing cleanly and then adopting them without
issue (both devices simply never write to those collections until one of
them starts — nothing about a collection with zero prior documents needs
special-casing), a node saved before footnotes existed (no `footnotes`
field on the object at all, not even an empty array) syncing cleanly and
then having a footnote added on top of it, overlapping concurrent
`runSyncPass` calls sharing one pass instead of double-running (see
`syncEngine.ts`'s own `inFlightPass`), that a fresh push never leaves any
user-editable field in plaintext (`src/sync/__tests__/encryptionPolicy.test.ts`
inspects the raw fake-Firestore document directly, not just what comes
back out through decryption), and the encryption-policy migration itself —
a hand-seeded account in the old, partially-plaintext shape gets fully
re-encrypted on its next sync with `updatedAt` untouched, the remote
`encryptionVersion` recorded afterward so a second sync doesn't redundantly
re-touch it, and a brand-new account never running the migration at all —
are covered by an automated test suite (`npm test`, `src/sync/__tests__/`)
that runs the real sync code
against in-memory fakes of Firestore, Auth, and each device's own local
storage (`src/test/`) — no network or emulator process needed, so it runs
in a couple of seconds and stays easy to extend with more scenarios as
they come up. `SYNCED_COLLECTIONS` in `syncEngine.ts` is the single list
every push/pull loop iterates over generically, so a new collection (the
quote bank and graveyard both went in this way) is a matter of adding it
there plus its `SENSITIVE_FIELDS` entry, not touching the loops themselves.

This was verified end-to-end against a real `firebase emulators:start`
Firestore + Auth instance (not just unit-level pieces), across three
independent browser profiles: one Google identity signing in fresh and
bootstrapping a key; that same identity signing in on a second device with
no local key, correctly refusing to bootstrap a second one and instead
detecting the existing account, rejecting a deliberately-wrong key with an
explanation, then accepting the correct key transferred by file and
successfully syncing (an edited essay's text and a ~2MB PDF blob both
propagating byte-for-byte through the chunking scheme above); and a
*different* Google identity confirmed unable to see any of the first
account's data, exercising the `request.auth.uid == userId` rule for real.
What's *not* verified this way is the actual interactive Google
popup-sign-in click-through itself: this sandbox's network policy blocks
both Firebase's production domains and, it turns out, the handful of
external calls `signInWithPopup` needs to even open a popup, regardless of
the Auth emulator being otherwise fully reachable. Everything downstream
of "a Google account is signed in" — including the emulator's own uid,
fingerprint doc, and Firestore rules — was exercised for real by signing in
through the Auth emulator's documented `signInWithCredential` test path
instead of the popup UI; only that one interactive step needs confirming
yourself, on a live project, before relying on this.

## Backup & restore

Independent of sync — this works with no Firebase project or account
configured at all, since it's just a snapshot of what's already local.
"💾 Backup" in the topbar (`lib/backup.ts`, `BackupDialog.tsx`) exports
*everything* on the device (every essay, section, version, comment, the
text graveyard, source, saved quote, and PDF) as one `.zip` — a
`data.json` manifest plus a `blobs/` folder — for safekeeping or moving to
a new browser/device by hand. `quotes`/`graveyard` are read with `?? []`
on restore, so a backup made before either feature existed still restores
cleanly — it just has nothing to contribute for them. Covered by
`src/lib/__tests__/backup.test.ts`: a manifest built with that older
(pre-quote-bank/graveyard) shape restores without error in both merge mode
(existing local quotes/graveyard entries survive untouched) and replace
mode (wiped along with everything else, same as any other replace restore
— there's nothing in an old snapshot to bring them back as), plus a
plain export → wipe → restore round trip for the new collections
themselves.

Unlike sync's payload, this file is **not encrypted**: it's meant to
leave the device only under your own control (onto your own disk, into
your own cloud drive), not to cross a network boundary the way a sync
payload does, so there was no reason to pay the complexity of key
management twice for the same data.

Restoring offers two modes:
- **Merge** (the default, safe to run anytime): applies a backup record
  only where it's newer than what's already local — the same
  last-write-wins rule sync uses — so restoring an old backup on top of
  newer local work can't clobber that work, and can't resurrect something
  you deleted more recently than the backup was taken.
- **Replace everything**: wipes local data first, then loads the backup
  verbatim. This is the actual disaster-recovery path — "this device's
  data is gone or corrupted, put it back exactly as the backup has it" —
  and is guarded by a confirmation since it's the one destructive option
  here.

A restore ends by reloading the page, since a restore (especially in
replace mode) can touch or wipe data that several already-mounted views
loaded independently on their own mount — reloading is the simple way to
guarantee nothing on screen is left showing stale pre-restore state.

## Deploying to Firebase Hosting

`.github/workflows/firebase-deploy.yml` builds the app (the normal
multi-file `npm run build`, not `build:onefile` — a real host serves
per-asset files with its own caching, so there's no reason to pay for
everything-inlined-as-one-file here) and deploys `dist/` to Firebase
Hosting on every push to `claude/essay-workflow-manager-y7gklc` (this
repo's current default branch — update that branch name in the workflow
if that ever changes), or on demand via the Actions tab's "Run workflow"
button. `firebase.json`/`.firebaserc` point it at the `notes-16464`
project.

It authenticates with a **plain Google Cloud service account key**, not
Firebase's own `firebase init hosting:github` flow — that flow works by
installing a Firebase-controlled GitHub App on the repo, which is exactly
the kind of standing third-party GitHub access this setup avoids. A
service account key is just a credential your own workflow holds (as a
GitHub secret, revocable any time from the Cloud Console, never granting
GitHub itself anything): set it up once, by hand, like this.

1. **Create the service account.** Open
   [console.cloud.google.com/iam-admin/serviceaccounts?project=notes-16464](https://console.cloud.google.com/iam-admin/serviceaccounts?project=notes-16464)
   and click **Create Service Account**. Any name works (e.g.
   `github-actions-deploy`); you can skip granting it a role in this
   wizard — the next step does that more precisely.
2. **Grant it deploy access.** Open
   [console.cloud.google.com/iam-admin/iam?project=notes-16464](https://console.cloud.google.com/iam-admin/iam?project=notes-16464),
   click **Grant Access**, enter the service account's email (it looks
   like `github-actions-deploy@notes-16464.iam.gserviceaccount.com`), and
   give it the **Firebase Hosting Admin** role
   (`roles/firebasehosting.admin`) — that's the minimum needed to deploy
   Hosting. If a deploy ever fails with a permissions error, add **Firebase
   Viewer** too; some project configurations want both.
3. **Create a key for it.** Back on the service accounts page, click into
   the one you made → **Keys** tab → **Add Key** → **Create new key** →
   **JSON**. This downloads a `.json` file — treat it like a password from
   here on (don't commit it, don't paste it anywhere but the GitHub secret
   below).
4. **Add it as a GitHub secret.** In this repo on GitHub: **Settings** →
   **Secrets and variables** → **Actions** → **New repository secret**.
   Name it exactly `FIREBASE_SERVICE_ACCOUNT`, and for the value, open the
   downloaded JSON file and paste its *entire contents* (the whole `{
   "type": "service_account", ... }` object) as-is.
5. **Delete the local copy** of the JSON key file once it's safely stored
   as the secret (or move it somewhere access-controlled if you want to
   keep a copy — either way, don't leave it sitting in a downloads
   folder).
6. Push to the branch above, or use **Run workflow** on
   `firebase-deploy.yml` in the Actions tab, to trigger a deploy. The
   workflow writes the secret to a temporary JSON file for
   `GOOGLE_APPLICATION_CREDENTIALS` (which is how `firebase-tools`
   authenticates as a service account in CI — no browser login, no stored
   OAuth token) and deletes that file again once the deploy step finishes.

If a deploy fails with something like "no currently active project" or a
missing-site error, Hosting itself may not be fully provisioned yet for
`notes-16464` — running `firebase init hosting` once from your own machine
(logged in as yourself, not the service account) against this project
will sort that out; the checked-in `firebase.json`/`.firebaserc` don't
need to change for it.

## Installable / offline on Android

The deployed (Firebase Hosting) build is a real installable PWA:
`vite-plugin-pwa` (configured in `vite.config.ts`, only for the normal
multi-file build — see that config's own comment for why `build:onefile`
deliberately skips it: a service worker needs a real HTTPS origin, which a
single file opened off disk or embedded elsewhere never has) generates a
web app manifest and a Workbox service worker that precaches the entire
app shell — JS, CSS, icons, and pdf.js's own worker script (`pdf.worker-
*.mjs`, a couple MB on its own, which the plugin's *default* precache glob
misses entirely — a real gap, since without it "works offline" would stop
being true the moment someone actually opened a PDF). On Android, Chrome's
own "Add to Home screen" / install prompt picks up the manifest
(`name`/`icons`/`display: standalone`) and installs it as a standalone app
with its own icon, no browser chrome — and once installed, the service
worker serving everything from its own cache is what makes it keep working
with no network at all, which is the whole point of "installed" here: this
app's actual data already lives entirely in IndexedDB (see "How it's
organized" above), so the only thing standing between "installed" and
"works offline" was ever the app's own code being fetchable without a
network round trip.

The three PNG icons in `public/icons/` (a plain one at two sizes, plus a
maskable variant with generous padding — Android can crop a maskable icon
to a circle/squircle/rounded square, so its important content has to sit
safely inside roughly the inner 80%, unlike the plain icons which can use
the full canvas) were generated once from the existing `favicon.svg` logo
rather than drawn separately, so the installed app's icon is the same mark
already used for the browser tab. `registerType: 'autoUpdate'` means an
already-installed copy silently picks up a new deploy's service worker in
the background rather than needing an explicit "update available" prompt
— appropriate for a single-maintainer prototype without a real release
process, though a wider audience might want the update to at least
announce itself before swapping the cache out from under an open tab.

OCR (`lib/ocr.ts`) is the one real exception to "works offline once
installed": it fetches tesseract.js's own worker/wasm from a CDN on first
use, same as when running online in a browser tab — nothing about
installing the app changes that, and precaching a third party's CDN
resources into this app's own service worker isn't attempted here.
Reading, writing, and quoting from anything already local (essays,
already-extracted source text, an already-downloaded PDF) all work with no
network at all, installed or not.

## What's stubbed / simplified in this prototype

- `src/lib/pdf.ts` points pdf.js's `cMapUrl`/`standardFontDataUrl` at a
  jsDelivr CDN build matching the pinned `pdfjs-dist` version, rather than
  bundling those (large, many-small-files) resources into the single HTML
  file. A PDF using an embedded CJK/Type0 font or a non-embedded standard
  font needs one of these to render correctly; left unset, pdf.js fetches
  them by filename from a path relative to the page, which — for a
  double-clicked local file — resolves against its own `file://` location
  and can be refused outright by the browser (each `file://` URL is a
  unique, opaque origin), not just render with a fallback glyph. This only
  matters for a PDF that actually needs one of those files; opening the
  file directly needs internet access for that specific case (the hosted
  preview's own sandbox blocks the request via CSP either way, which just
  means degraded fonts there, not a crash).
- The Google Drive backend is an interface skeleton only (see above) —
  wiring up real OAuth + Drive API calls is future work, not needed to
  demonstrate the abstraction boundary.
- The rich-text editor is a plain `contenteditable` with a small toolbar
  (bold/italic, citation, quote, split); no autosave conflict resolution,
  undo stack beyond the browser's native one, or collaborative editing.
  Split, demote, and drag-and-drop are the only structural actions — moving
  a run of *text* (rather than a whole section) to a different section is
  just the browser's own cut/paste.
- Placeholder section titles ("Section 2.3.1: Untitled") are numbered from
  where a split lands at the moment it happens; splitting again earlier in
  the document renumbers any sibling that still has its auto-generated
  title (so numbers don't go stale), but never touches a title you've
  actually edited.
- PDF search is a naive substring match over extracted text, not fuzzy or
  ranked.
- BibTeX parsing/formatting covers the common `@type{key, field = {...}}`
  shape (also `"..."` values); it isn't a full BibTeX-grammar parser.
- Bundling the Firebase SDK for the optional sync feature adds real weight
  to the single-file build (roughly 900KB → 1.1MB gzipped) even for
  someone who never turns sync on — an acceptable tradeoff for "sync is
  built in and just needs your own Firebase project," but worth knowing if
  file size matters more than that convenience.
- The PDF viewer's drag-to-select-a-quote interaction (used by "Quote from
  PDF") is mouse-drag-shaped and hasn't been adapted for touch; quoting
  from a PDF on mobile is the one editor feature that's meaningfully more
  awkward there than on desktop.
