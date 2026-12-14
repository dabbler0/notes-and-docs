import { useState } from 'preact/hooks'
import { usePdfBankSearch } from '../../lib/usePdfBankSearch'
import { displayTitle } from '../../lib/bibtex'
import { SourceWorkspace } from './SourceWorkspace'
import { Icon } from '../Icon'

function highlight(snippet: string, query: string) {
  const idx = snippet.toLowerCase().indexOf(query.toLowerCase())
  if (idx === -1) return snippet
  return (
    <>
      {snippet.slice(0, idx)}
      <mark>{snippet.slice(idx, idx + query.length)}</mark>
      {snippet.slice(idx + query.length)}
    </>
  )
}

export function PdfSearchView() {
  const [query, setQuery] = useState('')
  const [opened, setOpened] = useState<{ id: string; page: number } | null>(null)
  const { hits, searching, progress, searched, run, cancel } = usePdfBankSearch()

  function runSearch(e: Event) {
    e.preventDefault()
    run(query)
  }

  // A hit opens as its own full screen (see SourceWorkspace), straight to
  // the page it matched on — "back" returns to this same search's results,
  // not just closes a modal.
  if (opened) {
    return <SourceWorkspace sourceId={opened.id} initialPage={opened.page} onBack={() => setOpened(null)} onChanged={() => {}} />
  }

  return (
    <div className="page-pad">
      <div className="page-header">
        <h1>Search the PDF bank</h1>
      </div>
      <form onSubmit={runSearch} className="search-bar" style={{ maxWidth: 560, marginBottom: 12 }}>
        <Icon name="search" className="muted-icon" />
        <input autoFocus placeholder="Search for a quote or phrase across every stored PDF…" value={query} onInput={(e) => setQuery((e.target as HTMLInputElement).value)} />
        <button type="submit" className="btn btn-sm btn-primary" disabled={searching}>
          {searching ? 'Searching…' : 'Search'}
        </button>
      </form>

      {searching && (
        <div className="search-progress" style={{ maxWidth: 560, marginBottom: 24 }}>
          <div className="progress-bar">
            <div className="progress-bar-fill" style={{ width: progress ? `${(100 * progress.done) / Math.max(1, progress.total)}%` : '0%' }} />
          </div>
          <div className="progress-bar-label muted">
            {progress ? `Searched ${progress.done} of ${progress.total} sources…` : 'Starting…'}
            <button type="button" className="btn-link-muted" onClick={cancel}>
              Cancel
            </button>
          </div>
        </div>
      )}

      {!searching && searched && hits.length === 0 && <p className="empty-state">No matches for “{query}”.</p>}

      <div className="hit-list">
        {hits.map((h, i) => (
          <div className="hit-card" key={i} onClick={() => setOpened({ id: h.source.id, page: h.page })}>
            <div className="card-title">
              {displayTitle(h.source.bibtex)} <span className="chip">p. {h.page}</span>
            </div>
            <div className="snippet muted">{highlight(h.snippet, query)}</div>
          </div>
        ))}
      </div>
    </div>
  )
}
