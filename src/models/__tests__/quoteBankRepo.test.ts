/** `listQuotesForSource` — a single source's own saved quotes, in page
 * order, feeding the source detail dialog's Quotes tab and its own
 * span-highlighting in the PDF/text viewers. */
import { beforeEach, describe, expect, it } from 'vitest'
import {
  addMarginAnnotation,
  addQuoteToBank,
  deleteQuoteFromBank,
  getQuoteBankEntry,
  listMarginAnnotationsForSource,
  listQuoteBank,
  listQuoteBankEntriesForSource,
  listQuotesForSource,
  updateQuoteAnnotation,
  updateQuotePage,
} from '../quoteBankRepo'

interface FakeStorageModule {
  createFakeBackend(): unknown
  __setActiveBackend(b: unknown): void
}

beforeEach(async () => {
  const storageMod = (await import('../../storage')) as unknown as FakeStorageModule
  storageMod.__setActiveBackend(storageMod.createFakeBackend())
})

describe('listQuotesForSource', () => {
  it('only returns quotes for the given source, sorted by page', async () => {
    await addQuoteToBank('source-a', 5, 'late quote', '')
    await addQuoteToBank('source-a', 2, 'early quote', '')
    await addQuoteToBank('source-b', 1, 'other source', '')

    const quotes = await listQuotesForSource('source-a')
    expect(quotes.map((q) => q.quoteText)).toEqual(['early quote', 'late quote'])
  })

  it('excludes a deleted quote', async () => {
    const q = await addQuoteToBank('source-a', 1, 'to remove', '')
    await addQuoteToBank('source-a', 2, 'to keep', '')
    await deleteQuoteFromBank(q.id)

    const quotes = await listQuotesForSource('source-a')
    expect(quotes.map((e) => e.quoteText)).toEqual(['to keep'])
  })

  it('is empty for a source with no quotes', async () => {
    expect(await listQuotesForSource('nothing-here')).toEqual([])
  })

  it('excludes margin annotations on the same source', async () => {
    await addQuoteToBank('source-a', 1, 'a real quote', '')
    await addMarginAnnotation('source-a', 2, 'a note to self', '')

    const quotes = await listQuotesForSource('source-a')
    expect(quotes.map((q) => q.quoteText)).toEqual(['a real quote'])
  })
})

describe('listMarginAnnotationsForSource', () => {
  it('only returns annotations, sorted by page, excluding quotes on the same source', async () => {
    await addQuoteToBank('source-a', 1, 'a real quote', '')
    await addMarginAnnotation('source-a', 5, 'late note', '')
    await addMarginAnnotation('source-a', 2, 'early note', '')
    await addMarginAnnotation('source-b', 1, 'other source note', '')

    const annotations = await listMarginAnnotationsForSource('source-a')
    expect(annotations.map((a) => a.quoteText)).toEqual(['early note', 'late note'])
  })

  it('excludes a deleted annotation', async () => {
    const a = await addMarginAnnotation('source-a', 1, 'to remove', '')
    await addMarginAnnotation('source-a', 2, 'to keep', '')
    await deleteQuoteFromBank(a.id)

    const annotations = await listMarginAnnotationsForSource('source-a')
    expect(annotations.map((e) => e.quoteText)).toEqual(['to keep'])
  })
})

describe('listQuoteBankEntriesForSource', () => {
  it('returns both quotes and annotations for a source together, in page order', async () => {
    await addQuoteToBank('source-a', 3, 'a quote', '')
    await addMarginAnnotation('source-a', 1, 'a note', '')

    const entries = await listQuoteBankEntriesForSource('source-a')
    expect(entries.map((e) => ({ quoteText: e.quoteText, kind: e.kind }))).toEqual([
      { quoteText: 'a note', kind: 'annotation' },
      { quoteText: 'a quote', kind: 'quote' },
    ])
  })
})

describe('listQuoteBank (the global quote bank)', () => {
  it('excludes margin annotations entirely', async () => {
    await addQuoteToBank('source-a', 1, 'a real quote', '')
    await addMarginAnnotation('source-a', 2, 'a note to self', '')

    const bank = await listQuoteBank()
    expect(bank.map((e) => e.quoteText)).toEqual(['a real quote'])
  })

  it('treats an entry with no kind field at all (pre-migration data) as a quote', async () => {
    const { backend } = (await import('../../storage')) as unknown as { backend: { docs: { put: (c: string, d: unknown) => Promise<void> } } }
    await backend.docs.put('quotes', { id: 'legacy1', sourceId: 'source-a', page: 1, quoteText: 'legacy quote', annotation: '', createdAt: 1, updatedAt: 1 })

    const bank = await listQuoteBank()
    expect(bank.map((e) => e.quoteText)).toEqual(['legacy quote'])
  })
})

describe('addQuoteToBank / addMarginAnnotation', () => {
  it('tags each with the right kind', async () => {
    const quote = await addQuoteToBank('source-a', 1, 'a quote', '')
    const annotation = await addMarginAnnotation('source-a', 1, 'a note', '')
    expect(quote.kind).toBe('quote')
    expect(annotation.kind).toBe('annotation')
  })

  it('stores an optional pageEnd for a hand-typed page range', async () => {
    const quote = await addQuoteToBank('source-a', 42, 'a ranged quote', '', 45)
    expect(quote.page).toBe(42)
    expect(quote.pageEnd).toBe(45)
  })

  it('leaves pageEnd unset entirely when not given, rather than storing it as undefined', async () => {
    const quote = await addQuoteToBank('source-a', 1, 'a plain quote', '')
    expect('pageEnd' in quote).toBe(false)
  })
})

describe('updateQuotePage', () => {
  it('sets both page and pageEnd', async () => {
    const quote = await addQuoteToBank('source-a', 1, 'a quote', '')
    await updateQuotePage(quote, 42, 45)
    expect(quote.page).toBe(42)
    expect(quote.pageEnd).toBe(45)
  })

  it('clears a previously-set pageEnd when the caller omits it — correcting a ranged quote back down to a single page', async () => {
    const quote = await addQuoteToBank('source-a', 42, 'a ranged quote', '', 45)
    await updateQuotePage(quote, 50)
    expect(quote.page).toBe(50)
    expect('pageEnd' in quote).toBe(false)
  })
})

describe('updateQuoteAnnotation', () => {
  it('adds a note to a quote that was saved without one', async () => {
    const quote = await addQuoteToBank('source-a', 1, 'a quote', '')
    await updateQuoteAnnotation(quote, 'why this mattered')
    expect(quote.annotation).toBe('why this mattered')
  })

  it('edits an existing note', async () => {
    const quote = await addQuoteToBank('source-a', 1, 'a quote', 'the old note')
    await updateQuoteAnnotation(quote, 'the new note')
    expect(quote.annotation).toBe('the new note')
  })

  it('clears a note back to empty', async () => {
    const quote = await addQuoteToBank('source-a', 1, 'a quote', 'a note')
    await updateQuoteAnnotation(quote, '')
    expect(quote.annotation).toBe('')
  })

  it('works the same way on a margin annotation', async () => {
    const entry = await addMarginAnnotation('source-a', 1, 'a margin annotation', '')
    await updateQuoteAnnotation(entry, 'a note on the note')
    expect(entry.annotation).toBe('a note on the note')
  })

  it('persists the change — a fresh read of the same entry reflects it', async () => {
    const quote = await addQuoteToBank('source-a', 1, 'a quote', '')
    await updateQuoteAnnotation(quote, 'saved for real')
    const reread = await getQuoteBankEntry(quote.id)
    expect(reread?.annotation).toBe('saved for real')
  })

  it('bumps updatedAt', async () => {
    const quote = await addQuoteToBank('source-a', 1, 'a quote', '')
    const before = quote.updatedAt
    await new Promise((r) => setTimeout(r, 2))
    await updateQuoteAnnotation(quote, 'a note')
    expect(quote.updatedAt).toBeGreaterThan(before)
  })
})
