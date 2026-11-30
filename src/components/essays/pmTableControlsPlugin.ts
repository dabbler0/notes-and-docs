import { Plugin } from 'prosemirror-state'
import type { EditorState, Transaction } from 'prosemirror-state'
import type { EditorView } from 'prosemirror-view'
import { addColumnAfter, addColumnBefore, addRowAfter, addRowBefore, cellAround, deleteColumn, deleteRow, deleteTable, findTable, isInTable, TableMap } from 'prosemirror-tables'

/**
 * Floating "add row/column"/"delete row/column/table" buttons, positioned
 * right against the edges of whichever row/column the selection currently
 * sits in — the in-place replacement for what used to be a fixed row of
 * toolbar buttons (`EssayWorkspace.tsx`/`SlideshowWorkspace.tsx`, before
 * this plugin existed): "add row above" sits right above the current row,
 * "add row below" right below it, "add column before"/"after" right
 * beside the current column on either side, and "delete row"/"delete
 * column" sit in from the table's own left/top edge, over the row/column
 * they'd remove. A small "delete table" handle sits at the table's own
 * top-left corner — not asked for by name, but the same overlay already
 * needs a "no table selected" case to clear every one of these, so adding
 * the one control with no edge of its own to live on costs nothing extra.
 *
 * Implemented as a `PluginView` (`view()` below), not ProseMirror
 * Decorations — a decoration is still laid out as part of document flow
 * (even a widget one), which can't put a button *outside* the table's own
 * box the way "above this row"/"left of this column" needs. This instead
 * measures the real, rendered DOM (`getBoundingClientRect()` on the
 * table's own `<tr>`/`<td>`/`<th>` elements — the same elements
 * `columnResizing`'s own `TableView`, `prosemirror-tables`, already
 * renders) and absolutely positions plain DOM buttons on top, inside a
 * layer appended to `view.dom`'s own *parent* (`.pm-editor-root` — see its
 * own `position: relative`, `styles.css`, which is what every button's
 * `left`/`top` here is actually relative to) — confirmed live, appending
 * it as a direct child of `view.dom` itself instead doesn't work: that's
 * the exact DOM subtree ProseMirror's own view reconciles against the
 * document model on every update, and silently tears out any element it
 * finds there that doesn't correspond to real document content, the very
 * next time anything redraws.
 *
 * Every button's own action is still just one of `prosemirror-tables`'
 * ordinary exported `Command`s (`addRowBefore`, `deleteColumn`, …), run
 * against whatever the *current* selection is at click time — exactly the
 * same commands the old toolbar buttons called, just triggered from a
 * different place in the UI; nothing about *what* clicking one of these
 * does has changed, only *where* the button lives.
 */
class TableControlsView {
  view: EditorView
  layer: HTMLDivElement
  /** Rebuilt by `update()` (a real state change: selection moved, or the doc itself changed) — `reposition()` below only ever recomputes *this same set*'s own on-screen position, never which buttons exist, so a plain scroll/resize doesn't pay the cost of re-deciding what to show. */
  buttons: { el: HTMLButtonElement; place: () => void }[] = []

  constructor(view: EditorView) {
    this.view = view
    this.layer = document.createElement('div')
    this.layer.className = 'pm-table-controls-layer'
    view.dom.parentElement!.appendChild(this.layer)
    this.onScroll = this.onScroll.bind(this)
    // `capture: true` — the nearest *actual* scrolling ancestor (the page's
    // own scroll container, not necessarily `window` itself) fires its own
    // scroll event that only bubbles if something listens in the capture
    // phase somewhere above it; listening on `window` with capture catches
    // every one of them regardless of which specific ancestor scrolled.
    window.addEventListener('scroll', this.onScroll, true)
    window.addEventListener('resize', this.onScroll)
    this.update(view)
  }

  onScroll() {
    this.reposition()
  }

  reposition() {
    for (const b of this.buttons) b.place()
  }

  update(view: EditorView) {
    this.view = view
    this.layer.innerHTML = ''
    this.buttons = []
    const { state } = view
    if (!isInTable(state)) return
    const tableFound = findTable(state.selection.$from)
    if (!tableFound) return
    const tableDomRaw = view.nodeDOM(tableFound.pos) as HTMLElement | null
    const tableEl = tableDomRaw?.tagName === 'TABLE' ? tableDomRaw : (tableDomRaw?.querySelector('table') ?? null)
    if (!tableEl) return
    const rows = Array.from(tableEl.querySelectorAll(':scope > tbody > tr, :scope > tr'))
    if (rows.length === 0) return

    const $cell = cellAround(state.selection.$from)
    if (!$cell) return
    const map = TableMap.get(tableFound.node)
    const cellRect = map.findCell($cell.pos - tableFound.start)

    const rowEls = rows as HTMLElement[]
    const topRowEl = rowEls[cellRect.top]
    const bottomRowEl = rowEls[Math.min(cellRect.bottom, rowEls.length) - 1]
    const firstRowCells = Array.from(rowEls[0].children) as HTMLElement[]
    const leftColEl = firstRowCells[cellRect.left]
    const rightColEl = firstRowCells[Math.min(cellRect.right, firstRowCells.length) - 1]
    if (!topRowEl || !bottomRowEl || !leftColEl || !rightColEl) return

    const run = (command: (state: EditorState, dispatch?: (tr: Transaction) => void) => boolean) => () => {
      command(this.view.state, this.view.dispatch)
      this.view.focus()
    }

    const originEl = this.view.dom.parentElement!

    // Small circular buttons, not full-width/height bars — a bar spanning
    // the entire table reads as a big, visually loud stripe laid over the
    // document (confirmed live, the first version of this built exactly
    // that); a single small button straddling the same boundary line (at
    // the table's own horizontal/vertical center, for "add", so it's
    // still an obvious, central target to look for) reads as a much
    // quieter, more ordinary control while still sitting at exactly the
    // edge the user asked for.
    this.addButton('+', 'Add row above', 'pm-table-btn-add', run(addRowBefore), () => {
      const r = topRowEl.getBoundingClientRect()
      const t = tableEl.getBoundingClientRect()
      const o = originEl.getBoundingClientRect()
      return { left: t.left - o.left + t.width / 2, top: r.top - o.top }
    })
    this.addButton('+', 'Add row below', 'pm-table-btn-add', run(addRowAfter), () => {
      const r = bottomRowEl.getBoundingClientRect()
      const t = tableEl.getBoundingClientRect()
      const o = originEl.getBoundingClientRect()
      return { left: t.left - o.left + t.width / 2, top: r.bottom - o.top }
    })
    this.addButton('+', 'Add column before', 'pm-table-btn-add', run(addColumnBefore), () => {
      const c = leftColEl.getBoundingClientRect()
      const t = tableEl.getBoundingClientRect()
      const o = originEl.getBoundingClientRect()
      return { left: c.left - o.left, top: t.top - o.top + t.height / 2 }
    })
    this.addButton('+', 'Add column after', 'pm-table-btn-add', run(addColumnAfter), () => {
      const c = rightColEl.getBoundingClientRect()
      const t = tableEl.getBoundingClientRect()
      const o = originEl.getBoundingClientRect()
      return { left: c.right - o.left, top: t.top - o.top + t.height / 2 }
    })
    this.addButton('×', 'Delete row', 'pm-table-btn-delete', run(deleteRow), () => {
      const r = topRowEl.getBoundingClientRect()
      const t = tableEl.getBoundingClientRect()
      const o = originEl.getBoundingClientRect()
      return { left: t.left - o.left, top: r.top - o.top + r.height / 2 }
    })
    this.addButton('×', 'Delete column', 'pm-table-btn-delete', run(deleteColumn), () => {
      const c = leftColEl.getBoundingClientRect()
      const t = tableEl.getBoundingClientRect()
      const o = originEl.getBoundingClientRect()
      return { left: c.left - o.left + c.width / 2, top: t.top - o.top }
    })
    this.addButton('⌦', 'Delete table', 'pm-table-btn-delete pm-table-btn-table-delete', run(deleteTable), () => {
      const t = tableEl.getBoundingClientRect()
      const o = originEl.getBoundingClientRect()
      return { left: t.left - o.left, top: t.top - o.top }
    })

    this.reposition()
  }

  /** `point`: the exact pixel this one button is centered on (`.pm-table-control-btn`'s own `transform: translate(-50%, -50%)`, styles.css, does the actual centering — every button here is the same fixed size, so there's nothing left for this to size, only place). */
  addButton(label: string, title: string, cls: string, onActivate: () => void, point: () => { left: number; top: number }) {
    const btn = document.createElement('button')
    btn.type = 'button'
    btn.textContent = label
    btn.title = title
    btn.className = `pm-table-control-btn ${cls}`
    btn.addEventListener('mousedown', (e) => {
      e.preventDefault()
      e.stopPropagation()
      onActivate()
    })
    this.layer.appendChild(btn)
    const place = () => {
      const r = point()
      btn.style.left = `${r.left}px`
      btn.style.top = `${r.top}px`
    }
    this.buttons.push({ el: btn, place })
    place()
  }

  destroy() {
    window.removeEventListener('scroll', this.onScroll, true)
    window.removeEventListener('resize', this.onScroll)
    this.layer.remove()
  }
}

export function createTableControlsPlugin(): Plugin {
  return new Plugin({
    view(editorView) {
      return new TableControlsView(editorView)
    },
  })
}
