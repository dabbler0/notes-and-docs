// ---- Sources -----------------------------------------------------------

export interface BibtexEntry {
  type: string // e.g. "article", "book", "inproceedings"
  key: string // citation key, e.g. "smith2020learning"
  fields: Record<string, string> // title, author, year, journal, ...
}

export interface Source {
  id: string
  bibtex: BibtexEntry
  /** Free-text note, mainly useful for sources with no PDF attached. */
  comment: string
  /** Blob id in the BlobStore, if a PDF is attached. */
  pdfBlobId?: string
  pdfFileName?: string
  /**
   * Per-page extracted content, for reading (`TextViewer`), search, and
   * quoting. Real HTML, not plain text — enrichable rather than just a
   * flat string — produced by layout extraction (`extractLayoutPageHtml`
   * in `lib/textExtraction.ts`): each run of text positioned, sized, and
   * colored to match the original page, with images reinserted where they
   * were (unless extracted with images skipped — see
   * `LayoutExtractionOptions`). A source extracted before layout
   * extraction became the only extractor may instead hold plain, unstyled
   * HTML (a `<p>` per paragraph, a `<br>` per line break, nothing else)
   * from the extractor that used to exist alongside it. Wherever this
   * needs to be searched, scanned for "does this look like a scanned PDF,"
   * or shown as a short plain-text snippet rather than actually rendered,
   * `htmlToPlainText` (`lib/textExtraction.ts`) reduces it back down first
   * — nothing else should assume this is plain text.
   *
   * **Often empty (`[]`) even for a source that genuinely has pages** —
   * `sourcesRepo.ts` stores this field in its own `sourceContent` record,
   * separate from the rest of the source, specifically so listing sources
   * (`listSources`) never has to load it at all; only `getSource` (one
   * specific source, fetched to actually view/search/quote it) populates
   * it for real. `pageCount` below is always accurate regardless of
   * whether this is loaded — check that, never `pageHtml.length`, for
   * "does this source have extracted text" or "how many pages." When this
   * *is* loaded, `pageHtml.length === pageCount` always holds.
   */
  pageHtml: string[]
  /** Always accurate, whether or not `pageHtml` above is actually loaded —
   * see its own doc comment. Set by whatever last wrote this source's
   * content (`sourcesRepo.ts`'s `updateSourceContent`/`createSource`), 0
   * for a BibTeX-only source with nothing extracted. */
  pageCount: number
  /** This source's extracted-text content as it actually sits on disk,
   * compressed (see `sourcesRepo.ts`'s own doc comment on
   * `StoredSourceContent`) — always accurate without needing `pageHtml`
   * loaded, the same way `pageCount` is. 0 when `pageCount` is 0. Used for
   * the "how much space is this using" display (`getSourceStorageBytes`),
   * which would otherwise need to recompress a source's full text just to
   * report its own size every time a source list renders. */
  contentBytes: number
  /**
   * True once the original PDF has been discarded and only its extracted
   * `pageHtml` is kept (see `convertSourceToTextOnly` in
   * `sourcesRepo.ts`) — a way to reclaim a large PDF's storage while still
   * keeping the ability to browse and quote it via `TextViewer`. Absent
   * (falsy) for both "has a real PDF" and "BibTeX + comment only" sources;
   * only `pdfBlobId`'s presence/absence actually distinguishes those two,
   * exactly as before this field existed.
   */
  textOnly?: boolean
  /**
   * True when this source doesn't have meaningful page numbers of its own
   * (a web page, a source with no fixed pagination) — citations from it
   * never show a page number, however a quote's own `page` happens to be
   * set (that field still tracks the raw PDF/text-viewer page internally,
   * e.g. for "View in source" to jump back to — this only suppresses it
   * from the *displayed* citation).
   */
  noPageNumbers?: boolean
  /**
   * How many pages into the stored PDF the document's own printed page 1
   * actually starts — e.g. 3 for a PDF with a cover, title page, and blank
   * page before the numbered content begins. Can be negative instead, for
   * a work (a journal article, typically) whose PDF starts already
   * numbered higher than 1 — e.g. -152 for one starting on the work's own
   * printed page 153. `citationPage` (`lib/bibtex.ts`) subtracts this from
   * whatever raw page a quote was taken from, so a citation reads with the
   * document's own page numbers rather than the PDF viewer's. Irrelevant
   * (and ignored) when `noPageNumbers` is set.
   */
  pageOffset?: number
  /**
   * This device's own last-viewed page in this source's PDF/text viewer
   * (1-based) — what re-opening the source resumes to, and what
   * `lastViewedAt` (below) is updated alongside. Written straight through
   * `sourcesRepo.ts`'s `touchSourceViewed`, deliberately *not* via
   * `updateSource` — see that function's own doc comment for why merely
   * looking at a page is kept out of `updatedAt`/sync entirely (a purely
   * local reading-position convenience, not real content).
   */
  lastViewedPage?: number
  /**
   * When this device last opened this source's PDF/text viewer — used only
   * to order source lists by recency of use (`listSources`), never synced
   * and never counted as a real edit. See `lastViewedPage`'s own doc
   * comment for why.
   */
  lastViewedAt?: number
  createdAt: number
  updatedAt: number
  /**
   * Tombstone rather than a hard local delete, so a deletion is itself a
   * change with a newer `updatedAt` that sync can propagate to other
   * devices — every list/read in sourcesRepo filters these out, so nothing
   * elsewhere in the app needs to know this field exists.
   */
  deleted?: boolean
}

/**
 * `'quote'` — kept as a preparation for insertion into an essay, for
 * others to eventually read: browsed and searched on its own (the global
 * "Quotes" tab) and, from there, reused across as many essays as you like
 * via the quote-insertion dialog's "From the quote bank" tab, rather than
 * being tied to wherever it first got quoted.
 *
 * `'annotation'` — a margin annotation: a note to yourself while reading,
 * never meant for the quote bank or essay insertion. Shown only from the
 * source it came from (`SourceWorkspace`'s own "Margin annotations"
 * panel), and deliberately excluded from `listQuoteBank`/the global Quotes
 * tab/the quote-insertion dialog — see those call sites' own doc comments.
 *
 * Absent on an entry saved before this distinction existed; every read
 * path treats a missing `kind` as `'quote'` (see `quoteBankRepo.ts`'s own
 * doc comments) — the formal migration (`quoteBankMigrations.ts`) backfills
 * it explicitly too, but the defensive default means nothing actually
 * depends on that migration having already run (an old backup restored
 * later, or a remote account mid-migration, still behaves correctly).
 */
export type QuoteBankEntryKind = 'quote' | 'annotation'

/**
 * A highlighted excerpt saved out of a source, independent of any essay —
 * either a `'quote'` (see `QuoteBankEntryKind`'s own doc comment) or an
 * `'annotation'`. Both are otherwise the same shape and get the same
 * interaction model in `SourceWorkspace`/`ReaderMode` (select text in the
 * source, see it highlighted, optionally attach a free-text note, browse a
 * list, jump back to the page) — only `kind` and which lists/dialogs each
 * one is allowed to show up in differ.
 */
export interface QuoteBankEntry {
  id: string
  sourceId: string
  page: number
  /**
   * The last page of an inclusive page *range* this quote was attributed
   * to ("pp. 42–45" rather than just "p. 42") — set only for a
   * hand-typed page (see `updateQuotePage`'s own doc comment on why a
   * PDF/text-derived quote never has one: there's a real highlighted span
   * there, not freeform text, so "page" already means exactly one page).
   * Absent — not merely unset — for a single-page attribution, same as
   * every other optional field here that predates a later addition: a
   * range is the exception, not the rule, so nothing reads this without
   * also checking it's actually present (`citationPage`/`pageNote` in
   * `lib/bibtex.ts` take it as a separate, optional argument rather than
   * folding it into `page` itself).
   */
  pageEnd?: number
  quoteText: string
  /** Free-text note — why this quote was worth keeping, or what this
   * margin annotation is actually about. */
  annotation: string
  /** See `QuoteBankEntryKind`'s own doc comment. Optional only because an
   * entry saved before this field existed may not have it yet on disk —
   * every read path defaults a missing value to `'quote'`, so nothing
   * outside `quoteBankRepo.ts`/the migration should ever need to do that
   * itself. */
  kind?: QuoteBankEntryKind
  createdAt: number
  updatedAt: number
  /** Tombstone — see the note on Source.deleted. */
  deleted?: boolean
}

/**
 * A marked page in a source, for jumping back later — the "dog-ear a page"
 * counterpart to a quote bank entry's "keep this exact passage." Shown both
 * from a source's own detail view and from `ReaderMode.tsx`, since both are
 * just different ways of browsing the same `pageHtml`/PDF pages. Unlike a
 * `QuoteBankEntry`, there's no text captured at all — just the page and an
 * optional label — since the point is purely navigational, not a citation.
 */
export interface Bookmark {
  id: string
  sourceId: string
  page: number
  /** Optional free-text label ("start of chapter 3") — falls back to "Page N" wherever this is displayed if left blank. */
  label: string
  createdAt: number
  updatedAt: number
  /** Tombstone — see the note on Source.deleted. */
  deleted?: boolean
}

// ---- Essays / drafts -----------------------------------------------------

/**
 * A comment (or a reply to one, or a comment made on a highlighted span
 * within one) lives flat on the `EssayNode` it belongs to (see
 * `EssayNode.comments`), not on any one version — unlike a node's own text,
 * a comment thread isn't something a version boundary should ever silently
 * cut off or orphan. `parentId`/`anchorKind` together are what unify what
 * used to be four different-looking features (a comment on selected text, a
 * comment on a whole section, a comment on a comment, and a plain threaded
 * reply) into one shape:
 *
 * - `'text'` — anchored to a `<mark class="comment-anchor" data-comment-id>`
 *   span sitting in the node's own `draftContent`. Always top-level
 *   (`parentId` null); a comment can't itself be nested *and* anchored to
 *   the main document text; see `'inline'` for nesting with an anchor. The
 *   mark can be empty (a comment created with nothing selected, anchored to
 *   the empty span right at the cursor) — that's what an inline comment's
 *   own anchor point normally looks like; see `displayMode`.
 * - `'node'` — attached to the section as a whole, no mark anywhere. Also
 *   always top-level. Legacy: no longer created by any UI action (a
 *   `'text'` comment with an empty mark, at whatever `displayMode`, covers
 *   the same "nothing highlighted" case now) but still rendered for a node
 *   that already has one.
 * - `'inline'` — nested under `parentId`, anchored to a
 *   `<mark class="comment-anchor" data-comment-id>` span sitting inside
 *   `parentId`'s own `body` HTML, exactly the same marking scheme as
 *   `'text'` just applied to a comment's body instead of a section's. A
 *   genuine "comment on a comment" has real anchor text in that mark; a
 *   plain reply is the same thing with an *empty* mark appended at the very
 *   end of the parent's body — one mechanism covers both, so there's no
 *   separate "reply" shape to keep in sync with it.
 *
 * `displayMode` only applies to a top-level, `'text'`-anchored comment (a
 * nested comment always renders as part of its parent's own thread, and a
 * `'node'` comment has no anchor point to render inline *at*):
 * - `'margin'` (the default, and the only mode before this existed) — a
 *   positioned card off to the side, as before.
 * - `'inline'` — the comment's own body renders directly in the document's
 *   own text flow, right after its anchor mark, in place — a real mounted
 *   segment (see `childMarkers.ts`'s `'inline-comment'` segment kind), not
 *   markup spliced into `draftContent` itself, so it stays editable and
 *   convertible back to a margin comment (or promotable to ordinary prose —
 *   see `promoteInlineComment`) without losing anything.
 *
 * Deliberately never auto-pruned the way a `Footnote` is (see
 * `pruneOrphanedFootnotes` in `essaysRepo.ts`): editing away the text a
 * comment (or a reply thread under it) is anchored to doesn't silently
 * destroy the discussion — only an explicit, recursively-cascading delete
 * does (see `deleteCommentCascade`).
 */
export interface Comment {
  id: string
  /** Id of the comment this one is nested under, or null for a top-level comment. */
  parentId: string | null
  /**
   * The owning `section` node's own stable id, for a top-level comment
   * (`parentId === null`) on an essay that's been migrated to the
   * ProseMirror document model (`Essay.doc` — see its own doc comment).
   * Null/absent for a nested reply (whose `parentId` already identifies
   * its owner unambiguously) and for any comment still living in the old
   * per-`EssayNode` model (`EssayNode.comments`), which doesn't need
   * this — it's already scoped by whichever node's own array it sits in.
   * A migrated essay's comments move off `EssayNode.comments` entirely
   * onto one flat `Essay.comments` array, which is what makes this field
   * necessary: nothing else records which section a `'node'`/`'text'`
   * comment belongs to once there's no more per-node array to imply it.
   */
  sectionId?: string | null
  anchorKind: 'node' | 'text' | 'inline'
  /** Plain-text snippet the comment is anchored to (best-effort, for display) — empty for a 'node' comment, a comment with nothing selected, or a plain reply (an 'inline' comment anchored to an empty mark). */
  anchorText: string
  /** Rich-text HTML, edited the same uncontrolled-contentEditable way as a footnote's own body. */
  body: string
  /** Only meaningful for a top-level `'text'` comment — see this type's own doc comment. Absent (both here and in stored data predating this field) means `'margin'`. */
  displayMode?: 'margin' | 'inline'
  resolved: boolean
  createdAt: number
  updatedAt: number
}

/**
 * @deprecated Replaced by the essay-level commit history (`EssayCommitEntry`,
 * below) — see that type's own doc comment, and the design note at the
 * bottom of this file. Kept here only so already-stored data (local, synced,
 * or mid-rollout on another device) still deserializes without error; no
 * code writes a new one of these anymore, and `essaysMigrations.ts` converts
 * a node's existing ones into `EssayCommitEntry` rows once, non-destructively
 * (this data is left in place afterward, never deleted).
 */
export interface NodeVersion {
  id: string
  /** HTML content of this node's own text (not including children). */
  content: string
  createdAt: number
  label?: string
}

/**
 * A footnote body, referenced from within a node's own content by a
 * `<sup class="footnote-ref" data-footnote-id>` marker sitting wherever the
 * footnote was inserted — the same "marker in the text, real content kept
 * elsewhere" shape `childMarkers.ts` uses for subsections, chosen for the
 * same reason: the footnote's own body is ordinary editable HTML, not a
 * plain string, and shouldn't have to live inline in the middle of running
 * text to be edited. Numbering is deliberately not stored here — it's
 * however many footnote-ref markers precede this one in the node's own
 * content, computed at render/export time (via a CSS counter in the editor,
 * a running counter in export.ts) — so reordering, inserting, or deleting a
 * footnote never leaves a stale number sitting on some other one.
 */
export interface Footnote {
  id: string
  content: string
}

export interface EssayNode {
  id: string
  essayId: string
  title: string
  /** @deprecated See `NodeVersion`'s own doc comment — no longer written. */
  versions: NodeVersion[]
  /** @deprecated See `NodeVersion`'s own doc comment — no longer written. */
  headVersionId: string
  /**
   * Live working copy of content, edited freely without creating a version.
   * This is HTML that may embed subsection markers (see
   * src/lib/childMarkers.ts) — a subsection is a literal child element
   * sitting wherever the text it was split out of used to be, exactly like
   * an element embedded in an HTML document. There is no separate
   * child-list field: "what are this node's children, in what order" is
   * simply "whatever markers this content currently contains."
   */
  draftContent: string
  /**
   * This node's own footnotes, referenced from `draftContent` (see
   * `Footnote`'s own doc comment). Absent on any node saved before
   * footnotes existed — always read through `essaysRepo.nodeFootnotes()`
   * rather than directly, so that older data doesn't need an explicit
   * migration pass: "no footnotes field" and "an empty footnotes array"
   * are treated identically everywhere this is read.
   */
  footnotes?: Footnote[]
  /**
   * This node's own comment threads — every comment anchored to its text,
   * to itself as a whole section, and every reply/comment-on-a-comment
   * nested under any of those (see `Comment`'s own doc comment). Absent on
   * any node saved before this flat, node-level model replaced the old
   * per-version one; always read through `essaysRepo.nodeComments()`,
   * which also lazily migrates a node still carrying the old
   * `NodeVersion.comments` shape the first time it's loaded.
   */
  comments?: Comment[]
  createdAt: number
  updatedAt: number
  /** Tombstone — see the note on Source.deleted. */
  deleted?: boolean
}

export interface Essay {
  id: string
  title: string
  rootNodeId: string
  createdAt: number
  updatedAt: number
  /** Set once an essay is considered finished — hides it from the main Drafts view (behind a "Show archived" toggle) without deleting anything; see `archiveEssay`/`unarchiveEssay` in `essaysRepo.ts`. Absent (falsy) means active, same as for any essay saved before this existed. */
  archived?: boolean
  /**
   * The `Project` (see its own doc comment, below) this essay is currently
   * grouped under, if any — set by dragging one essay's card onto another's
   * in the Drafts view (`projectsRepo.ts`'s `groupEssays`), cleared by
   * ungrouping it. Absent means this essay isn't part of any project, the
   * same as every essay before projects existed.
   */
  projectId?: string
  /**
   * An optional thanks/acknowledgements/disclosures note for this essay's
   * own author attribution — plain text (simple `*`/`_` emphasis and
   * `[text](url)` links are allowed, same inline Markdown every footnote
   * body already supports). Edited from `EssayWorkspace`'s own "Author
   * note" button (`AuthorNoteDialog`), shown only in the print/PDF export
   * (`lib/export.ts`'s `addAuthorAttribution`) — attached as a footnote
   * to the author-name line it adds beneath the title, in every print
   * mode but Substack. Absent or blank means no note at all: the author
   * name (if any) renders with no footnote marker.
   */
  authorNote?: string
  /**
   * A specific date to show beneath the author line in a print/PDF
   * export — an `<input type="date">`'s own "YYYY-MM-DD" value, picked
   * from `EssayWorkspace`'s own date field sitting next to the author
   * chip. Absent (not merely blank) means "no specific date chosen" —
   * every render falls back to the date of the render itself
   * (`lib/renderDate.ts`'s `attributionDateText`) rather than, say,
   * showing no date at all; clearing a previously-picked date back out
   * returns to exactly that same default-to-render-date behavior, not to
   * "no date line." Same institutional-affiliation-adjacent reasoning as
   * `authorNote`: shown only alongside a set author name, in every print
   * mode but Substack.
   */
  date?: string
  /**
   * A short "where this was/will be presented or published" line — a
   * conference, journal, or workshop name ("NeurIPS 2024", "Journal of
   * Examples") — shown right before the date beneath the author line in a
   * print/PDF export (`lib/export.ts`'s `addAuthorAttribution`), same
   * "shown only alongside a set author name, in every print mode but
   * Substack" treatment as `date`/`authorNote`. Edited from
   * `EssayWorkspace`'s own venue field, sitting right before the date
   * field. Absent or blank means no venue line at all.
   */
  venue?: string
  /**
   * A short line of text shown centered at the bottom of every page in a
   * paginated print/PDF export (`ExportDialog.tsx`'s own `exportPdf`,
   * every print mode but Substack — Substack has no real pages to put a
   * running footer on) — a running head like "DRAFT — do not circulate"
   * or "Working paper, do not cite", the same idea as a page number or a
   * book's own running title, just author-chosen text instead. Edited
   * from `EssayWorkspace`'s own footer-text chip, sitting right next to
   * the author/date ones. Absent or blank means no footer line at all —
   * the bottom-center margin box is simply left empty, same as every
   * essay before this field existed.
   */
  footerText?: string
  /**
   * This essay's own content as a single, real ProseMirror document — the
   * "maximal" single-document model that replaces the old `EssayNode` tree
   * glued together by `childMarkers.ts`'s HTML marker divs (`rootNodeId`,
   * above, and everything reachable from it). Nested sections, footnotes,
   * and citations are all structural PM content now, not HTML-string
   * conventions — see `lib/pmSchema.ts` for the schema this validates
   * against, and `lib/pmMigration.ts`'s `migrateEssay` for how an old
   * `rootNodeId` tree becomes one of these.
   *
   * Absent means this essay hasn't been migrated yet — the old
   * `EssayWorkspace`/`SectionBlock` UI reads/writes `rootNodeId`/`nodes`
   * exactly as it always has, and nothing here is in play. Presence of
   * this field is literally what "this essay has been migrated" means;
   * nothing currently sets it (the real one-time conversion is deferred to
   * the UI-swap phase that actually reads it — see `lib/pmMigration.ts`'s
   * own doc comment for why running it any earlier would just produce a
   * stale doc the still-unswapped old UI would silently invalidate on its
   * very next edit).
   *
   * Untyped (`unknown`) here rather than a real PM `Node`/`PMJson` type —
   * this is a plain JSON value serialized straight to/from Firestore and
   * IndexedDB, never a live ProseMirror `Node` instance; `lib/pmSchema.ts`
   * and anything that actually edits or walks it does the real typing
   * (`Node.fromJSON(essaySchema, essay.doc)`) at the point of use.
   */
  doc?: unknown
  /**
   * @deprecated Transient, migration-only artifact of converting an old
   * per-node essay to the ProseMirror document model (`doc`, above) —
   * `migratePMDocuments` (`models/essaysMigrations.ts`) sets this
   * immediately alongside `doc`, and `migrateCommentThreadsIntoDoc` (the
   * very next migration) folds every entry here into real `comment_thread`
   * nodes inside `doc` itself and clears this field right back out, in the
   * same migration pass for any essay migrating today. A comment is real
   * document content now (`pmSchema.ts`'s own doc comment on
   * `comment_thread`), never a side array — this field only still exists so
   * an essay that was already migrated under an *older* build (one that
   * predates `migrateCommentThreadsIntoDoc`) still has somewhere for its
   * own `comments` to sit until that catch-up migration runs. Live code
   * (the editor, `CommentsPanel.tsx`, sync) never reads or writes this —
   * only migration code does.
   */
  comments?: Comment[]
  /** Tombstone — see the note on Source.deleted. */
  deleted?: boolean
}

/**
 * A lightweight grouping of drafts — essays, slideshows, or a mix of both —
 * the "drag one card onto another" organizational unit (see `groupDrafts` in
 * `projectsRepo.ts`), not a document in its own right: a project has no
 * content of its own, only whichever essays/slideshows currently carry its
 * id as their own `projectId`. Exists to support split-screen editing
 * (`EssayWorkspace`'s and `SlideshowWorkspace`'s own "Split view", which only
 * offer other drafts in the same project) and merging two essays' commit
 * histories together (`mergeEssays` in `essaysRepo.ts`, which requires both
 * essays to already share a project, and is essay-only — slideshows have no
 * history to merge) — grouping two drafts is the prerequisite step for both.
 *
 * Auto-deleted (see `cleanupProjectIfTrivial` in `projectsRepo.ts`) the
 * moment it would otherwise be left with one or zero members — a project of
 * exactly one draft is meaningless (nothing to split-screen or merge with),
 * so one never lingers as a pointless wrapper around a single draft.
 */
export interface Project {
  id: string
  /** Optional — the Drafts view falls back to listing its member essays' own titles wherever this is absent, rather than a generic "Untitled project." */
  title?: string
  createdAt: number
  updatedAt: number
  /** Tombstone — see the note on Source.deleted. */
  deleted?: boolean
}

/**
 * A slide deck — its own entity, distinct from `Essay` (renderable to a
 * reveal.js presentation, never to PDF/Markdown/LaTeX; no archiving/
 * projects/split-view/graveyard), but `doc` here is literally
 * `essaySchema`-shaped JSON (`lib/pmSchema.ts`) — the slideshow document
 * format is a strict extension of the essay format: every essay could in
 * principle be interpreted as a slideshow, just one with no `slide_break`/
 * `fragment_break` dividers in it. This is why `PMEssayEditor.tsx` (the real
 * essay editor) is reused directly as the slideshow editing surface too,
 * with no separate schema/editor of its own.
 */
export interface Slideshow {
  id: string
  title: string
  /** Shown under the title on the deck's own generated title slide (see
   * `slideSerializer.ts`'s `renderTitleSlide`) — a one-line subhead ("A
   * talk on…", a conference/course name, a date), the same role a
   * subtitle plays on a paper's own title page. Absent, not merely blank,
   * for a deck with none: every reader renders it as an empty string
   * either way, but this keeps a deck created before this field existed
   * indistinguishable from one where a subtitle was typed in and then
   * cleared back out. */
  subtitle?: string
  /**
   * A short "where this was/will be presented" line — a conference or
   * workshop name ("NeurIPS 2024") — shown right before the date on the
   * deck's own title slide (`slideSerializer.ts`'s `renderTitleSlide`),
   * same "no venue line at all when absent or blank" convention as
   * `Essay.venue`. Picked from `SlideshowWorkspace`'s own venue field,
   * sitting right before the date field.
   */
  venue?: string
  /**
   * A specific date to show beneath the author line on the deck's own
   * title slide — same "YYYY-MM-DD", same default-to-render-date-when-
   * absent behavior as `Essay.date`'s own doc comment (`lib/renderDate.ts`'s
   * `attributionDateText` is the one function both this and that read
   * through). Picked from `SlideshowWorkspace`'s own date field.
   */
  date?: string
  /**
   * An optional thanks/acknowledgements/disclosures note for this deck —
   * the same role, same inline-Markdown allowance (`*bold*`/`_italic_`/
   * `[text](url)`), and the same `AuthorNoteDialog` editor `Essay.authorNote`
   * already has, just rendered differently: a slide deck has no footnote
   * mechanism to attach it to, so a non-blank note instead renders per
   * `authorNotePlacement` below (`slideSerializer.ts`'s `serializeDeck`).
   * Absent or blank means nothing is rendered at all, regardless of
   * `authorNotePlacement`.
   */
  authorNote?: string
  /**
   * Where a non-blank `authorNote` (above) actually renders — `'slide'`
   * (also the default when absent, so a deck saved before this field
   * existed keeps its old behavior unchanged): its own dedicated
   * "Acknowledgements" slide, right before the closing References slide
   * (`slideSerializer.ts`'s `renderAcknowledgementsSlide`); `'title'`:
   * small print at the bottom of the title slide instead
   * (`renderTitleSlide`'s own `authorNote` parameter), with no separate
   * Acknowledgements slide at all. Picked from `SlideshowWorkspace`'s own
   * `AuthorNoteDialog` launch, alongside the note text itself.
   */
  authorNotePlacement?: 'slide' | 'title'
  /**
   * The `Project` (see its own doc comment) this deck is currently grouped
   * under, if any — same field, same meaning, same "drag one card onto
   * another" gesture (`projectsRepo.ts`'s `groupDrafts`) as `Essay.projectId`,
   * just on a slideshow instead of an essay: a project can hold either kind,
   * or a mix of both. Absent means this deck isn't part of any project.
   */
  projectId?: string
  doc: unknown
  createdAt: number
  updatedAt: number
  /** Tombstone — see the note on Source.deleted. */
  deleted?: boolean
}

/**
 * Text cut from an essay via "Send to graveyard" rather than deleted
 * outright — kept around, attached to the essay it came from, so it can be
 * browsed and copied back in later instead of only living in undo history.
 * `nodeId`/`nodeTitle` are a best-effort *reference* to where it came from,
 * captured at the moment of removal — never dereferenced to decide whether
 * to show a fragment, since the whole point is that it should keep showing
 * up even once that node is gone (deleted, split away, merged elsewhere).
 */
export interface GraveyardFragment {
  id: string
  essayId: string
  nodeId: string
  nodeTitle: string
  /** The removed content's own HTML, exactly as it looked in the document. */
  html: string
  createdAt: number
  updatedAt: number
  /** Tombstone — see the note on Source.deleted. */
  deleted?: boolean
}

// ---- Todos ---------------------------------------------------------------

/**
 * A standalone TODO item, independent of any essay or source. Active
 * (non-deferred) items are listed oldest-`undeferredAt`-first — see
 * `todosRepo.ts`'s `listTodos`/`activeTodos` for the sort and for how an
 * expired `deferredUntil` gets lazily cleared (and `undeferredAt` refreshed)
 * the next time the list is read, rather than via any background job.
 */
export interface TodoItem {
  id: string
  text: string
  /**
   * Set while this item is "snoozed" — hidden from the active list and
   * shown only in the backlog until this date/time passes. Absent means
   * the item is active right now.
   */
  deferredUntil?: number
  /**
   * When this item last became active — either when it was first created
   * (never deferred) or when a deferral most recently ended, whether by
   * passing naturally or by an explicit "undefer now". Drives the active
   * list's sort order: the item that's been active longest without being
   * re-deferred sorts first, as the one to actually do now.
   */
  undeferredAt: number
  /** Set once an item is checked off. Done items are dropped from both the active list and the backlog. */
  done?: boolean
  createdAt: number
  updatedAt: number
  /** Tombstone — see the note on Source.deleted. */
  deleted?: boolean
}

/**
 * One entry in an essay's own commit history — the replacement for the old
 * per-node `versions`/`headVersionId` scheme (see `NodeVersion`'s own doc
 * comment). Unlike the old system, history lives on the *essay* ("document")
 * as a whole, not on any one node/section: a commit is a deliberate,
 * explicit, user-triggered snapshot of the entire document — either every
 * node reachable from `Essay.rootNodeId` (`LegacyEssaySnapshot`) or, once
 * migrated, the PM `doc` itself (`EssaySnapshot`) — not something created
 * implicitly by ordinary editing.
 *
 * A commit never stores its own snapshot directly — only `patch`, a unified
 * diff (`lib/essayHistory.ts`'s `diffSnapshots`, built on the `diff`
 * package) from the *previous* commit's reconstructed snapshot text to this
 * one's. Reconstructing any commit's actual content means replaying every
 * patch from the very first commit (`seq` 0) up through it, in order (see
 * `reconstructSnapshot`) — the same append-only, replay-to-reconstruct shape
 * a git-style commit log has, chosen specifically so a revert never has to
 * destroy or rewrite history: it just appends one more commit (`kind:
 * 'revert'`) whose patch happens to move the document *backward*, which
 * means a revert is itself always revertible the exact same way any other
 * commit is.
 *
 * Lives in its own `essayHistory` collection (`models/essayHistoryRepo.ts`),
 * split out from `nodes`/`essays` the same way `sourceContent` is split from
 * `sources` — a commit history can grow large over an essay's lifetime, and
 * nothing about ordinary editing or listing essays should ever need to load
 * it; only actually opening the history panel does.
 *
 * Despite the name, `essayId` also holds a *slideshow's* own id for a
 * commit made against one (`essayHistoryRepo.ts`'s own `commitSlideshow`)
 * — both share this one collection and shape, since a slideshow's `doc` is
 * already `essaySchema`-shaped (`pmSchema.ts`'s own doc comment) and so
 * needs nothing slideshow-specific here; renaming the field for one more
 * caller wasn't worth the churn across every other site that already
 * reads/writes it as `essayId`.
 */
export interface EssayCommitEntry {
  id: string
  essayId: string
  /**
   * Exactly `createdAt`, always — a commit is immutable from the moment
   * it's appended, so there's never a *later* update to actually track.
   * Exists purely so this collection's own records are visible to
   * `listSince`/a remote `where('updatedAt', '>', …)` query the same way
   * every other synced collection's records already are (`sync/
   * syncEngine.ts`) — a record with no `updatedAt` field at all is
   * invisible to both (an IndexedDB index, and a Firestore inequality
   * query, both simply skip a document missing the field being compared,
   * rather than treating it as `0`/`undefined`). Confirmed live: every
   * commit ever created before this field existed was silently never
   * picked up by the ordinary sync push loop at all — a real essay/
   * slideshow's entire commit history has never actually reached the
   * remote account, or therefore any other device, regardless of how
   * many times "Sync now" or "Force a full resync" ran. Fixed only
   * going forward (every commit from here on sets this, so it syncs
   * normally) — deliberately *not* paired with a migration backfilling
   * it onto already-existing local-only commits, since two devices each
   * independently holding years of never-synced, already-diverged
   * history for the very same essay could, backfilled and pushed at the
   * same time, hand the exact same `seq` to two genuinely different
   * commits once both land in the same remote collection — precisely
   * the corrupted-chain shape `models/essayHistoryRepair.ts` exists to
   * detect and fix, not a risk worth taking on to recover history that
   * was always going to stay this device's own either way.
   */
  updatedAt: number
  /** This commit's position in its essay's own history — 0 for the first.
   * Explicit rather than inferred from `createdAt`, so merging two essays'
   * histories together (`mergeEssays` in `essaysRepo.ts`) can splice one
   * directly after the other with a clean, unambiguous order regardless of
   * either essay's own real-world timestamps. */
  seq: number
  createdAt: number
  /** Optional user-supplied label ("First full draft") — falls back to a
   * plain timestamp wherever this is displayed if absent. */
  label?: string
  /** `'commit'` — an ordinary, explicit commit. `'revert'` — appended by
   * reverting to an earlier commit (see `EssayCommitEntry`'s own doc
   * comment). `'merge'` — the one bridging commit `mergeEssays` inserts
   * between a base essay's own last commit and an appended essay's first
   * (see that function's own doc comment in `essaysRepo.ts`); every commit
   * transplanted after it keeps its own original `kind`. `'migrated'` —
   * synthesized by `essaysMigrations.ts` from the old per-node `versions`
   * system; see that module's own doc comment for how. `'auto'` —
   * `sync/syncEngine.ts`'s own pre-sync safety net: right before any
   * push/merge touches a locally-changed essay or slideshow, it's
   * committed first, so even a sloppy three-way merge (essays) or a
   * last-write-wins overwrite (slideshows, which have no merge logic at
   * all) always has a real point to recover from afterward — never
   * silently unrecoverable, whatever the sync pass itself then does to
   * the live document. `EssayHistoryPanel.tsx` already renders any
   * `kind !== 'commit'` as a small labeled chip, so this needed no UI
   * changes of its own to show up distinctly from a deliberate commit. */
  kind: 'commit' | 'revert' | 'merge' | 'migrated' | 'auto'
  /** A unified diff (`Diff.createPatch`) from the previous commit's own
   * reconstructed snapshot text (or `''`, for `seq: 0`) to this commit's —
   * see this type's own doc comment. */
  patch: string
}

/**
 * The "structured serialization" an `EssayCommitEntry`'s own `patch` is a
 * diff of, for an essay that hasn't been migrated to the ProseMirror
 * document model yet (`Essay.doc` absent) — a deterministic JSON snapshot
 * of the old per-node tree: every node reachable from `rootNodeId`, in the
 * same document order `lib/export.ts`'s `essayToMarkdown` already walks the
 * tree in (see `buildSnapshot` in `models/essayHistoryRepo.ts`). Comments
 * travel with the snapshot (unlike the old per-version system, which
 * deliberately kept them off `NodeVersion` — see `Comment`'s own doc
 * comment) specifically because a commit is now a deliberate, infrequent
 * action rather than something every edit implicitly created: reverting to
 * an old commit should bring back the comments that existed on it too, and
 * nothing about a node's content should ever become *only* reachable by
 * replaying patches with no way to recover its comments from them.
 *
 * Tree *shape* (which nodes nest under which, via the markers embedded in
 * each node's own `draftContent` — see `childMarkers.ts`) is implicitly part
 * of each node's own `draftContent` here, same as it always is; it was never
 * a thing stored separately even by the old per-node system.
 *
 * **Legacy** — kept under this name (rather than `EssaySnapshot`, now the
 * PM-doc-based shape below) specifically so every existing call site that
 * reads `.nodes`/`.rootNodeId` keeps compiling unchanged: this is still the
 * real, live shape for any essay that hasn't been migrated, which is every
 * essay until a later phase actually runs the conversion (see
 * `lib/pmMigration.ts`'s own doc comment on why that's deferred). Once an
 * essay has `Essay.doc` set, its own commit chain is reconstructed via the
 * new `EssaySnapshot` below instead — see that type's own doc comment.
 */
export interface LegacyEssaySnapshot {
  title: string
  rootNodeId: string
  nodes: { id: string; title: string; draftContent: string; footnotes: Footnote[]; comments: Comment[] }[]
}

/**
 * The "structured serialization" an `EssayCommitEntry`'s own `patch` is a
 * diff of, for an essay that *has* been migrated to the ProseMirror
 * document model (`Essay.doc` set) — see `LegacyEssaySnapshot`'s own doc
 * comment for the pre-migration shape this replaces. Trivial by comparison:
 * the document already *is* the whole tree (nested `section`s, footnotes,
 * and citations are real PM content now, not markers scattered across
 * separate node records — see `lib/pmSchema.ts`), so there's no tree to
 * walk and reassemble here the way `LegacyEssaySnapshot.nodes` needs; this
 * is just `Essay.doc`/`Essay.comments` as they stand, copied straight in.
 */
export interface EssaySnapshot {
  title: string
  doc: unknown
  /**
   * @deprecated Legacy-shape-only — an already-stored commit written before
   * `lib/pmMigration.ts`'s `foldCommentsIntoDoc` existed still has this key
   * sitting in its own snapshot JSON text (comments were briefly a separate
   * field, same as `Essay.comments` below). Never set by any code that
   * builds an `EssaySnapshot` today — a comment is real `comment_thread`
   * content inside `doc` itself now (`pmSchema.ts`'s own doc comment) — kept
   * only so `JSON.parse`-ing an old commit's text still type-checks, and so
   * `models/essaysMigrations.ts`'s `migrateCommentThreadsIntoDoc` can read it
   * off a reconstructed historical snapshot to fold it in, once, via
   * `refoldEssayHistoryComments`.
   */
  comments?: Comment[]
}
