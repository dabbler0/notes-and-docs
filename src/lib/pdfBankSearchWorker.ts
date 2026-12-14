/**
 * Runs "search every stored PDF" (`models/sourcesRepo.ts`'s own
 * `searchPdfBank`) off the main thread — see `usePdfBankSearch.ts`'s own
 * doc comment for why. Unlike `searchWorker.ts` (per-document search,
 * handed already-extracted plain text to scan), this worker does the
 * *whole* pipeline itself, source by source: for a PDF bank with many
 * sources, decompressing and text-extracting every one of them is the real
 * cost, not just the final regex scan — handing it already-extracted text
 * the way `searchWorker.ts` does would leave all of that blocking the main
 * thread exactly as before.
 *
 * Posts a `progress` message after each source finishes (so the UI can show
 * real "N of M" progress, not just a spinner) and a final `done` message
 * with every hit. `requestId` is echoed back on every message, same
 * stale-reply guard `searchWorker.ts` uses — and additionally checked
 * *inside* this worker's own loop, so a search superseded by a newer one
 * (the user retyped the query) actually stops scanning rather than running
 * to completion uselessly in the background.
 *
 * Talks to IndexedDB directly, with its own tiny, read-only re-implementation
 * of `storage/localBackend.ts`'s own `get`/`list` below — rather than
 * importing that module (or `models/sourcesRepo.ts`'s own `listSources`/
 * `getSourceContent`), which would also be fine for `indexedDB` access
 * itself (available in a worker's own global scope the same as a window's)
 * but drags in far more than that: `localBackend.ts` imports
 * `storage/migrationRegistry.ts` at module scope, which pulls in *every*
 * domain's migrations — including `essaysMigrations.ts`, which imports
 * `lib/pmSchema.ts` (ProseMirror's own schema) and `models/essaysRepo.ts`
 * (the whole essay model layer) — confirmed directly: wiring this worker
 * through `createLocalBackend()` grew the production bundle by roughly
 * 700KB, none of it anything a PDF-text search has to do with. Read-only
 * access needs none of that: migrations only matter for *writing* a
 * record back in a newer shape, and the one legacy shape this worker might
 * still see (`pageHtmlCompressed` not yet split out) is already handled
 * explicitly below (see `pageHtmlFor`) without needing the migration
 * machinery at all — the real, persisted migration still happens exactly
 * as before, the next time `listSources()`/`getSource()` runs on the main
 * thread. Schema version/store names are kept in exact sync with
 * `localBackend.ts`'s own constants by hand (both tiny and effectively
 * frozen — a real schema change would need a numbered migration there
 * regardless, which is exactly the signal to double check here too).
 *
 * `htmlToPlainTextForSearch`, not `textExtraction.ts`'s own
 * `htmlToPlainText`, turns each page's stored HTML back into plain text —
 * see that function's own doc comment for why a worker can't just reuse the
 * DOM-based original.
 */
import { gzipDecompress } from './compression'
import { findPdfBankMatches } from './pageSearchCore'
import { htmlToPlainTextForSearch } from './htmlToPlainTextForSearch'

const DB_NAME = 'marginal'
const DB_VERSION = 3
const STORE = 'docs'
const SOURCES_COLLECTION = 'sources'
const CONTENT_COLLECTION = 'sourceContent'

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION)
    // Only reached if this worker somehow runs before the main thread has
    // ever opened the database — in practice it always already has (the
    // Sources panel alone does, long before a search is possible) — but
    // creating the store here too means a search started on a genuinely
    // fresh profile fails closed (no matches) rather than throwing.
    req.onupgradeneeded = () => {
      const db = req.result
      if (!db.objectStoreNames.contains(STORE)) db.createObjectStore(STORE)
    }
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => reject(req.error)
  })
}

function key(collection: string, id: string): string {
  return `${collection}/${id}`
}

let dbPromise: Promise<IDBDatabase> | null = null
function db(): Promise<IDBDatabase> {
  if (!dbPromise) dbPromise = openDb()
  return dbPromise
}

async function rawGet<T>(collection: string, id: string): Promise<T | undefined> {
  const conn = await db()
  return new Promise((resolve, reject) => {
    const tx = conn.transaction(STORE, 'readonly')
    const req = tx.objectStore(STORE).get(key(collection, id))
    req.onsuccess = () => resolve(req.result as T | undefined)
    req.onerror = () => reject(req.error)
  })
}

async function rawList<T>(collection: string): Promise<T[]> {
  const conn = await db()
  return new Promise((resolve, reject) => {
    const tx = conn.transaction(STORE, 'readonly')
    const range = IDBKeyRange.bound(collection + '/', collection + '/￿')
    const req = tx.objectStore(STORE).openCursor(range)
    const out: T[] = []
    req.onsuccess = () => {
      const cursor = req.result
      if (cursor) {
        out.push(cursor.value as T)
        cursor.continue()
      } else {
        resolve(out)
      }
    }
    req.onerror = () => reject(req.error)
  })
}

// The handful of fields this worker actually reads off a `sources` record —
// see `models/sourcesRepo.ts`'s own `StoredSourceMeta`/`ensureSplit` for the
// real (much larger) shape and why `pageHtmlCompressed` can still show up
// here directly: a record that arrived via sync from a device running
// pre-split code, and hasn't yet been read (and so lazily migrated) by
// `listSources()`/`getSource()` on *this* device. This worker doesn't
// persist that fix the way `ensureSplit` does — it only needs to not miss
// that source's text for this one search, and the next ordinary
// `listSources()` call (the Sources panel, opened before a search ever
// normally would be) does the real, persisted migration regardless.
interface SearchableSourceMeta {
  id: string
  deleted?: boolean
  pageCount?: number
  pageHtmlCompressed?: Uint8Array
}

interface StoredSourceContent {
  id: string
  pageHtmlCompressed: Uint8Array
}

async function decompressPageHtml(bytes: Uint8Array): Promise<string[]> {
  return JSON.parse(await gzipDecompress(bytes))
}

async function pageHtmlFor(meta: SearchableSourceMeta): Promise<string[]> {
  if (meta.pageHtmlCompressed) return decompressPageHtml(meta.pageHtmlCompressed) // legacy, un-split record — see the interface's own doc comment
  const content = await rawGet<StoredSourceContent>(CONTENT_COLLECTION, meta.id)
  return content ? decompressPageHtml(content.pageHtmlCompressed) : []
}

export type PdfBankSearchWorkerRequest =
  | { kind: 'search'; requestId: number; query: string }
  // Invalidates any in-flight loop for an older `requestId` without doing
  // any work of its own — see `latestRequestId`'s own doc comment below.
  // `usePdfBankSearch.ts` uses this for an explicit "stop searching" rather
  // than just leaving an abandoned scan to run to completion unseen.
  | { kind: 'cancel'; requestId: number }

export interface PdfBankSearchWorkerHit {
  sourceId: string
  page: number
  snippet: string
}

export type PdfBankSearchWorkerResponse =
  | { requestId: number; kind: 'progress'; done: number; total: number }
  | { requestId: number; kind: 'done'; hits: PdfBankSearchWorkerHit[] }

function post(response: PdfBankSearchWorkerResponse) {
  ;(self as unknown as Worker).postMessage(response)
}

// The most recent request's own id — a message whose `requestId` doesn't
// match this any more has been superseded by a newer search dispatched
// before this one finished, and should stop (rather than keep scanning
// sources nobody's waiting on any more) and never post its own replies.
let latestRequestId = -1

self.onmessage = async (e: MessageEvent<PdfBankSearchWorkerRequest>) => {
  const msg = e.data
  latestRequestId = msg.requestId
  if (msg.kind === 'cancel') return
  const { requestId, query } = msg

  const metas = await rawList<SearchableSourceMeta>(SOURCES_COLLECTION)
  const searchable = metas.filter((m) => !m.deleted && ((m.pageCount ?? 0) > 0 || !!m.pageHtmlCompressed))

  const hits: PdfBankSearchWorkerHit[] = []
  for (let i = 0; i < searchable.length; i++) {
    if (requestId !== latestRequestId) return // superseded — see doc comment above
    const meta = searchable[i]
    const pageTexts = (await pageHtmlFor(meta)).map(htmlToPlainTextForSearch)
    for (const { page, snippet } of findPdfBankMatches(pageTexts, query)) {
      hits.push({ sourceId: meta.id, page, snippet })
    }
    if (requestId !== latestRequestId) return
    post({ requestId, kind: 'progress', done: i + 1, total: searchable.length })
  }
  post({ requestId, kind: 'done', hits })
}
