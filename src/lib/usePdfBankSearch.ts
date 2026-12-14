import { useEffect, useRef, useState } from 'preact/hooks'
import { buildSearchRegex } from './pdf'
// `&inline`, not just `?worker` — same reason `usePageSearch.ts` imports
// `searchWorker` this way: `vite-plugin-singlefile`'s `build:onefile` mode
// can't fold a separately-emitted worker chunk into the single HTML file it
// promises, but `&inline` bundles the worker and embeds it as a blob URL
// right inside the importing chunk instead.
import PdfBankSearchWorker from './pdfBankSearchWorker?worker&inline'
import type { PdfBankSearchWorkerRequest, PdfBankSearchWorkerResponse } from './pdfBankSearchWorker'
import { listSources } from '../models/sourcesRepo'
import type { Source } from '../models/types'

export interface PdfBankSearchHit {
  source: Source
  page: number
  snippet: string
}

export interface PdfBankSearchProgress {
  done: number
  total: number
}

export interface PdfBankSearchState {
  hits: PdfBankSearchHit[]
  searching: boolean
  progress: PdfBankSearchProgress | null
  searched: boolean
  run: (query: string) => void
  cancel: () => void
}

/**
 * Drives `pdfBankSearchWorker.ts` — see that file's own doc comment for why
 * the whole scan (not just the final regex match) runs off the main
 * thread. Mirrors `usePageSearch.ts`'s own worker lifecycle and stale-reply
 * handling: one worker for the hook's lifetime, every dispatched request
 * carries a `requestId` the worker echoes back, and a reply whose id isn't
 * the *latest* dispatched one is dropped — so retyping a query while an
 * older search is still mid-scan can't have that older one's results (or
 * even its own superseded progress ticks) land after the fact.
 *
 * Unlike `usePageSearch.ts`, a `done` reply here only carries source ids —
 * turning those into real `Source`s (for display: title, authors, year) is
 * a second, separate `listSources()` call, awaited here rather than inside
 * the worker, since `listSources()` already exists as a fast, DOM-free,
 * metadata-only read `models/sourcesRepo.ts` itself provides; duplicating
 * it inside the worker (which already avoids importing `sourcesRepo.ts` at
 * all — see that file's own doc comment) would just be the same migration
 * logic maintained twice for no benefit, since this part is already cheap.
 */
export function usePdfBankSearch(): PdfBankSearchState {
  const [hits, setHits] = useState<PdfBankSearchHit[]>([])
  const [searching, setSearching] = useState(false)
  const [progress, setProgress] = useState<PdfBankSearchProgress | null>(null)
  const [searched, setSearched] = useState(false)

  const workerRef = useRef<Worker | null>(null)
  const requestIdRef = useRef(0)

  useEffect(() => {
    const worker = new PdfBankSearchWorker()
    workerRef.current = worker
    worker.onmessage = (e: MessageEvent<PdfBankSearchWorkerResponse>) => {
      const data = e.data
      if (data.requestId !== requestIdRef.current) return // superseded — see doc comment above
      if (data.kind === 'progress') {
        setProgress({ done: data.done, total: data.total })
        return
      }
      const { requestId, hits: rawHits } = data
      listSources().then((sources) => {
        if (requestId !== requestIdRef.current) return // a newer search started while this awaited
        const bySourceId = new Map(sources.map((s) => [s.id, s]))
        setHits(
          rawHits.flatMap((h) => {
            const source = bySourceId.get(h.sourceId)
            return source ? [{ source, page: h.page, snippet: h.snippet }] : [] // dropped mid-search, say — just leave it out
          }),
        )
        setSearching(false)
        setProgress(null)
      })
    }
    return () => worker.terminate()
  }, [])

  function run(query: string) {
    const requestId = ++requestIdRef.current
    setSearched(true)
    if (!buildSearchRegex(query)) {
      // An empty/blank query has no matches by construction — answered
      // synchronously rather than round-tripping to the worker for it (same
      // shortcut `usePageSearch.ts` takes).
      setHits([])
      setSearching(false)
      setProgress(null)
      return
    }
    setSearching(true)
    setProgress(null)
    setHits([])
    const request: PdfBankSearchWorkerRequest = { kind: 'search', requestId, query }
    workerRef.current?.postMessage(request)
  }

  function cancel() {
    const requestId = ++requestIdRef.current // invalidates the in-flight search's own replies, including any already-posted but not yet read
    setSearching(false)
    setProgress(null)
    const request: PdfBankSearchWorkerRequest = { kind: 'cancel', requestId }
    workerRef.current?.postMessage(request)
  }

  return { hits, searching, progress, searched, run, cancel }
}
