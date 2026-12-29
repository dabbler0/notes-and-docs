import { useEffect, useState } from 'preact/hooks'
import { listSources, matchesSourceQuery } from '../../models/sourcesRepo'
import { onSyncApplied } from '../../sync/syncEvents'
import { estimateFirebaseStorageBytes } from '../../sync/storageUsage'
import type { Source } from '../../models/types'
import { SourceCard } from './SourceCard'
import { AddSourceDialog } from './AddSourceDialog'
import { SourceWorkspace } from './SourceWorkspace'
import { StorageUsageBar } from './StorageUsageBar'
import { Icon } from '../Icon'

export function SourcesView({
  openRequest,
  onOpenRequestConsumed,
}: {
  /** Set by `App.tsx` when a citation chip's own "View in source" hover-menu action (`EssayWorkspace.tsx` → `pmNodeViews.ts`) asks to jump here from the Drafts tab — there's no router, so this is how that cross-tab navigation actually lands on the right source (and page, best-effort — see `parseNotePage`). */
  openRequest?: { sourceId: string; page?: number } | null
  /** Called once `openRequest` has been acted on, so `App.tsx` can clear it — otherwise switching away and back to this tab (or `openRequest`'s own identity not changing) would keep re-triggering the same jump. */
  onOpenRequestConsumed?: () => void
} = {}) {
  const [sources, setSources] = useState<Source[]>([])
  // Distinct from "sources is empty" — `listSources` decompresses every
  // source's own extracted text on the way out (see `sourcesRepo.ts`'s own
  // doc comment on `StoredSource`), which for a real-sized library is real,
  // measurable work, not instant. Without this, the very first render
  // (before that first `reload()` resolves) was indistinguishable from a
  // genuinely empty library, so a library that just hadn't loaded yet
  // flashed "No sources yet" — misleading, since the two look identical.
  const [loading, setLoading] = useState(true)
  const [query, setQuery] = useState('')
  const [adding, setAdding] = useState(false)
  const [openId, setOpenId] = useState<string | null>(null)
  const [openPage, setOpenPage] = useState<number | undefined>(undefined)
  // Kept separate from `loading`/`sources` — it covers every synced
  // collection, not just this tab's own list, and shouldn't block (or be
  // blocked by) the source list's own render just because it happens to
  // live at the top of this same tab.
  const [storageBytes, setStorageBytes] = useState<number | null>(null)

  async function reload() {
    setSources(await listSources())
    setLoading(false)
    estimateFirebaseStorageBytes().then(setStorageBytes)
  }

  useEffect(() => {
    reload()
    // See the matching note in EssaysView — a background sync writes
    // straight into IndexedDB, so this needs its own nudge to refetch.
    return onSyncApplied(reload)
  }, [])

  useEffect(() => {
    if (!openRequest) return
    setOpenId(openRequest.sourceId)
    setOpenPage(openRequest.page)
    onOpenRequestConsumed?.()
  }, [openRequest])

  // A source opens as its own full screen (see SourceWorkspace), the same
  // way EssayWorkspace replaces EssaysView's own list — not as a modal
  // layered on top of it.
  if (openId) {
    return <SourceWorkspace sourceId={openId} initialPage={openPage} onBack={() => setOpenId(null)} onChanged={reload} />
  }

  const filtered = sources.filter((s) => matchesSourceQuery(s, query))

  return (
    <div className="page-pad">
      <div className="page-header">
        <h1>Sources</h1>
        <div className="search-bar">
          <Icon name="search" className="muted-icon" />
          <input placeholder="Search by title, author, year, notes…" value={query} onInput={(e) => setQuery((e.target as HTMLInputElement).value)} />
        </div>
        <button className="btn btn-primary" onClick={() => setAdding(true)}>
          + Add source
        </button>
      </div>

      <StorageUsageBar bytes={storageBytes} />

      {loading ? (
        <p className="muted">Loading sources…</p>
      ) : filtered.length === 0 ? (
        <p className="empty-state">{sources.length === 0 ? 'No sources yet. Add a PDF or a BibTeX entry to get started.' : 'No sources match your search.'}</p>
      ) : (
        <div className="card-grid">
          {filtered.map((s) => (
            <SourceCard key={s.id} source={s} onClick={() => setOpenId(s.id)} />
          ))}
        </div>
      )}

      {adding && (
        <AddSourceDialog
          onClose={() => setAdding(false)}
          onCreated={() => {
            setAdding(false)
            reload()
          }}
        />
      )}
    </div>
  )
}
