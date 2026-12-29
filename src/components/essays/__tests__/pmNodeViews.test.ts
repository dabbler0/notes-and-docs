import { describe, expect, it } from 'vitest'
import { Node as PMNode } from 'prosemirror-model'
import type { EditorView } from 'prosemirror-view'
import { essaySchema } from '../../../lib/pmSchema'
import { CommentThreadView, createCitationView, findCommentThreadMarker } from '../pmNodeViews'
import type { Source } from '../../../models/types'

function commentThreadNode(id: string): PMNode {
  return essaySchema.nodes.comment_thread.create({ id, resolved: false, createdAt: 0, updatedAt: 0, displayMode: 'margin' }, essaySchema.text('a comment'))
}

/**
 * Builds a real, minimal top-level-containing doc around `node` (a
 * section with just a title and one paragraph holding `node`), and a
 * stand-in `EditorView` good enough for `CommentThreadView`'s own
 * constructor — which reads `view.state.doc.resolve(getPos())` once, via
 * `isTopLevel()`, to decide the marker's initial visibility, but never
 * anything else while just building its DOM (every button handler that
 * reads more of `view` only runs on a later click, which none of these
 * tests trigger).
 */
function wrapTopLevel(node: PMNode): { view: EditorView; getPos: () => number } {
  const doc = essaySchema.nodes.doc.create(null, essaySchema.nodes.section.create({ id: 'r' }, [essaySchema.nodes.section_title.create(), essaySchema.nodes.paragraph.create(null, node)]))
  let pos = -1
  doc.descendants((n, p) => {
    if (n === node) pos = p
  })
  const view = { state: { doc } } as unknown as EditorView
  return { view, getPos: () => pos }
}

describe('findCommentThreadMarker', () => {
  it("finds a comment_thread's own marker by id, inside an arbitrary ancestor element", () => {
    const node = commentThreadNode('c1')
    const { view, getPos } = wrapTopLevel(node)
    const commentView = new CommentThreadView(node, view, getPos)
    const container = document.createElement('div')
    container.appendChild(commentView.dom)

    const found = findCommentThreadMarker(container, 'c1')
    expect(found).not.toBeNull()
    expect(found!.className).toBe('pm-comment-thread-marker')
  })

  it('returns null for an id that has no comment_thread marker at all', () => {
    const node = commentThreadNode('c1')
    const { view, getPos } = wrapTopLevel(node)
    const commentView = new CommentThreadView(node, view, getPos)
    const container = document.createElement('div')
    container.appendChild(commentView.dom)

    expect(findCommentThreadMarker(container, 'nonexistent')).toBeNull()
  })

  it("the data-comment-id attribute lives on the marker span itself, never on the outer <comment-thread> tag — a selector written as if it sat on the outer tag (the exact regression this guards) would silently match nothing", () => {
    const node = commentThreadNode('c1')
    const { view, getPos } = wrapTopLevel(node)
    const commentView = new CommentThreadView(node, view, getPos)
    const container = document.createElement('div')
    container.appendChild(commentView.dom)

    expect(commentView.dom.getAttribute('data-comment-id')).toBeNull()
    expect(container.querySelector('comment-thread[data-comment-id="c1"] > .pm-comment-thread-marker')).toBeNull()
    expect(findCommentThreadMarker(container, 'c1')).not.toBeNull()
  })

  it('distinguishes two different comments by id, even when both markers sit under the same ancestor', () => {
    const nodeA = commentThreadNode('c1')
    const nodeB = commentThreadNode('c2')
    const viewA = new CommentThreadView(nodeA, wrapTopLevel(nodeA).view, wrapTopLevel(nodeA).getPos)
    const viewB = new CommentThreadView(nodeB, wrapTopLevel(nodeB).view, wrapTopLevel(nodeB).getPos)
    const container = document.createElement('div')
    container.appendChild(viewA.dom)
    container.appendChild(viewB.dom)

    expect(findCommentThreadMarker(container, 'c1')).not.toBe(findCommentThreadMarker(container, 'c2'))
    expect(findCommentThreadMarker(container, 'c1')?.dataset.commentId).toBe('c1')
    expect(findCommentThreadMarker(container, 'c2')?.dataset.commentId).toBe('c2')
  })
})

function source(overrides: Partial<Source> = {}): Source {
  return {
    id: 's1',
    bibtex: { type: 'article', key: 'smith2020', fields: { author: 'Smith', year: '2020' } },
    comment: '',
    pageHtml: [],
    pageCount: 0,
    contentBytes: 0,
    createdAt: 0,
    updatedAt: 0,
    ...overrides,
  }
}

function citationNode(sourceId: string, note: string | null = null): PMNode {
  return essaySchema.nodes.citation.create({ sourceId, note })
}

/** Simulates a real click — a `mousedown` followed by a `click`, same as `CitationView`'s own `mousedown`/`click` listeners on `menuTrigger` expect — rather than just dispatching `click` alone, since `mousedown` is what the chip's own dom-level listener (the one that normally steals focus to the note input) would otherwise see first. */
function click(el: HTMLElement) {
  el.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }))
  el.dispatchEvent(new MouseEvent('click', { bubbles: true }))
}

describe('createCitationView — "View in source" hover menu', () => {
  it('hides the menu trigger entirely when no onOpenSource callback is given', () => {
    const sources = new Map([['s1', source()]])
    const View = createCitationView(sources)
    const node = citationNode('s1')
    const view = new View(node, {} as EditorView, () => 0)
    expect((view.dom.querySelector('.pm-citation-menu-btn') as HTMLButtonElement).hidden).toBe(true)
  })

  it('hides the menu trigger for a citation whose source no longer exists', () => {
    const sources = new Map<string, Source>()
    const View = createCitationView(sources, () => {})
    const node = citationNode('missing')
    const view = new View(node, {} as EditorView, () => 0)
    expect((view.dom.querySelector('.pm-citation-menu-btn') as HTMLButtonElement).hidden).toBe(true)
  })

  it('hides the menu trigger for a source with no PDF/text attached', () => {
    const sources = new Map([['s1', source({ pageCount: 0 })]])
    const View = createCitationView(sources, () => {})
    const node = citationNode('s1')
    const view = new View(node, {} as EditorView, () => 0)
    expect((view.dom.querySelector('.pm-citation-menu-btn') as HTMLButtonElement).hidden).toBe(true)
  })

  it('shows the menu trigger for a source with extracted text attached, and opens a one-item menu offering to view the source', () => {
    const sources = new Map([['s1', source({ pageCount: 3 })]])
    const View = createCitationView(sources, () => {})
    const node = citationNode('s1')
    const view = new View(node, {} as EditorView, () => 0)
    const trigger = view.dom.querySelector('.pm-citation-menu-btn') as HTMLButtonElement
    expect(trigger.hidden).toBe(false)

    click(trigger)
    const item = view.dom.querySelector('.pm-citation-menu .ops-dropdown-item')
    expect(item).not.toBeNull()
    expect(item!.textContent).toBe('View in source')
  })

  it('also shows the menu trigger for a source with only a PDF attached (no extracted text yet)', () => {
    const sources = new Map([['s1', source({ pdfBlobId: 'blob1' })]])
    const View = createCitationView(sources, () => {})
    const node = citationNode('s1')
    const view = new View(node, {} as EditorView, () => 0)
    expect((view.dom.querySelector('.pm-citation-menu-btn') as HTMLButtonElement).hidden).toBe(false)
  })

  it('calls onOpenSource with the source id and no page when the citation has no note', () => {
    const sources = new Map([['s1', source({ pageCount: 3 })]])
    let called: [string, number | undefined] | null = null
    const View = createCitationView(sources, (sourceId, page) => {
      called = [sourceId, page]
    })
    const node = citationNode('s1')
    const view = new View(node, {} as EditorView, () => 0)
    click(view.dom.querySelector('.pm-citation-menu-btn') as HTMLButtonElement)
    click(view.dom.querySelector('.pm-citation-menu .ops-dropdown-item') as HTMLButtonElement)
    expect(called).toEqual(['s1', undefined])
  })

  it('recovers the raw page from a page-shaped note and passes it to onOpenSource, labeling the menu item with it', () => {
    const sources = new Map([['s1', source({ pageCount: 3, pageOffset: 3 })]])
    let called: [string, number | undefined] | null = null
    const View = createCitationView(sources, (sourceId, page) => {
      called = [sourceId, page]
    })
    const node = citationNode('s1', 'p9')
    const view = new View(node, {} as EditorView, () => 0)
    click(view.dom.querySelector('.pm-citation-menu-btn') as HTMLButtonElement)
    const item = view.dom.querySelector('.pm-citation-menu .ops-dropdown-item') as HTMLButtonElement
    expect(item.textContent).toBe('View in source (p. 12)')
    click(item)
    expect(called).toEqual(['s1', 12])
  })

  it('does not pass a page for freeform note text that is not a page reference', () => {
    const sources = new Map([['s1', source({ pageCount: 3 })]])
    let called: [string, number | undefined] | null = null
    const View = createCitationView(sources, (sourceId, page) => {
      called = [sourceId, page]
    })
    const node = citationNode('s1', 'forthcoming')
    const view = new View(node, {} as EditorView, () => 0)
    click(view.dom.querySelector('.pm-citation-menu-btn') as HTMLButtonElement)
    const item = view.dom.querySelector('.pm-citation-menu .ops-dropdown-item') as HTMLButtonElement
    expect(item.textContent).toBe('View in source')
    click(item)
    expect(called).toEqual(['s1', undefined])
  })

  it('toggles the menu closed on a second click of the trigger, and closes it on an outside click', () => {
    const sources = new Map([['s1', source({ pageCount: 3 })]])
    const View = createCitationView(sources, () => {})
    const node = citationNode('s1')
    const view = new View(node, {} as EditorView, () => 0)
    document.body.appendChild(view.dom)
    const trigger = view.dom.querySelector('.pm-citation-menu-btn') as HTMLButtonElement

    click(trigger)
    expect(view.dom.querySelector('.pm-citation-menu')).not.toBeNull()
    click(trigger)
    expect(view.dom.querySelector('.pm-citation-menu')).toBeNull()

    click(trigger)
    expect(view.dom.querySelector('.pm-citation-menu')).not.toBeNull()
    document.body.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }))
    expect(view.dom.querySelector('.pm-citation-menu')).toBeNull()

    view.dom.remove()
  })
})
