import { Fragment, Slice, DOMSerializer, DOMParser as PMDOMParser } from 'prosemirror-model'
import { Transform } from 'prosemirror-transform'
import { TextSelection } from 'prosemirror-state'
import { splitBlock } from 'prosemirror-commands'
import type { EditorState, Transaction } from 'prosemirror-state'
import type { EditorView } from 'prosemirror-view'
import type { Node as PMNode, Mark, ResolvedPos } from 'prosemirror-model'
import { essaySchema } from '../../lib/pmSchema'
import { pageNote } from '../../lib/bibtex'
import { id } from '../../lib/id'
import type { Comment, Source } from '../../models/types'

/** Walks up from `$pos` to the nearest enclosing `section` — shared by "Send to graveyard" (`sendSelectionToGraveyard`, EssayWorkspace.tsx), comment-anchor insertion below, and the Word Count dialog's own "this section" row, each of which needs "which section does this position belong to" as a best-effort reference (`id`/`title`; never dereferenced structurally — a section can be renamed/moved/deleted without anything here needing to follow it) or, for word count specifically, the actual live `node` to pull text out of. */
export function findEnclosingSection($pos: ResolvedPos): { id: string; title: string; node: PMNode } | null {
  for (let d = $pos.depth; d >= 0; d--) {
    const node = $pos.node(d)
    if (node.type.name === 'section') {
      return { id: node.attrs.id, title: node.firstChild?.textContent || 'Untitled section', node }
    }
  }
  return null
}

/**
 * Guards against a real, confirmed-live ProseMirror default-behavior bug:
 * pressing Backspace with the cursor at the very start of a section's own
 * first body block normally falls through to `prosemirror-commands`' own
 * default `joinBackward`, which treats the section's own title (`section_
 * title`, right before that first block) and the block itself as two
 * ordinary adjacent textblocks eligible to merge — both satisfy PM's own
 * `isTextblock`/`textblockAt` checks, nothing in the schema says a title
 * and a body paragraph shouldn't merge the way two paragraphs would. The
 * observed result: the block's own text got pulled into the section's
 * title (invisible for the essay's own root section — its title is
 * hidden, `styles.css`'s own `.pm-editor-root .ProseMirror > section >
 * .section-body > h2.section-title`) and the block itself disappeared,
 * reading as "my first paragraph just vanished."
 *
 * A section's own title is a distinct field, not "the block before this
 * one" the way two ordinary paragraphs are — Backspace reaching exactly
 * this boundary should do nothing. Bound ahead of `keymap(baseKeymap)`'s
 * own default Backspace chain (`PMEssayEditor.tsx`), so only this one
 * specific boundary is intercepted; every other Backspace (including the
 * common "merge this paragraph into the previous one" case) falls through
 * to the normal behavior completely unchanged.
 *
 * Mirrors just the piece of `prosemirror-commands`' own (unexported)
 * `findCutBefore` needed here: walk up from the cursor to the first
 * ancestor depth where it isn't its parent's first child, and look at the
 * sibling immediately before that point.
 */
export function preventJoinIntoSectionTitle(state: EditorState): boolean {
  const { selection } = state
  if (!(selection instanceof TextSelection) || !selection.empty) return false
  const $cursor = selection.$cursor
  if (!$cursor || $cursor.parentOffset > 0) return false
  for (let d = $cursor.depth; d >= 1; d--) {
    if ($cursor.node(d - 1).type.spec.isolating) return false
    if ($cursor.index(d - 1) > 0) {
      const before = $cursor.doc.resolve($cursor.before(d)).nodeBefore
      return !!before && before.type.name === 'section_title'
    }
  }
  return false
}

/**
 * Guards against a real, confirmed-live browser `contentEditable` quirk:
 * backspacing the very last bit of content out of a `footnote`'s own body
 * (down to its zero-width placeholder, see `insertFootnote`'s own doc
 * comment, or any other single remaining inline unit) doesn't just leave
 * an empty footnote behind the way emptying any other node normally
 * would. Left to the browser's own native deletion (what ordinarily
 * handles a plain in-text Backspace — ProseMirror only steps in via the
 * keymap for *structural* edits, relying on `contentEditable` plus its own
 * after-the-fact DOM-change reading for everything else), the browser
 * cleans up what's now a completely empty inline element as part of the
 * very same edit — the same behavior that removes a now-empty `<b></b>`
 * after deleting its last bolded character — and ProseMirror's own
 * `readDOMChange` then faithfully (and correctly, given what it was
 * handed) reports that as "delete the whole node," not "empty its
 * content." Confirmed live: typing into a fresh footnote, then
 * backspacing back down to nothing, deleted the entire footnote instead
 * of leaving it empty and ready to type into again.
 *
 * Bound ahead of `keymap(baseKeymap)`'s own default Backspace chain
 * (`PMEssayEditor.tsx`), same as `preventJoinIntoSectionTitle` right
 * above — intercepts only this one specific transition (the cursor sits
 * directly inside a `footnote`, exactly one inline unit away from being
 * completely empty) and performs the deletion itself, as a plain,
 * explicit transaction the browser's own native editing never gets a
 * chance to touch. Every other Backspace inside a footnote (more than one
 * unit of content left, so emptying it isn't imminent) falls through to
 * the normal chain — ordinary native deletion — completely unchanged.
 */
export function preventFootnoteCollapse(state: EditorState, dispatch?: (tr: Transaction) => void): boolean {
  const { selection } = state
  if (!(selection instanceof TextSelection) || !selection.empty) return false
  const $cursor = selection.$cursor
  if (!$cursor) return false
  const parent = $cursor.parent
  if (parent.type.name !== 'footnote') return false
  // Nothing before the cursor in this footnote to delete at all — not the
  // "emptying it" transition this guards; let the default chain decide
  // (e.g. selecting/removing the already-empty footnote itself).
  if ($cursor.parentOffset === 0) return false
  // More than one inline unit of content left — an ordinary in-text
  // deletion that won't empty the node, safe to let the browser handle
  // natively (and reap any native behavior, like spellcheck, that relies on it).
  if (parent.content.size > 1) return false
  if (dispatch) dispatch(state.tr.delete($cursor.pos - 1, $cursor.pos))
  return true
}

/** `citationHtml`'s own `note` formatting (`lib/bibtex.ts`) — an explicit note wins, otherwise `pageNote` derives "pN" from a page number (empty if the source has no page numbers at all). Shared by every insertion command below, same as the old HTML-chip path shared it through `citationHtml` itself. */
function resolveNote(source: Source, opts: { note?: string; page?: number; pageEnd?: number }): string | null {
  const note = opts.note?.trim() || pageNote(source, opts.page, opts.pageEnd)
  return note || null
}

/**
 * Every insertion command below builds its own transaction as a sequence
 * of plain edits-at-the-current-selection (`replaceSelectionWith`/
 * `insertText`, no explicit position arguments) rather than computing
 * positions by hand — each call leaves the transaction's own selection
 * collapsed right after whatever it just inserted (ProseMirror maps it
 * automatically), so the next call in the chain always lands in the right
 * place, the same way a real user's own sequential keystrokes would.
 */
export function insertCitation(view: EditorView, source: Source, note?: string): void {
  const { state } = view
  const citationNode = essaySchema.nodes.citation.create({ sourceId: source.id, note: resolveNote(source, { note }) })
  const tr = state.tr.replaceSelectionWith(citationNode, false)
  tr.insertText(' ')
  view.dispatch(tr)
  view.focus()
}

/**
 * Inserts a `footnote` at the current selection (replacing it, same as
 * every other insertion command here) and places the cursor right inside
 * its own body, ready to type immediately: the toolbar's "Insert
 * footnote" button, the PM-native counterpart of the old model's own
 * `insertFootnote` (which created a separate `Footnote` record *and*
 * spliced a `<sup class="footnote-ref">` marker into the text — see
 * `pmSchema.ts`'s own doc comment on why a footnote's body is real
 * document content now, with nothing else to create alongside it).
 *
 * Seeded with one zero-width space rather than left genuinely empty —
 * confirmed live that a truly empty `footnote` (an inline, non-textblock
 * node — see `FootnoteView`'s own doc comment) gives the browser nothing
 * to actually land a real cursor on, so the selection silently fell back
 * to wherever it was *before* the insert instead, and everything typed
 * right after landed in the surrounding paragraph, not the footnote at
 * all. The same placeholder `pmMigration.ts`'s own `walkInline` already
 * uses for a migrated empty comment anchor, for the same underlying
 * reason (see `insertCommentAnchorMark`, above).
 */
export function insertFootnote(view: EditorView): void {
  const { state } = view
  const from = state.selection.from
  const footnoteNode = essaySchema.nodes.footnote.create(null, essaySchema.text('​'))
  const tr = state.tr.replaceSelectionWith(footnoteNode, false)
  tr.setSelection(TextSelection.create(tr.doc, from + 2))
  view.dispatch(tr)
  view.focus()
}

/**
 * A block quote pulled from a source, with its own citation as a second
 * paragraph nested *inside* the blockquote — right under the quoted text,
 * not a separate block after it. `blockquote`'s own content model
 * (`pmSchema.ts`) is `paragraph+`, so this is just two paragraphs instead
 * of one, both still inside the one `blockquote` node. The new `blockquote`
 * node carries no `sourceId`/`page` attrs of its own — same as a migrated
 * essay's own blockquotes never got them either (see `pmMigration.ts`'s
 * own `blockquoteToPM`, which never special-cased a `.quote` class) — the
 * citation node is already the real, structural record of which
 * source/page this quote came from.
 *
 * Built as one single node (both paragraphs created up front, inserted in
 * one `replaceSelectionWith` call) rather than inserting the blockquote
 * first and the citation paragraph after, at whatever position the
 * selection happened to land on next — confirmed live, that second step
 * was a real, if intermittent, bug: `replaceSelectionWith`'s own selection
 * placement (`Selection.near`, prosemirror-state) searches *forward* for
 * the nearest valid cursor position, which stays safely inside the
 * blockquote's own last paragraph when there's more content after it in
 * the same section, but lands in the *next section entirely* once the
 * blockquote is the last block in its own section — silently splicing the
 * citation into whatever section happened to follow instead of under the
 * quote at all. Building one node with both paragraphs already inside it
 * sidesteps the whole class of bug: there's no second, independently-
 * positioned insert left to go wrong.
 */
export function insertQuoteBlock(view: EditorView, source: Source, quoteText: string, page: number, pageEnd?: number): void {
  const { state } = view
  const citationNode = essaySchema.nodes.citation.create({ sourceId: source.id, note: resolveNote(source, { page, pageEnd }) })
  const citationPara = essaySchema.nodes.paragraph.create(null, citationNode)
  const quoteNode = essaySchema.nodes.blockquote.create(null, [essaySchema.nodes.paragraph.create(null, essaySchema.text(quoteText)), citationPara])
  const tr = state.tr.replaceSelectionWith(quoteNode, false)
  view.dispatch(tr)
  view.focus()
}

/**
 * A quote excerpt set inline, mid-sentence — ordinary text plus the same
 * trailing citation, right at the cursor with no paragraph break. Wrapped
 * in a plain straight double quote (`"`), the same character on both
 * sides — not a curly open/close pair (`“`/`”`): this used to insert those
 * instead, matching the old app's own rendering, but a mismatched open/
 * close pair isn't a character anyone can type back in directly (there's
 * no single key for either "smart quote" on an ordinary keyboard), which
 * is exactly the wrong property for something that otherwise reads as
 * ordinary, editable document text. `"` is a key every keyboard already
 * has. No mark applied to the quoted text itself — it used to carry a
 * `quote_inline` mark for a distinct (light gray) rendering, removed as
 * unnecessary: the quote characters themselves already set it apart from
 * the surrounding prose, and the trailing citation is the real record of
 * which source/page it came from.
 */
export function insertQuoteInline(view: EditorView, source: Source, quoteText: string, page: number, pageEnd?: number): void {
  const { state } = view
  const citationNode = essaySchema.nodes.citation.create({ sourceId: source.id, note: resolveNote(source, { page, pageEnd }) })
  const tr = state.tr.insertText(`"${quoteText}"`)
  tr.insertText(' ')
  tr.replaceSelectionWith(citationNode, false)
  tr.insertText(' ')
  view.dispatch(tr)
  view.focus()
}

/** "Link to source": wraps the selection (or, with nothing selected, the source's own title) in a `source_link`-marked link, followed by a citation — same "always cite what a bare link points to" rule the old app's `insertSourceLink` followed. */
export function insertSourceLink(view: EditorView, source: Source, linkText: string): void {
  const { state } = view
  const mark = essaySchema.marks.source_link.create({ sourceId: source.id })
  const citationNode = essaySchema.nodes.citation.create({ sourceId: source.id, note: null })
  const tr = state.tr.insertText(linkText)
  tr.addMark(tr.selection.to - linkText.length, tr.selection.to, mark)
  tr.insertText(' ')
  tr.replaceSelectionWith(citationNode, false)
  tr.insertText(' ')
  view.dispatch(tr)
  view.focus()
}

/**
 * Inserts a brand-new `rows` x `cols` table at the current selection — the
 * toolbar's "Insert table" button, in both the essay and slideshow editors.
 * Every cell starts as one empty paragraph (the minimum `cellContent`
 * requires — `pmSchema.ts`'s own `tableNodes()` call) and plain `table_cell`
 * throughout, deliberately no `table_header` row: this app has no toolbar
 * concept of "promote this row to a header" yet (`prosemirror-tables`' own
 * `toggleHeaderRow` is there if that's ever wanted), so starting with one
 * would only mean an immediately-inconsistent-looking first row with no way
 * to undo that distinction short of recreating the table.
 *
 * `table` is a real, non-atom block (unlike `slide_break`/`fragment_break` —
 * see `insertDivider`'s own doc comment on why atoms need special post-
 * insert positioning) with genuinely editable content inside it, so
 * `replaceSelectionWith` alone is enough — same as `insertQuoteBlock`'s own
 * blockquote insertion — for ProseMirror to land the selection somewhere
 * sensible afterward (its first cell) without any extra positioning logic.
 */
export function insertTable(view: EditorView, rows = 3, cols = 3): void {
  const { state } = view
  const emptyCell = () => essaySchema.nodes.table_cell.create(null, essaySchema.nodes.paragraph.create())
  const rowNodes: PMNode[] = []
  for (let r = 0; r < rows; r++) {
    const cells: PMNode[] = []
    for (let c = 0; c < cols; c++) cells.push(emptyCell())
    rowNodes.push(essaySchema.nodes.table_row.create(null, cells))
  }
  const tableNode = essaySchema.nodes.table.create(null, rowNodes)
  const tr = state.tr.replaceSelectionWith(tableNode, false)
  view.dispatch(tr)
  view.focus()
}

/**
 * "Split into subsection": promotes the current selection into a new
 * child `section` right at that position — the structural-editing
 * counterpart to the old app's `beginSplit` (which sliced the live shard's
 * own HTML into before/selected/after strings and spliced in a marker).
 *
 * Operates at whole-block granularity: the selection is expanded to cover
 * every block it touches (`$from.blockRange($to)`), and that whole range
 * is lifted into the new section's own content — a deliberate
 * simplification from the old app's own mid-paragraph text split (which
 * could promote a few selected words out of the middle of a sentence into
 * their own subsection). Selecting one or more complete paragraphs — the
 * overwhelmingly common real case — behaves identically either way.
 *
 * With nothing selected, there's no existing content to promote — instead
 * this inserts a brand-new, empty subsection right at the cursor (see
 * `insertEmptySection`, below), the same "new (sub*)section" gesture with
 * nothing to carry over into it yet.
 */
export function splitIntoSection(state: EditorState, dispatch?: (tr: Transaction) => void): boolean {
  const { $from, $to, empty } = state.selection
  if (empty) return insertEmptySection(state, dispatch)
  const range = $from.blockRange($to)
  if (!range || range.parent.type.name !== 'section') return false
  if (dispatch) {
    const slice = state.doc.slice(range.start, range.end)
    const titleNode = essaySchema.nodes.section_title.create()
    const content = Fragment.from(titleNode).append(slice.content)
    const newSection = essaySchema.nodes.section.create({ id: id() }, content)
    const tr = state.tr.replaceWith(range.start, range.end, newSection)
    dispatch(tr)
  }
  return true
}

/**
 * Inserts a brand-new, empty `section` (empty title, one empty paragraph
 * body) as a child of whichever section the cursor is currently in — right
 * after the current top-level block of that section, same landing spot
 * `insertDivider` (below) uses for a `slide_break`/`fragment_break`, and
 * for the same reason: a direct child of the *nearest enclosing* section,
 * never nested any deeper inside a list/blockquote the cursor happened to
 * be in. The selection lands inside the new section's own (empty) title,
 * ready to type a name for it immediately — mirroring `splitIntoSection`'s
 * own "promote this selection" case, where the title is similarly left
 * empty for the user to fill in right after.
 */
function insertEmptySection(state: EditorState, dispatch?: (tr: Transaction) => void): boolean {
  const $from = state.selection.$from
  const containerDepth = nearestSectionDepth($from)
  const pos = $from.after(containerDepth + 1)
  if (dispatch) {
    const titleNode = essaySchema.nodes.section_title.create()
    const body = essaySchema.nodes.paragraph.create()
    const newSection = essaySchema.nodes.section.create({ id: id() }, Fragment.from(titleNode).append(Fragment.from(body)))
    const tr = state.tr.insert(pos, newSection)
    // Inside the section (+1) and inside its own (empty) title (+1) — ready to type a name for it right away.
    tr.setSelection(TextSelection.near(tr.doc.resolve(pos + 2), 1))
    dispatch(tr)
  }
  return true
}

/**
 * Enter, pressed on an already-empty paragraph sitting directly in a
 * section's own body — not its first body block (there has to be real
 * content before the split point for this to be splitting anything,
 * rather than just relocating a section's one and only paragraph) — cuts
 * that section into two *siblings* right there: everything from the
 * empty paragraph onward (the paragraph itself, discarded — it was only
 * ever the split point — plus every block after it, nested subsections
 * included) is lifted out into a brand-new section of its own, inserted
 * right after the original; everything before the empty line stays
 * exactly where it was.
 *
 * One exception: an empty paragraph that's already the section's own
 * *last* block (nothing after it at all, not even a nested subsection) —
 * see `escapeTrailingEmptyParagraph`, below, for what happens instead.
 * Every other empty paragraph, trailing or not, splits as described
 * above — including one with only nested subsections after it (those get
 * lifted into the new sibling along with everything else past the split
 * point, same as any other mid-section content); "last block" means
 * genuinely nothing follows, not merely no plain text.
 *
 * Declines (returning `false`, so the key falls through to whatever
 * `keymap(baseKeymap)`'s own default Enter chain would otherwise do —
 * ordinary paragraph splitting) the moment any precondition doesn't
 * hold: a non-empty selection, a cursor not actually inside an empty
 * paragraph, or that paragraph not being a *direct* child of a section
 * (nested inside a list/blockquote/footnote instead) — this never reaches
 * past whichever section most immediately encloses the cursor, the same
 * "nearest enclosing section, never any further" scoping every other
 * section-structural command here already follows.
 *
 * The section being split is itself a sibling of something else — unless
 * it's the document's own single root section (`pmSchema.ts`'s `doc: {
 * content: "section" }`, exactly one allowed), which structurally can't
 * have a sibling at all. Splitting the root instead inserts the new
 * section as the root's own next *child* — a new top-level, numbered
 * section — the same "a sibling of the root doesn't exist, so a request
 * for one becomes a child of it instead" fallback `insertEmptySection`
 * above (and the schema's own doc comment) already establish for "new
 * section" from the root's own body text. The root has no *parent*
 * section either, for the same structural reason, so its own trailing
 * empty line has nowhere to "escape" to — it keeps splitting into a new
 * child section instead, same as ever.
 */
export function splitSectionIntoSiblings(state: EditorState, dispatch?: (tr: Transaction) => void): boolean {
  const { $from, empty } = state.selection
  if (!empty) return false
  if ($from.parent.type.name !== 'paragraph' || $from.parent.content.size > 0) return false
  const paragraphDepth = $from.depth
  const sectionDepth = paragraphDepth - 1
  if (sectionDepth < 1 || $from.node(sectionDepth).type.name !== 'section') return false
  if ($from.index(sectionDepth) < 2) return false // the first body block right after the title — nothing to keep before it

  const isRoot = sectionDepth === 1
  const isLastBlock = $from.index(sectionDepth) === $from.node(sectionDepth).childCount - 1
  if (isLastBlock && !isRoot) return escapeTrailingEmptyParagraph(state, dispatch)

  if (dispatch) {
    const pStart = $from.before(paragraphDepth)
    const pEnd = $from.after(paragraphDepth)
    const sectionContentEnd = $from.end(sectionDepth)

    const tailSlice = state.doc.slice(pEnd, sectionContentEnd)
    const titleNode = essaySchema.nodes.section_title.create()
    const bodyContent = tailSlice.content.size > 0 ? tailSlice.content : Fragment.from(essaySchema.nodes.paragraph.create())
    const newSection = essaySchema.nodes.section.create({ id: id() }, Fragment.from(titleNode).append(bodyContent))

    const tr = state.tr.delete(pStart, sectionContentEnd)
    // Root can't have a sibling at all — land the new section as its next
    // *child* instead (`pStart`, right where the deleted content used to
    // start, is exactly root's own new content-end). Otherwise `pStart + 1`
    // — right after the now-shortened section's own closing token — is
    // the section's own sibling slot.
    const insertPos = isRoot ? pStart : pStart + 1
    tr.insert(insertPos, newSection)
    // Inside the new section (+1) and inside its own (empty) title (+1) — ready to type a name for it right away, same convention `insertEmptySection` above uses.
    tr.setSelection(TextSelection.near(tr.doc.resolve(insertPos + 2), 1))
    dispatch(tr)
  }
  return true
}

/**
 * `splitSectionIntoSiblings`'s own exception for a non-root section's
 * trailing empty line: rather than splitting into a new sibling *section*
 * with an empty body (all that would be left to put in it), this drops
 * the empty paragraph and opens a fresh one right after the *current*
 * section instead — a plain paragraph landing as the enclosing (parent)
 * section's own next block, exactly as if the cursor had been moved
 * "up and out" one level before pressing Enter. Reads as "Enter on a
 * section's last blank line exits the section," the same shape plenty of
 * nested-list editors give "Enter on an empty list item at the end of a
 * sublist."
 *
 * Always structurally valid: a section's own parent is either another
 * section or the document's single root section, and either one's own
 * content model (`section_title block+`) already allows an ordinary
 * paragraph as a block right after a nested section — never the
 * document itself (content `"section"` only, no loose paragraphs at the
 * very top level), which is exactly why `splitSectionIntoSiblings` above
 * only ever calls this for a non-root section, one that's guaranteed to
 * have a real section as its own parent.
 */
function escapeTrailingEmptyParagraph(state: EditorState, dispatch?: (tr: Transaction) => void): boolean {
  if (dispatch) {
    const $from = state.selection.$from
    const paragraphDepth = $from.depth
    const sectionDepth = paragraphDepth - 1
    const pStart = $from.before(paragraphDepth)
    const sectionContentEnd = $from.end(sectionDepth)
    // The paragraph being removed is already the section's own last child
    // (checked by the caller), so this delete's own end (the section's
    // content end) lands exactly on the paragraph's own end too — nothing
    // else in the section is touched.
    const tr = state.tr.delete(pStart, sectionContentEnd)
    // `pStart + 1`: right after the now-shortened section's own closing
    // token — its own next-sibling slot in the parent, same position
    // `splitSectionIntoSiblings` computes a new sibling *section* at.
    const insertPos = pStart + 1
    tr.insert(insertPos, essaySchema.nodes.paragraph.create())
    tr.setSelection(TextSelection.near(tr.doc.resolve(insertPos + 1), 1))
    dispatch(tr)
  }
  return true
}

/**
 * "Demote": the inverse of `splitIntoSection` — folds a section back into
 * its own parent, splicing its content (everything but its own
 * `section_title`, which is simply discarded — same as the old app's own
 * `demoteChild`, which only ever ported a child's `draftContent` up,
 * never its title) directly in at the position the section itself used
 * to occupy. Grandchildren (nested sections) travel along for free, since
 * they're just more content inside what gets spliced in.
 *
 * Driven by a known section position rather than the current selection —
 * `pmNodeViews.ts`'s own `SectionView` has its own `getPos()` already,
 * and its demote button (sitting in that section's own header, not the
 * toolbar) has to work regardless of whether the cursor is anywhere near
 * it. `pos` is the section's own start position (`getPos()`'s own
 * convention, same as every other NodeView-dispatched command in this
 * file) — resolving just inside it (`pos + 1`) lands at this section's
 * own nesting depth.
 */
/**
 * Shift-Enter inside a list item splits the current paragraph into a new
 * paragraph *within that same list item*, rather than starting a new list
 * item the way Enter (bound to `splitListItem`) does — the list-item-local
 * counterpart to `splitIntoSection`'s "new (sub)section" gesture, for
 * multi-paragraph list items. `list_item`'s own schema (`pmSchema.ts`,
 * `content: 'paragraph block*'`) already allows more than one paragraph;
 * nothing before this bound a key to actually produce one. Declines
 * whenever the cursor isn't directly inside a list item's own paragraph,
 * which keeps this from firing on a plain, non-list paragraph or on a
 * block nested *inside* one (a blockquote dropped into a list item, say) —
 * and leaves Shift-Enter's own (unbound, so default-browser) behavior
 * untouched in those cases.
 */
export function splitListItemParagraph(state: EditorState, dispatch?: (tr: Transaction) => void): boolean {
  const { $from } = state.selection
  if ($from.parent.type !== essaySchema.nodes.paragraph) return false
  if ($from.node(-1)?.type !== essaySchema.nodes.list_item) return false
  return splitBlock(state, dispatch)
}

export function demoteSectionAt(view: EditorView, pos: number): boolean {
  const $pos = view.state.doc.resolve(pos + 1)
  const sectionDepth = $pos.depth
  // Depth 1 is the document's own single root section — nothing to demote into.
  if (sectionDepth <= 1) return false
  const sectionNode = $pos.node(sectionDepth)
  const start = $pos.before(sectionDepth)
  const end = $pos.after(sectionDepth)
  const content = sectionNode.content.cut(sectionNode.firstChild!.nodeSize)
  view.dispatch(view.state.tr.replaceWith(start, end, content))
  return true
}

/**
 * Flips a section's own `collapsed` attr by its stable `id` — the one
 * command shared by both collapse affordances (the in-document chevron,
 * `pmNodeViews.ts`'s `SectionView`, which already has its own position via
 * `getPos()` and dispatches directly instead of calling this; and the
 * outline sidebar's chevron, `NodeTree.tsx`, which only has the section's
 * `id` and needs a doc walk to find it). Both ultimately write the same
 * attr on the same document, so the sidebar and the document itself can
 * never show a section as open in one place and folded in the other.
 */
export function toggleSectionCollapsed(view: EditorView, sectionId: string): void {
  const hits: { pos: number; node: PMNode }[] = []
  view.state.doc.descendants((n, p) => {
    if (hits.length) return false
    if (n.type.name === 'section' && n.attrs.id === sectionId) hits.push({ pos: p, node: n })
    return true
  })
  const hit = hits[0]
  if (!hit) return
  view.dispatch(view.state.tr.setNodeMarkup(hit.pos, undefined, { ...hit.node.attrs, collapsed: !hit.node.attrs.collapsed }))
}

/** Finds a section node's own `{ pos, node }` by its stable id — `pos` is the position right before the section's own opening tag, same convention `getPos()` uses. Shared by `moveSectionTo`, below; `toggleSectionCollapsed`, above, inlines the same walk since it only ever needs the one hit. */
function findSectionById(doc: PMNode, sectionId: string): { pos: number; node: PMNode } | null {
  let found: { pos: number; node: PMNode } | null = null
  doc.descendants((node, pos) => {
    if (found) return false
    if (node.type.name === 'section' && node.attrs.id === sectionId) {
      found = { pos, node }
      return false
    }
    return true
  })
  return found
}

export type SectionDropZone = 'before' | 'after' | 'into'

/**
 * Drag-and-drop section reordering — `NodeTree.tsx`'s own outline sidebar.
 * Moves the whole `draggedId` section (its own title and all its content,
 * nested subsections included) to a new position relative to `targetId`:
 * `'before'`/`'after'` land it as target's own sibling, at *target's own*
 * nesting depth — so dropping onto the gap above/below a shallower or
 * deeper section re-parents the dragged one too, not just reorders it
 * among whatever siblings it already had, the usual drag-tree convention;
 * `'into'` lands it as target's own last child, one level deeper.
 *
 * Refuses (returns `false`, no transaction) three cases that would
 * otherwise corrupt the document or do nothing useful: dragging the
 * essay's own root section (`pos === 0` — nothing to reorder it relative
 * to, it's the whole essay), dropping a section onto itself, or dropping a
 * section into its own descendant (would create a cycle the schema has no
 * way to represent).
 *
 * Implemented as a plain cut-and-reinsert: delete the dragged section's
 * own range first, then insert its own (unchanged — same id, same
 * content, nothing remapped) node at `target`'s own insertion point,
 * mapped through the delete step's own position shift — standard
 * ProseMirror idiom for "move a node," same shape `demoteSectionAt`'s own
 * `replaceWith` uses for a different kind of section move.
 */
export function moveSectionTo(view: EditorView, draggedId: string, targetId: string, zone: SectionDropZone): boolean {
  const { state } = view
  const dragged = findSectionById(state.doc, draggedId)
  const target = findSectionById(state.doc, targetId)
  if (!dragged || !target) return false
  if (dragged.pos === 0) return false
  const draggedEnd = dragged.pos + dragged.node.nodeSize
  if (target.pos === dragged.pos) return false
  if (target.pos > dragged.pos && target.pos < draggedEnd) return false

  let insertPos: number
  if (zone === 'before') insertPos = target.pos
  else if (zone === 'after') insertPos = target.pos + target.node.nodeSize
  else insertPos = target.pos + target.node.nodeSize - 1 // just inside target's own closing tag — becomes its new last child

  let tr = state.tr.delete(dragged.pos, draggedEnd)
  insertPos = tr.mapping.map(insertPos)
  tr = tr.insert(insertPos, dragged.node)
  view.dispatch(tr)
  view.focus()
  return true
}

const HEADING_TAGS = new Set(['H1', 'H2', 'H3', 'H4', 'H5', 'H6'])

/** Parses a run of plain DOM child nodes (never containing a heading — every caller below only ever hands this the content strictly *between* two headings, or before the first one) into a PM `Fragment` via a flexible, not-top-node-constrained parse — same `parseSlice` technique `insertHtmlAtSelection`, above, already uses for the same reason: `essaySchema`'s own `doc` node requires exactly one `section` at the top level, which a plain parse (`DOMParser.parse`) would enforce and a bare run of paragraphs can't satisfy. */
function parseHtmlFragmentToPmFragment(nodes: ChildNode[]): Fragment {
  if (nodes.length === 0) return Fragment.empty
  const wrapper = document.createElement('div')
  for (const n of nodes) wrapper.appendChild(n.cloneNode(true))
  return PMDOMParser.fromSchema(essaySchema).parseSlice(wrapper, { preserveWhitespace: true }).content
}

/**
 * Pasting plain HTML from *outside* this app whose own headings
 * (`<h1>`–`<h6>`) were never wrapped in a real `<section>` — unlike
 * pasting a copy of this app's own content, where every heading already
 * sits inside a real `<section data-section-id>` (the ordinary default
 * paste path handles that fine; `dedupeSectionIds`/`pmSectionIdPlugin.ts`
 * cover any id collision it might carry) — hits a real, confirmed-live
 * ProseMirror parsing quirk: a bare `<h2>` with no enclosing `<section>`
 * still matches `section_title`'s own `parseDOM` (`pmSchema.ts`), but
 * `section_title` only has meaning *inside* a `section`'s own content
 * model, so ProseMirror's default parser auto-wraps it in a
 * freshly-synthesized `section` node of its own (`findWrapping`, its
 * usual "what ancestor would make this orphan fit" fallback) — with no
 * real DOM element behind that synthesized wrapper for `section`'s own
 * `getAttrs` to read an id from, so it's born with `id: null`
 * (`dedupeSectionIds` also treats that as needing a fresh one, but by
 * then the *structure* is already wrong). Worse, once auto-created, that
 * synthesized section stays the parser's own current insertion context
 * for everything parsed after it, so a *second* bare heading right after
 * the first gets wrapped *inside* the first section instead of becoming
 * its own sibling — confirmed live: pasting several flat, same-level
 * `<h2>`s produced an ever-deepening nest of subsections, not the flat
 * sequence the source HTML actually had.
 *
 * Bypasses that default parsing for exactly this case: splits the pasted
 * HTML on every heading — deliberately flat regardless of heading level
 * (h1 vs. h2 vs. h3), matching the source's own flat structure rather
 * than guessing a nesting depth from it — and builds one real `section`
 * node per heading by hand, each with its own freshly-minted id
 * (`lib/id.ts`, same as every other section-creating command in this
 * file) and the heading's own text as its title; everything up to the
 * next heading becomes that section's body. Plain content before the
 * first heading (if any) is inserted as-is, un-wrapped.
 *
 * Returns `false` — meaning "did nothing, handled the content the
 * default way" — when the pasted HTML has no heading tag outside of a
 * real `<section>` at all, which covers both plain prose paste and a
 * copy of this app's own content unchanged; the caller (`handlePaste`,
 * `PMEssayEditor.tsx`) falls back to ProseMirror's own default paste
 * handling in that case.
 */
export function pasteFlatSectionsFromHtml(view: EditorView, html: string): boolean {
  const container = document.createElement('div')
  container.innerHTML = html
  const isOrphanHeading = (n: ChildNode): n is HTMLElement => n.nodeType === 1 && HEADING_TAGS.has((n as HTMLElement).tagName) && !(n as HTMLElement).closest('section')
  const children = Array.from(container.childNodes)
  if (!children.some(isOrphanHeading)) return false

  const topNodes: PMNode[] = []
  let i = 0
  const preNodes: ChildNode[] = []
  while (i < children.length && !isOrphanHeading(children[i])) {
    preNodes.push(children[i])
    i++
  }
  parseHtmlFragmentToPmFragment(preNodes).forEach((n) => topNodes.push(n))

  while (i < children.length) {
    const headingEl = children[i] as HTMLElement
    const title = headingEl.textContent?.trim() ?? ''
    i++
    const bodyNodes: ChildNode[] = []
    while (i < children.length && !isOrphanHeading(children[i])) {
      bodyNodes.push(children[i])
      i++
    }
    let bodyContent = parseHtmlFragmentToPmFragment(bodyNodes)
    if (bodyContent.childCount === 0) bodyContent = Fragment.from(essaySchema.nodes.paragraph.create())
    const titleNode = essaySchema.nodes.section_title.create(null, title ? essaySchema.text(title) : undefined)
    topNodes.push(essaySchema.nodes.section.create({ id: id() }, Fragment.from(titleNode).append(bodyContent)))
  }

  if (topNodes.length === 0) return false
  // Plain `delete` (only when there's an actual selection to replace) +
  // sequential `insert` at a clean block-boundary position, not
  // `replaceSelection`/`replaceRange` — confirmed live: handing a
  // multi-top-level-node `Slice` to `replaceSelection` crashed with a
  // stack overflow, the same `ContentMatch` fragility noted elsewhere in
  // this codebase (`promoteSectionAt`'s own doc comment); `replaceRange`'s
  // own boundary-fitting heuristics (deciding how much of the surrounding
  // structure to absorb into the replacement) exercise that same
  // machinery. The insertion point itself is "after the current top-level
  // block of the nearest enclosing section" — same landing spot
  // `insertDivider`'s own doc comment explains, and for the same reason:
  // a raw cursor position can sit *inside* an existing paragraph's own
  // inline content, which isn't a valid place to insert a block-level
  // `section`/`paragraph` sibling at all (confirmed live: using the raw,
  // unmapped selection position here threw an out-of-range position
  // error on the second insert, once the first had already shifted
  // everything after it).
  const { state } = view
  let tr = state.tr
  if (!state.selection.empty) tr = tr.delete(state.selection.from, state.selection.to)
  const $from = tr.doc.resolve(tr.mapping.map(state.selection.from))
  const containerDepth = nearestSectionDepth($from)
  const pos = $from.after(containerDepth + 1)
  // Insert a throwaway placeholder paragraph first (a plain, content-less
  // insert — safe, same as every divider/section-creating command
  // elsewhere in this file), then immediately `replaceWith` that exact
  // range with the real content — `splitIntoSection`'s own
  // proven-reliable technique for landing a brand-new `section` node,
  // rather than a bare `tr.insert(pos, content)` of one directly:
  // confirmed live, inserting a `section` node that way at this kind of
  // position (right after an existing non-empty paragraph) crashed with a
  // stack overflow inside ProseMirror's own `ContentMatch.fillBefore`/
  // `createAndFill` — a real fragility in how this schema's
  // self-referential `block` group (`section` can contain more
  // `section`s) interacts with a plain zero-length insert's own
  // content-fitting search; replacing a *real*, non-empty range doesn't
  // hit it.
  const placeholder = essaySchema.nodes.paragraph.create()
  tr = tr.insert(pos, placeholder)
  tr = tr.replaceWith(pos, pos + placeholder.nodeSize, Fragment.from(topNodes))
  view.dispatch(tr)
  view.focus()
  return true
}

/**
 * Reassigns a fresh id to every `section` beyond the first (document
 * order, pre-order — same traversal `findSectionById`/`doc.descendants`
 * already use) that shares an id with an earlier one — the section's own
 * content/title/nesting is left completely untouched, only `attrs.id`
 * ever changes. Returns `doc` itself, unchanged (`===`), when nothing was
 * duplicated — the overwhelmingly common case — so callers can cheaply
 * tell whether anything needed fixing without a separate equality check.
 *
 * Treats a missing id (`null`/empty — `!currentId`) exactly like a
 * collision: also confirmed live, pasting plain HTML from *outside* this
 * app whose own headings were never wrapped in a real `<section>` at all
 * (`pasteFlatSectionsFromHtml`'s own doc comment covers the main fix for
 * that path) can still reach here with `id: null` by some other route —
 * nothing downstream can treat a `null` id as "this section's own
 * identity" any more than it could treat a duplicate one that way, so
 * both get a fresh one here, uniformly.
 *
 * Exists because of a real, confirmed-live corruption path: pasting any
 * content that includes a `section` carries its own `data-section-id`
 * straight through ProseMirror's default paste parsing (`pmSchema.ts`'s
 * own `section.parseDOM`) — nothing mints a fresh one — so pasting a copy
 * of existing content (even from later in the very same document)
 * duplicates its section ids exactly. Since `id` is how
 * `findSectionById`/`toggleSectionCollapsed` above, `NodeTree.tsx`'s own
 * drag-and-drop target lookup, and `SectionView`'s own
 * `dom.dataset.sectionId` all identify "which section is this," a
 * collision makes every one of them treat two (or more) different
 * sections as if they were the same one — confirmed live as "this
 * section won't drag" (`moveSectionTo`'s own id lookup silently resolves
 * to the *other*, earlier section sharing that id) and "every section
 * sharing this id highlights as the drop target at once."
 *
 * Used two ways (`PMEssayEditor.tsx`): once, directly, against a record's
 * own `doc` right after parsing it — repairs an *already* corrupted essay
 * the moment it's opened, not just from here on — and continuously, via
 * `pmSectionIdPlugin.ts`'s `appendTransaction` plugin, which calls this
 * after every doc-changing transaction so a *future* paste (or any other
 * way a duplicate might sneak in) gets caught and fixed immediately,
 * folded into the same state update the user sees — never a visible,
 * separate follow-up edit.
 */
export function dedupeSectionIds(doc: PMNode): PMNode {
  const seen = new Set<string>()
  let changed = false
  function fix(node: PMNode): PMNode {
    let attrs = node.attrs
    let selfChanged = false
    if (node.type.name === 'section') {
      const currentId = node.attrs.id as string | null
      if (!currentId || seen.has(currentId)) {
        attrs = { ...node.attrs, id: id() }
        selfChanged = true
        changed = true
        seen.add(attrs.id as string)
      } else {
        seen.add(currentId)
      }
    }
    let content = node.content
    let contentChanged = false
    const mapped: PMNode[] = []
    node.forEach((child) => {
      const next = fix(child)
      if (next !== child) contentChanged = true
      mapped.push(next)
    })
    if (contentChanged) content = Fragment.from(mapped)
    if (selfChanged) return node.type.create(attrs, content, node.marks)
    if (contentChanged) return node.copy(content)
    return node
  }
  const fixed = fix(doc)
  return changed ? fixed : doc
}

/** Serializes a document slice to plain HTML via the schema's own `toDOM` — `pmSchema.ts` already defines exactly this for every node/mark, so no separate HTML-rendering logic is needed here. Used by "Send to graveyard," which keeps its own storage format (`GraveyardFragment.html`) unchanged regardless of what model the live editor uses. */
export function sliceToHtml(slice: { content: Fragment }): string {
  const serializer = DOMSerializer.fromSchema(essaySchema)
  const fragmentDom = serializer.serializeFragment(slice.content)
  const div = document.createElement('div')
  div.appendChild(fragmentDom)
  return div.innerHTML
}

/** Every `(from, to, mark)` hit for `commentId`'s own `comment_anchor` mark, across however many adjacent text runs it happens to span (a bold word in the middle of an otherwise-plain highlighted phrase is two text nodes carrying the same mark, not one) — the shared lookup `removeCommentAnchorMark`/`commentAnchorEndPos`/`commentAnchorText` below all need. */
function findCommentAnchorHits(doc: PMNode, commentId: string): { from: number; to: number; mark: Mark; text: string }[] {
  const hits: { from: number; to: number; mark: Mark; text: string }[] = []
  doc.descendants((node, pos) => {
    if (!node.isText) return
    const mark = node.marks.find((m) => m.type.name === 'comment_anchor' && m.attrs.commentId === commentId)
    if (mark) hits.push({ from: pos, to: pos + node.nodeSize, mark, text: node.text ?? '' })
  })
  return hits
}

/** Mutates `tr` in place, stripping `commentId`'s own `comment_anchor` mark from wherever it sits in `tr`'s *current* doc (so this composes correctly with other edits already applied to the same `tr`/`Transform`) — the shared removal logic `removeCommentAnchorMark` (live view) and `deleteCommentThreadNode`/`deleteCommentThread` (pure and live, respectively — a deleted comment's own anchor needs the exact same cleanup) all build on. A run that's nothing but the zero-width-space placeholder `insertCommentAnchorMark` invents for an empty selection is deleted outright (nothing real to keep); a run of genuine highlighted text is just unmarked, keeping the text itself. */
function stripCommentAnchorMark(tr: Transform, commentId: string): void {
  const hits = findCommentAnchorHits(tr.doc, commentId)
  for (let i = hits.length - 1; i >= 0; i--) {
    const h = hits[i]
    if (/^​+$/.test(h.text)) tr.delete(h.from, h.to)
    else tr.removeMark(h.from, h.to, h.mark)
  }
}

export function removeCommentAnchorMark(view: EditorView, commentId: string, opts: { placeCursorAfter?: boolean } = {}): void {
  const hits = findCommentAnchorHits(view.state.doc, commentId)
  if (!hits.length) return
  const tr = view.state.tr
  stripCommentAnchorMark(tr, commentId)
  if (opts.placeCursorAfter) {
    const mapped = tr.mapping.map(hits[hits.length - 1].to)
    tr.setSelection(TextSelection.create(tr.doc, mapped))
  }
  view.dispatch(tr)
}

/** The end position of `commentId`'s own `comment_anchor` mark — the last point it reaches, if it spans more than one text run — or `null` if it isn't anchored anywhere in the main document at all. Exported for `lib/pmMigration.ts`'s own `foldCommentsIntoDoc`, which needs to find exactly this position to splice a migrated top-level comment's `comment_thread` node in right after its own anchor. */
export function commentAnchorEndPos(doc: PMNode, commentId: string): number | null {
  const hits = findCommentAnchorHits(doc, commentId)
  if (!hits.length) return null
  return Math.max(...hits.map((h) => h.to))
}

/** Parses `html` (a comment's own rich-text `body`) through the schema's own `parseDOM` rules and inserts it at the current selection — the PM-native inverse of `sliceToHtml` above, used only by "promote," which needs to turn a comment's body back into ordinary document content. */
export function insertHtmlAtSelection(view: EditorView, html: string): void {
  const dom = document.createElement('div')
  dom.innerHTML = html
  const slice = PMDOMParser.fromSchema(essaySchema).parseSlice(dom, { preserveWhitespace: true })
  view.dispatch(view.state.tr.replaceSelection(slice))
}

/** The zero-width space new, empty comment_thread nodes are seeded with (`buildCommentThreadNode`, below) — same reasoning as `insertCommentAnchorMark`'s own empty-selection case and `insertFootnote`'s own placeholder: a mark/node can't apply to nothing, and a real cursor needs *something* to land on. */
const ZERO_WIDTH_SPACE = '​'

// ---- comment_thread — a comment as real document content (see
// `pmSchema.ts`'s own doc comment). A reply, or "comment on a span within
// this comment," is just another `comment_thread` nested inside another
// one's content — there is deliberately no separate "entry"/"reply" node
// type or command; the same insert/resolve/delete operations below apply
// uniformly at any depth. Every mutator comes in two forms: a pure
// `...Node` function taking and returning a plain `Node` (no `EditorView`
// required, so these are safe to call from a headless migration too), and
// a thin `EditorView`-dispatching counterpart with the same name minus
// "Node", which computes and applies the identical targeted steps directly
// against `view.state.doc` so the user's own selection elsewhere in the
// document maps through normally.

/** Builds a brand-new `comment_thread` node — seeded with one zero-width space when `text` is empty, same reasoning as `insertFootnote`'s own placeholder: a genuinely empty inline-ish node gives the browser nothing to land a cursor on. Used identically whether this ends up top-level (right after a `comment_anchor` mark in the main document) or nested inside another thread's own content (a reply, or "comment on a span within this comment") — there is deliberately no separate shape for either case; see this node type's own doc comment in `pmSchema.ts`. */
function buildCommentThreadNode(commentId: string, displayMode: 'margin' | 'inline', now: number, text?: string): PMNode {
  return essaySchema.nodes.comment_thread.create({ id: commentId, resolved: false, createdAt: now, updatedAt: now, displayMode }, essaySchema.text(text && text.length > 0 ? text : ZERO_WIDTH_SPACE))
}

/** Every top-level `comment_thread` in `doc` — one whose *direct* parent isn't itself a `comment_thread` (a reply or "comment on a span" always nests directly inside its parent's own content, one level of indirection, never deeper without an intermediate comment_thread of its own — so checking the immediate parent alone is enough; see `pmSchema.ts`'s own doc comment on why only a top-level comment gets independent margin positioning). Used by `CommentsPanel.tsx` in place of the old model's own `topLevelEssayComments`. */
export function topLevelCommentThreads(doc: PMNode): { pos: number; node: PMNode }[] {
  const result: { pos: number; node: PMNode }[] = []
  doc.descendants((node, pos, parent) => {
    if (node.type.name === 'comment_thread' && parent?.type.name !== 'comment_thread') result.push({ pos, node })
    return true
  })
  return result
}

/** The current live text of `commentId`'s own `comment_anchor` mark (joined across however many runs it spans) — always fresh, unlike the old model's own frozen-at-creation `Comment.anchorText` field, since there's no separate field here to go stale. `''` for an empty (nothing-selected) anchor; `null` if this comment has no anchor mark anywhere. */
export function commentAnchorText(doc: PMNode, commentId: string): string | null {
  const hits = findCommentAnchorHits(doc, commentId)
  if (!hits.length) return null
  const text = hits.map((h) => h.text).join('')
  return /^​+$/.test(text) ? '' : text.trim()
}

/** Locates `commentId`'s own `comment_thread` node anywhere in `doc`, at any depth (a reply or a "comment on a span" is just another `comment_thread` nested inside another's content — `descendants` already walks the whole tree regardless of depth) — or `null` if none exists yet, or not any more. */
export function findCommentThread(doc: PMNode, commentId: string): { pos: number; node: PMNode } | null {
  let found: { pos: number; node: PMNode } | null = null
  doc.descendants((node, pos) => {
    if (found) return false
    if (node.type.name === 'comment_thread' && node.attrs.id === commentId) {
      found = { pos, node }
      return false
    }
    return true
  })
  return found
}

/** Splices a brand-new top-level comment thread into `doc` right after its own anchor's end position (see `commentAnchorEndPos`) — pure, headless-safe (built on `prosemirror-transform`'s own `Transform` class; no `EditorView` required, so this is safe to call from a headless migration too). */
export function insertCommentThreadNode(doc: PMNode, pos: number, commentId: string, displayMode: 'margin' | 'inline', now: number, text?: string): PMNode {
  return new Transform(doc).insert(pos, buildCommentThreadNode(commentId, displayMode, now, text)).doc
}

/**
 * Starts a brand-new comment anchored to `[from, to)` (marked with a real
 * `comment_anchor`, if non-empty) or at `from` alone (a zero-width anchor,
 * if `from === to`) — then inserts a fresh `comment_thread` right after
 * it. `from`/`to` default to the current selection (used by
 * `EssayWorkspace.tsx`'s own `beginComment`, creating a brand-new
 * *top-level* comment — never nested inside another one's own content).
 *
 * `text`, when given, seeds the new comment's own body up front and
 * lands the cursor right *after* the whole new node instead of inside
 * it. An `'inline'`-displayed top-level comment with no `text` doesn't
 * need this — its content renders visibly right there in the main
 * document (`pmNodeViews.ts`'s own `CommentThreadView`), so leaving the
 * body empty and the cursor inside it is exactly "ready to type
 * directly, no popup," the same way a footnote's body works. A
 * `'margin'`-displayed one is different: its own content is hidden in
 * the main document no matter what (`CommentThreadView` only shows a
 * margin comment's body in `CommentsPanel.tsx`'s own detached editor) —
 * confirmed live, landing the *main* editor's selection inside that
 * hidden content anyway (as this used to, unconditionally) leaves the
 * browser with no real place to put a visible caret, and it falls back
 * to the nearest visible, still-editable sibling instead: the tiny 6px
 * marker dot, which then visibly "accepts" typed text by wrapping it one
 * character per line inside its own near-zero width — not a comment
 * editor at all, just a DOM-focus-resolution accident. So a margin
 * comment's own cursor always lands right after the whole node instead
 * (the same safe "node already has real content" case `text` gives any
 * comment), whether or not `text` was given — the actual place to type is
 * `CommentsPanel.tsx`'s detached editor, which `EssayWorkspace.tsx`'s own
 * `beginComment` is responsible for focusing once it mounts.
 *
 * Confirmed live, separately: typing immediately after creating a
 * *nested* comment_thread (a reply, or "comment on a span within this
 * comment" — `CommentThreadView`'s own toolbar) doesn't reliably land
 * inside it either, even with `displayMode: 'inline'` — ProseMirror's own
 * native-input handling resolves the very next keystroke one level too
 * shallow, into the *parent's* own content, even though the model-level
 * selection set here is already correct immediately beforehand (confirmed
 * by inspecting `view.state.selection` directly, not just the DOM).
 * Nothing about *this* function's own position math is at fault there
 * either; it's specific to ProseMirror handling a keystroke right after a
 * brand-new nested, non-atom inline NodeView. The reliable fix is not to
 * depend on that at all for a nested comment: `CommentThreadView`'s
 * reply/comment-on-a-span buttons collect the text with a small prompt
 * first (see their own doc comments) and pass it straight in here
 * already-known, so the only thing left to position afterward is the
 * ordinary, unproblematic "right after a node that already has real
 * content" case. Returns the new comment's own id.
 */
export function beginCommentThread(view: EditorView, displayMode: 'margin' | 'inline', from?: number, to?: number, text?: string): string {
  const commentId = id()
  const { state } = view
  const f = from ?? state.selection.from
  const t = to ?? state.selection.to
  const mark = essaySchema.marks.comment_anchor.create({ commentId })
  const tr = state.tr
  let threadPos: number
  if (f === t) {
    tr.insertText('​', f)
    const end = f + 1
    tr.addMark(end - 1, end, mark)
    threadPos = end
  } else {
    tr.addMark(f, t, mark)
    threadPos = t
  }
  const node = buildCommentThreadNode(commentId, displayMode, Date.now(), text)
  tr.insert(threadPos, node)
  const landInside = displayMode === 'inline' && !text
  tr.setSelection(TextSelection.create(tr.doc, landInside ? threadPos + 1 : threadPos + node.nodeSize))
  view.dispatch(tr)
  view.focus()
  return commentId
}

/**
 * A reply to `parentCommentId` — appended right at the end of its
 * parent's own content, with `text` (already collected — see
 * `CommentThreadView`'s own reply button, which prompts for it first;
 * `beginCommentThread`'s own doc comment explains why) seeded directly
 * into the new node rather than left for the user to type into live.
 * Never gets its own `comment_anchor` mark — a reply has no specific
 * span of text it's "about" (that's what "comment on a span within this
 * comment," a separate action, is for), so there's nothing real to
 * anchor. `null`/no-op if `parentCommentId` no longer exists.
 */
export function replyToCommentThread(view: EditorView, parentCommentId: string, text: string): string | null {
  const endPos = commentThreadContentEndPos(view.state.doc, parentCommentId)
  if (endPos == null) return null
  const replyId = id()
  const node = buildCommentThreadNode(replyId, 'inline', Date.now(), text)
  const tr = view.state.tr.insert(endPos, node)
  tr.setSelection(TextSelection.create(tr.doc, endPos + node.nodeSize))
  view.dispatch(tr)
  view.focus()
  return replyId
}

/** The position right at the end of `commentId`'s own content — where a plain reply (no highlighted span) lands, via `replyToCommentThread` below. `null` if that thread no longer exists. */
export function commentThreadContentEndPos(doc: PMNode, commentId: string): number | null {
  const thread = findCommentThread(doc, commentId)
  if (!thread) return null
  return thread.pos + thread.node.nodeSize - 1
}

/** Toggles one comment's own `resolved` flag — any comment, at any depth, resolves independently of its parent/children, same as today. `null`/no-op if that comment no longer exists. Pure, headless-safe. */
export function setCommentThreadResolvedNode(doc: PMNode, commentId: string, resolved: boolean, now: number): PMNode | null {
  const thread = findCommentThread(doc, commentId)
  if (!thread) return null
  return new Transform(doc).setNodeMarkup(thread.pos, null, { ...thread.node.attrs, resolved, updatedAt: now }).doc
}

export function setCommentThreadResolved(view: EditorView, commentId: string, resolved: boolean): void {
  const thread = findCommentThread(view.state.doc, commentId)
  if (!thread) return
  view.dispatch(view.state.tr.setNodeMarkup(thread.pos, null, { ...thread.node.attrs, resolved, updatedAt: Date.now() }))
}

/** Toggles a *top-level* comment's own margin/inline display — meaningless for a nested one (see `pmSchema.ts`'s own doc comment on `displayMode`), but harmless to call on any comment since nothing reads the attr below the top level anyway. `null`/no-op if that comment no longer exists. Pure, headless-safe. */
export function setCommentThreadDisplayModeNode(doc: PMNode, commentId: string, displayMode: 'margin' | 'inline'): PMNode | null {
  const thread = findCommentThread(doc, commentId)
  if (!thread) return null
  return new Transform(doc).setNodeMarkup(thread.pos, null, { ...thread.node.attrs, displayMode }).doc
}

export function setCommentThreadDisplayMode(view: EditorView, commentId: string, displayMode: 'margin' | 'inline'): void {
  const thread = findCommentThread(view.state.doc, commentId)
  if (!thread) return
  view.dispatch(view.state.tr.setNodeMarkup(thread.pos, null, { ...thread.node.attrs, displayMode }))
}

/**
 * Deletes `commentId`'s entire comment — and, for free, every
 * reply/comment-on-a-span nested inside it, since removing a node removes
 * its whole subtree the same way deleting any other node does (no special
 * cascade logic needed, unlike the old side-array model's own explicit
 * `essayCommentSubtreeIds` walk). Also strips this comment's own
 * `comment_anchor` mark from wherever it sits (`stripCommentAnchorMark`) —
 * skipping this would leave exactly the same "anchor survives, comment
 * gone" split this whole model change exists to close, just reached
 * through the explicit delete path instead of an accidental one. Pure,
 * headless-safe. `null`/no-op if that comment no longer exists.
 */
export function deleteCommentThreadNode(doc: PMNode, commentId: string): PMNode | null {
  const thread = findCommentThread(doc, commentId)
  if (!thread) return null
  const tr = new Transform(doc)
  tr.delete(thread.pos, thread.pos + thread.node.nodeSize)
  stripCommentAnchorMark(tr, commentId)
  return tr.doc
}

export function deleteCommentThread(view: EditorView, commentId: string): void {
  const thread = findCommentThread(view.state.doc, commentId)
  if (!thread) return
  const tr = view.state.tr
  tr.delete(thread.pos, thread.pos + thread.node.nodeSize)
  stripCommentAnchorMark(tr, commentId)
  view.dispatch(tr)
}

/**
 * Dissolves `commentId`'s comment into ordinary prose: its own record (and
 * its own anchor mark, via `stripCommentAnchorMark` — same reasoning as
 * `deleteCommentThreadNode`'s own) go away, but its text stays, as plain
 * unmarked prose right where the comment used to be. Any nested reply's
 * own text is flattened in along with it (`node.textContent` already
 * joins everything, nested comment_threads included) rather than kept as
 * a separate structure — "promote" was always meant for dissolving a
 * comment that's served its purpose, not for preserving a whole thread's
 * own shape as prose. Pure, headless-safe. `null`/no-op if that comment no
 * longer exists.
 */
export function promoteCommentThreadNode(doc: PMNode, commentId: string): PMNode | null {
  const thread = findCommentThread(doc, commentId)
  if (!thread) return null
  const tr = new Transform(doc)
  const text = thread.node.textContent.replace(/​/g, '')
  tr.replaceWith(thread.pos, thread.pos + thread.node.nodeSize, text ? essaySchema.text(text) : Fragment.empty)
  stripCommentAnchorMark(tr, commentId)
  return tr.doc
}

export function promoteCommentThread(view: EditorView, commentId: string): void {
  const thread = findCommentThread(view.state.doc, commentId)
  if (!thread) return
  const tr = view.state.tr
  const text = thread.node.textContent.replace(/​/g, '')
  tr.replaceWith(thread.pos, thread.pos + thread.node.nodeSize, text ? essaySchema.text(text) : Fragment.empty)
  stripCommentAnchorMark(tr, commentId)
  view.dispatch(tr)
}

/** The depth of the nearest enclosing `section` around `$pos` — always ≥1 (the essay/slideshow document's own single root section, at depth 1) since, unlike a plain `doc`, `pmSchema.ts`'s `doc` content expression (`"section"`) guarantees every position is inside at least that one. Shared by `insertDivider` below: a `slide_break`/`fragment_break` always lands as a direct child of this container, never nested any deeper inside a list/blockquote the cursor happened to be in, and never lifted out past it — `slideSerializer.ts` reads a slide's own title off of exactly whichever section(s) enclose its own divider. */
function nearestSectionDepth($pos: ResolvedPos): number {
  for (let d = $pos.depth; d >= 1; d--) {
    if ($pos.node(d).type.name === 'section') return d
  }
  return 1
}

/**
 * Inserts a divider node (`slide_break`/`fragment_break`) right after the
 * current top-level block of its own nearest enclosing section. A
 * content-less atom's own post-insert selection isn't safe to depend on —
 * `replaceSelectionWith`'s own choice of where the selection lands next can
 * end up a `NodeSelection` *on* the atom just inserted rather than a
 * `TextSelection` after it (confirmed live in the previous slide-specific
 * prototype this replaces: typing right after inserting a divider was
 * silently replacing the divider itself with the first character typed).
 * Always following the break with a real, explicit empty paragraph of our
 * own — only when one doesn't already immediately follow — and placing the
 * selection inside *that* sidesteps the question entirely.
 */
function insertDivider(view: EditorView, breakNode: PMNode): void {
  const { state } = view
  const containerDepth = nearestSectionDepth(state.selection.$from)
  const pos = state.selection.$from.after(containerDepth + 1)
  const tr = state.tr.insert(pos, breakNode)
  const afterBreak = pos + breakNode.nodeSize
  const followingNode = tr.doc.nodeAt(afterBreak)
  if (!followingNode || !followingNode.isTextblock) {
    tr.insert(afterBreak, essaySchema.nodes.paragraph.create())
  }
  tr.setSelection(TextSelection.near(tr.doc.resolve(afterBreak + 1), 1))
  view.dispatch(tr)
  view.focus()
}

/** "Slide change" — a slideshow-only operation (see `pmSchema.ts`'s own doc comment on `slide_break`); the toolbar/keyboard-shortcut counterpart to typing plain prose. See `insertDivider`'s own doc comment for exactly where it lands. */
export function insertSlideBreak(view: EditorView): void {
  insertDivider(view, essaySchema.nodes.slide_break.create({ id: id() }))
}

/** The depth of the nearest enclosing `list_item` around `$pos`, or `null` if it isn't inside one — the innermost one, if nested lists put it inside more than one, matching "fragment at whatever bullet level the cursor is actually at." Only `insertFragmentBreak` below uses this; `insertSlideBreak` keeps landing after the *whole* list regardless (ending a slide mid-list isn't a gesture this schema needs to support the way mid-list fragmentation is). */
function nearestListItemDepth($pos: ResolvedPos): number | null {
  for (let d = $pos.depth; d >= 1; d--) {
    if ($pos.node(d).type.name === 'list_item') return d
  }
  return null
}

/**
 * "Fragmented reveal": everything from here to the next divider (of either
 * kind) becomes the next reveal step when presenting (see
 * `slideSerializer.ts`). With the cursor inside a list item, lands the
 * break as a sibling right after that item — *inside* the list, between
 * two bullets (`pmSchema.ts`'s own `bullet_list`/`ordered_list` content
 * expression allows this) — rather than `insertDivider`'s own generic
 * "after the current top-level block of the enclosing section" landing
 * spot, which for a list would mean only ever after the *entire* list.
 * Deliberately a separate, simpler insertion path rather than a special
 * case inside `insertDivider` itself: a plain filler paragraph (what
 * `insertDivider` adds when nothing textblock-shaped immediately follows)
 * isn't valid content directly inside a list — only `list_item`/
 * `fragment_break` are — so there's nothing to backfill here; the next
 * list item (or the list's own end) is already a perfectly fine place for
 * the selection to land on its own.
 */
export function insertFragmentBreak(view: EditorView): void {
  const { state } = view
  const listItemDepth = nearestListItemDepth(state.selection.$from)
  if (listItemDepth == null) {
    insertDivider(view, essaySchema.nodes.fragment_break.create({ id: id() }))
    return
  }
  const pos = state.selection.$from.after(listItemDepth)
  const breakNode = essaySchema.nodes.fragment_break.create({ id: id() })
  const tr = state.tr.insert(pos, breakNode)
  tr.setSelection(TextSelection.near(tr.doc.resolve(pos + breakNode.nodeSize), 1))
  view.dispatch(tr)
  view.focus()
}

/** Deletes the divider at `pos` outright — since neither divider has any content of its own, this is already the entire "merge this slide into the previous one" / "drop this fragment boundary" operation. */
export function deleteDivider(view: EditorView, pos: number): void {
  const { state } = view
  const node = state.doc.nodeAt(pos)
  if (!node) return
  view.dispatch(state.tr.delete(pos, pos + node.nodeSize))
}
