/**
 * The whole sync pass, run manually ("Sync now") or on an interval while
 * the app is open (see SyncSettingsDialog / App.tsx). Local IndexedDB is
 * always the source of truth for what's on screen — sync only ever runs
 * *after* the normal local read/write path, reconciling this device's copy
 * with the account's Firestore copy, never the other way around:
 *
 *  - Identity comes from Google sign-in (see firebaseClient.ts) — the
 *    signed-in user's uid is the Firestore path segment
 *    (`accounts/{uid}/...`), gated by a security rule that only that same
 *    uid can read or write. The encryption key (account.ts) is a second,
 *    independent layer on top of that: Google identity decides who can
 *    even fetch the ciphertext, the key decides who can read it.
 *  - Before touching any real data, this checks the local key's
 *    fingerprint against the one recorded remotely (accountMeta.ts) — if
 *    they don't match, this device has *a* key but not *the* key for this
 *    account, and syncing would just write ciphertext nothing else can
 *    decrypt. Caught here with a clear error rather than silently
 *    corrupting things.
 *  - Push: any local doc whose `updatedAt` is newer than the last push
 *    watermark is a *candidate* to send — but is only actually written if
 *    the remote copy isn't already newer (one extra read per candidate;
 *    see the comment at the push loop itself for why this check exists:
 *    without it, "dirty since I last pushed" alone is not the same
 *    guarantee as "newer than what's already there"). Written fields are
 *    encrypted first — see SENSITIVE_FIELDS — to `accounts/{uid}/{collection}/{id}`.
 *  - Pull: any remote doc whose `updatedAt` is newer than the last pull
 *    watermark is decrypted and applied locally *if* it's newer than
 *    whatever's already there — last-write-wins, by `updatedAt` — via
 *    `backend.docs.put` directly rather than the essaysRepo/sourcesRepo
 *    wrapper functions, since those stamp a fresh `updatedAt` on every
 *    call, which would turn "apply a remote change" into "make a newer
 *    local change" and defeat the timestamp comparison entirely.
 *  - PDFs sync through Firestore too, not Cloud Storage — see the blob
 *    section below for why and how. A local blob not yet known to have
 *    been pushed gets encrypted and uploaded once (blob ids are never
 *    reused for a different file, so simple "pushed already?" membership
 *    is enough — no timestamp comparison needed); a blob referenced by a
 *    synced Source but missing locally gets downloaded and decrypted.
 *  - A document's own encrypted payload (`_enc`) can independently run
 *    past what fits in one Firestore field too — a source's compressed
 *    page text, not just a PDF's own bytes — and gets the same chunking
 *    treatment when it does; see `encodeForRemote`'s own doc comment for
 *    why and how.
 *  - Concurrent calls into this module (a "Sync now" click landing mid-tick
 *    of the 30-second auto-sync loop, say) share one in-flight pass rather
 *    than running two overlapping ones — see `inFlightPass` below. Without
 *    that, two passes reading the same starting cursors would each
 *    redundantly re-check every doc, and whichever finishes last would
 *    overwrite the other's cursor update; sharing one pass makes that a
 *    non-issue rather than a rare-and-hard-to-reproduce one.
 *  - Before any of the above, an account whose remote data isn't yet fully
 *    through `remoteMigrationRegistry.ts`'s chain of versioned migrations
 *    (the Firestore counterpart to local storage's own `storage/
 *    migrations.ts`) gets brought up to date first — so the push/pull
 *    loops themselves never have to know or care about any shape a
 *    document might have been in historically, only the current one.
 *
 *  - A blob a device deletes locally for good (a source removed, a PDF
 *    replaced or detached — see `storage/pendingBlobDeletions.ts`) gets its
 *    remote copy (manifest + chunk docs) deleted on this device's own next
 *    sync pass too, via a small locally-tracked to-do list rather than a
 *    full remote scan every time. `sweepOrphanedRemoteBlobs` below is the
 *    on-demand, full-reconciliation counterpart (the "Sweep orphaned PDFs"
 *    button in Sync settings) — it diffs *every* remote blob id against
 *    every local source's own `pdfBlobId` and deletes whatever matches
 *    nothing, for the cases the per-deletion tracking doesn't catch (most
 *    notably a 'replace'-mode backup restore, which bypasses it on purpose
 *    — see that function's own doc comment).
 *
 * What this deliberately does *not* do (documented in README rather than
 * built): realtime listeners (this polls on an interval / on demand
 * instead), true atomic compare-and-swap on push (the extra read before
 * writing narrows the last-push-wins race described above to a much
 * smaller window — two devices would need to push the *same* doc within
 * moments of each other to still collide — but doesn't eliminate it the
 * way a Firestore transaction would), or garbage collection of a
 * document's own now-unused `encChunks` once its encrypted payload next
 * shrinks back under the inline-field limit (the same *kind* of orphan
 * problem a deleted source's blob used to have — see above — but still
 * unaddressed for this smaller case).
 */
import { collection, deleteDoc, doc, getDoc, getDocs, query, setDoc, where, writeBatch, type DocumentData, type Firestore, type QuerySnapshot } from 'firebase/firestore'
import { currentUser, firestoreDb } from './firebaseClient'
import { getLocalKey } from './account'
import { getAccountMeta, setAccountMeta } from './accountMeta'
import { SYNCED_COLLECTIONS, type SyncedCollection } from './collections'
import { remoteMigrations } from './remoteMigrationRegistry'
import { runMigrations } from '../storage/migrations'
import type { DocStore } from '../storage/types'
import { b64ToBuf, bufToB64, decryptBytes, decryptJson, encryptBytes, encryptJson, type EncryptedField } from '../lib/crypto'
import { backend } from '../storage'
import { clearPendingBlobDeletions, loadPendingBlobDeletions } from '../storage/pendingBlobDeletions'
import { notifySyncApplied } from './syncEvents'
import type { Essay, Slideshow, Source } from '../models/types'
import { findCorruptedEssayHistories, resetEssayHistory } from '../models/essayHistoryRepair'
import { commitPmEssay, commitSlideshow } from '../models/essayHistoryRepo'
import { mergeEssayContent, deepEqual, type EssayMergeSnapshot } from '../lib/essayMerge'
import { addToGraveyard } from '../models/graveyardRepo'
import { essaySchema, essayDocFromJSON } from '../lib/pmSchema'
import { Fragment, DOMSerializer } from 'prosemirror-model'

// How long a single Firestore round trip gets before this gives up on it —
// long enough that a genuinely slow connection still succeeds, short enough
// that a request stuck behind a bad mobile network or a backgrounded tab's
// throttled timers turns into a clear, actionable error within a reasonable
// wait instead of a sync pass that just silently stops moving forever with
// no way to tell "still working" from "will never finish." See
// `firestoreDb()`'s own doc comment for the more direct mobile-specific fix
// this is deliberately paired with (long-polling auto-detection) — this
// timeout is the backstop for whatever that doesn't catch, not a substitute
// for it.
const NETWORK_TIMEOUT_MS = 25_000

/** Races `promise` against a timer, rejecting with a message that names what
 * was actually being waited on — `err instanceof Error` still holds, so this
 * is indistinguishable from a real Firestore error everywhere it's caught. */
function withTimeout<T>(promise: Promise<T>, what: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Timed out waiting for ${what} — check your connection and try again.`)), NETWORK_TIMEOUT_MS)
    promise.then(
      (v) => {
        clearTimeout(timer)
        resolve(v)
      },
      (e) => {
        clearTimeout(timer)
        reject(e)
      },
    )
  })
}

/**
 * Which fields of each collection's docs are the sensitive payload that
 * gets encrypted, vs. left as plaintext metadata. The policy (see
 * `CURRENT_REMOTE_SCHEMA_VERSION`'s own doc comment in `collections.ts`
 * for the full version history): every user-editable field is encrypted;
 * the only things left as plaintext metadata are system-generated
 * ids/references and the system-stamped createdAt/updatedAt/deleted
 * fields — never something a user typed. `updatedAt` in particular *has*
 * to stay plaintext no matter what: Firestore needs to filter/sort on it
 * server-side for incremental sync's own `where('updatedAt', '>', cursor)`
 * queries to work at all.
 *
 * `sourceContent.pageHtmlCompressed` is a source's own extracted page
 * text — `sources.pageHtmlCompressed`/`pageHtml`/`pageTexts` were the
 * same field, same sensitivity, under three successively older on-disk
 * shapes (see `sourcesRepo.ts`'s own doc comment on `StoredSourceMeta`,
 * and `models/sourcesMigrations.ts`), the most recent of which moved it
 * off the `sources` record entirely into this separate collection —
 * nothing about *which* data is sensitive changed across any of this, so
 * none of it needed its own dedicated encryption-policy bump (version 2,
 * `remoteMigrationRegistry.ts`) the way an actual change to *which* fields
 * get encrypted would — it got its own schema-version bump (versions 3-5)
 * instead, for the shape change itself. `encryptJson`/`decryptJson`
 * (`lib/crypto.ts`) already know how to carry a `Uint8Array` value through
 * JSON untouched, so this field needs no special handling here beyond its
 * name — compression happens below this module entirely, in
 * `sourcesRepo.ts`, before a doc ever reaches here to be encrypted, which
 * is also why the *encrypted* payload ends up smaller too, not just what's
 * stored locally.
 *
 * `sources.pageHtmlCompressed`/`pageHtml`/`pageTexts` stay listed here
 * too, even though nothing ever *writes* those field names onto a
 * `sources` record anymore — this module reads a source's raw stored
 * shape straight off `backend.docs.list`, bypassing `sourcesRepo.ts`'s own
 * read path (`listSources`/`getSource`), which is the only place that
 * actually migrates/splits an old shape into the current one (local data
 * is always already past that by the time any read happens — see
 * `storage/migrations.ts` — but a doc arriving mid-pass via this very
 * sync pass's own pull loop, from a remote account not yet through
 * `remoteMigrationRegistry.ts`'s own migrations, is a narrower but real
 * version of the same risk). Dropping these names from this list the
 * moment each field was renamed/moved would push that doc's
 * still-unmigrated, still-sensitive page content as *plaintext* metadata
 * instead of encrypting it.
 */
const SENSITIVE_FIELDS: Record<SyncedCollection, string[]> = {
  // `comments` stays listed even though nothing writes it onto an `Essay`
  // any more (comments live inside `doc` now — `pmSchema.ts`'s own
  // `comment_thread` node) — same reasoning as `sources.pageHtmlCompressed`
  // above: a remote account not yet through this migration could still
  // have a doc carrying that field, and dropping its name here the moment
  // it stopped being written would push that still-sensitive data as
  // plaintext metadata instead of encrypting it.
  essays: ['title', 'authorNote', 'doc', 'comments'],
  nodes: ['title', 'draftContent', 'versions', 'footnotes'],
  sources: ['bibtex', 'comment', 'pdfFileName', 'pageHtmlCompressed', 'pageHtml', 'pageTexts'],
  sourceContent: ['pageHtmlCompressed'],
  essayHistory: ['patch', 'label'],
  projects: ['title'],
  quotes: ['quoteText', 'annotation', 'page'],
  graveyard: ['html', 'nodeTitle'],
  bookmarks: ['label', 'page'],
  todos: ['text', 'deferredUntil'],
  slideshows: ['title', 'authorNote', 'doc'],
}

const CURSORS_KEY = 'marginal.sync.cursors.v1'
const PUSHED_BLOBS_KEY = 'marginal.sync.pushedBlobs.v1'

interface Cursors {
  pushedAt: number
  pulledAt: number
}

function loadCursors(): Cursors {
  try {
    const raw = localStorage.getItem(CURSORS_KEY)
    if (raw) return JSON.parse(raw)
  } catch (err) {
    // Safe either way — falling back to a full resync below can't lose
    // data, just costs a wider re-check — but still logged rather than
    // silently resetting with no trace, on the chance this is a symptom
    // of something worth noticing (every other sync-state reset in this
    // module logs the same way).
    console.warn('Sync: stored cursors were corrupt — resyncing from scratch', err)
  }
  return { pushedAt: 0, pulledAt: 0 }
}

function saveCursors(c: Cursors) {
  localStorage.setItem(CURSORS_KEY, JSON.stringify(c))
}

function loadPushedBlobIds(): Set<string> {
  try {
    const raw = localStorage.getItem(PUSHED_BLOBS_KEY)
    if (raw) return new Set(JSON.parse(raw))
  } catch (err) {
    // Safe either way (just means a handful of already-pushed PDFs get
    // redundantly re-uploaded once, harmlessly) — logged for the same
    // reason `loadCursors`' own identical fallback is, just above.
    console.warn('Sync: stored pushed-blob-ids were corrupt — treating as empty', err)
  }
  return new Set()
}

function savePushedBlobIds(ids: Set<string>) {
  localStorage.setItem(PUSHED_BLOBS_KEY, JSON.stringify([...ids]))
}

/**
 * Resets this device's notion of "what's already been synced," so the next
 * pass re-pushes every local doc and re-pulls every remote one from
 * scratch, regardless of either cursor. Two callers:
 *  - After resetting an account (accountMeta.ts's wipeRemoteAccountData),
 *    since the remote copy is gone and everything needs re-uploading under
 *    the new key.
 *  - The "Force a full resync" button in Sync settings, for the case where
 *    this device's `pulledAt` cursor has already advanced past the
 *    `updatedAt` on something it never actually saw — e.g. another device
 *    restored an old local backup (which deliberately preserves each
 *    record's original `updatedAt` rather than bumping it to "now," so a
 *    merge-mode restore can't clobber newer local work with older backup
 *    content) and pushed it; this device's own last-pull timestamp can
 *    already be newer than that, so the normal incremental `where
 *    ('updatedAt' > cursors.pulledAt)` pull silently excludes it forever.
 *    Re-pulling everything sidesteps the stale cursor; it's safe (nothing
 *    already up to date locally is overwritten, since the per-doc
 *    last-write-wins check in the pull loop still applies) but costs a
 *    full read of every remote doc instead of just what changed.
 */
export function resetSyncState(): void {
  localStorage.removeItem(CURSORS_KEY)
  localStorage.removeItem(PUSHED_BLOBS_KEY)
}

/**
 * The escape hatch for when push itself is what's broken — a local doc
 * that can't be pushed (too large, or whatever else keeps producing one of
 * `pushErrors` above every single pass) used to block not just its own
 * collection's push but the pull and PDF-download phases after it too
 * (fixed above — a push failure no longer aborts the rest of the pass), but
 * even with that fix, a doc that genuinely never succeeds still sits there
 * failing pointlessly on every pass, and *this* device's own edits to it
 * can never reach any other device. Sometimes the only way forward is to
 * give up on this device's local edits to a whole collection and just take
 * whatever's already on the server instead.
 *
 * Does two things, matching the two reasons a doc would otherwise keep
 * coming back as "dirty" or "already up to date, nothing to pull": every
 * local doc in `collections` has its `updatedAt` reset to 0, so it no
 * longer looks dirty to the push loop's own `listSince(cursors.pushedAt)`
 * query and is never attempted again — the edit is gone from this device's
 * sync state, not just skipped once; and the pull cursor is reset to 0
 * (same as `resetSyncState`'s own pull side, but global rather than
 * per-collection, since Firestore has nothing finer than this to reset),
 * so the very next pass re-pulls every remote doc from scratch and applies
 * it over the now-undirtied local copy regardless of this device's last
 * pull watermark. A local doc with no remote counterpart at all (never
 * successfully synced from here or anywhere else) simply stays as is with
 * nothing to overwrite it — there's no "discarding" to do for something
 * the server never had in the first place, it just quietly stops being
 * retried.
 *
 * Deliberately bypasses the essaysRepo/sourcesRepo wrapper functions in
 * favor of writing straight through `backend.docs`, the same way the pull
 * loop above does and for the same reason: those wrappers stamp a fresh
 * `updatedAt` on every call, which is exactly the field this needs to
 * force down to 0, not bump to "now."
 */
export async function discardLocalChanges(collections: SyncedCollection[]): Promise<void> {
  for (const col of collections) {
    const docs = await backend.docs.list<LocalDoc>(col)
    for (const d of docs) {
      if ((d.updatedAt ?? 0) === 0) continue
      await backend.docs.put(col, { ...d, updatedAt: 0 })
    }
  }
  const cursors = loadCursors()
  saveCursors({ ...cursors, pulledAt: 0 })
}

export interface SyncCounts {
  essays: number
  nodes: number
  sources: number
  sourceContent: number
  essayHistory: number
  projects: number
  quotes: number
  graveyard: number
  bookmarks: number
  todos: number
  slideshows: number
  blobs: number
}

export interface SyncResult {
  pushed: SyncCounts
  pulled: SyncCounts
  /** Remote blobs (manifest + chunk docs) deleted this pass because this
   * device had already deleted them locally — see
   * `storage/pendingBlobDeletions.ts`. Not part of `SyncCounts`/`pushed` —
   * it's neither an upload nor a per-collection document count. */
  deletedBlobs: number
}

interface LocalDoc {
  id: string
  updatedAt?: number
  [key: string]: unknown
}

// A single Firestore field/document caps out around 1,048,487 bytes.
// 700,000 base64 characters (≈700,000 bytes, since base64 is ASCII) leaves
// generous headroom under that for field-name/document overhead — shared
// by both the PDF-blob chunking below and `_enc`'s own chunking right
// below it, since both are exactly the same problem: a base64 string that
// might not fit in one field.
const FIRESTORE_STRING_CHUNK_SIZE = 700_000

// A single WriteBatch caps out at 500 operations, hard-rejected past that
// — chunk-count math (a many-page, image-heavy PDF under the experimental
// layout extractor easily runs past a hundred 700,000-character chunks)
// means this can actually get hit, not just a defensive nicety.
const MAX_BATCH_WRITES = 500

// How many ~700,000-character chunks (see FIRESTORE_STRING_CHUNK_SIZE) a
// `writeChunkedDocs` batch starts out trying to commit as one atomic write.
// This is *not* sized against Firestore's 500-operation batch ceiling above
// (that's a correctness limit — go past it and the SDK rejects the batch
// outright); it's sized for how much data one commit can move in a single
// request. 6 chunks is ~4.2MB — comfortably fine, and fast (few round
// trips), on an ordinary connection. A connection too poor to complete that
// within `NETWORK_TIMEOUT_MS` doesn't just fail outright, though — see
// `commitChunkSlice`'s own doc comment for the backoff this is paired with,
// which re-tries a failed batch at progressively smaller sizes instead of
// either grinding *every* connection down to a small, many-round-trip size
// up front, or giving up the first time a large batch times out. A real
// "Timed out waiting for a batch of writes" failure on mobile, pushing a
// source with a large layout-extracted (image-embedding) PDF payload, is
// exactly the case this backoff exists for.
const CHUNK_COMMIT_BATCH_SIZE = 6

// The floor the backoff in `commitChunkSlice` stops splitting at — a single
// chunk (~700,000 characters) can't usefully be split any smaller, so a
// batch already down to one gets a few in-place retries (see
// `CHUNK_COMMIT_MIN_SIZE_RETRIES`) instead of splitting further.
const CHUNK_COMMIT_MIN_BATCH_SIZE = 1

// How many additional times a single chunk (the smallest possible batch,
// see `CHUNK_COMMIT_MIN_BATCH_SIZE`) gets retried in place before
// `commitChunkSlice` finally gives up on it, pausing `CHUNK_COMMIT_RETRY_DELAY_MS`
// between attempts to let whatever caused a transient hiccup (a momentary
// signal drop, a carrier network hand-off) pass. A connection that's
// actually offline still fails all the way through these and reports
// normally.
const CHUNK_COMMIT_MIN_SIZE_RETRIES = 2
const CHUNK_COMMIT_RETRY_DELAY_MS = 2_000

/**
 * Commits `entries[start, end)` as one `WriteBatch`. On failure, the
 * response depends on whether this slice can still be split: anything
 * bigger than one chunk backs off by splitting in half and committing each
 * half independently (recursively — a half that fails splits again) rather
 * than blindly retrying the same oversized batch that just failed, on the
 * theory that *size* close to the connection's limit, not bad luck, is the
 * likeliest reason a large batch didn't make it — few mobile hiccups are
 * so brief that the exact same multi-megabyte request would have succeeded
 * a moment later, but a smaller one very often does. Already-successful
 * siblings are never retried, so a batch of, say, 6 that fails only costs
 * extra round trips for figuring out how small this *particular* connection
 * needs them, not for the data that already went through fine. Once split
 * all the way down to a single chunk with nowhere smaller left to go, a
 * handful of in-place retries (`CHUNK_COMMIT_MIN_SIZE_RETRIES`) is the
 * actual backstop for a genuine transient failure, before finally
 * surfacing the error. `start`/`end` are only ever used for progress/error
 * labeling — recursion always sees a sub-range of the same original
 * `entries`, so every chunk still gets written exactly once regardless of
 * how many times its own slice gets split.
 */
async function commitChunkSlice(
  db: Firestore,
  entries: { ref: ReturnType<typeof doc>; data: Record<string, unknown> }[],
  start: number,
  end: number,
  total: number,
  onProgress?: (done: number, total: number) => void,
): Promise<void> {
  const slice = entries.slice(start, end)
  const label = slice.length === 1 ? `chunk ${start + 1} of ${total}` : `chunks ${start + 1}-${end} of ${total}`
  const commitOnce = (attemptLabel: string) => {
    const batch = writeBatch(db)
    for (const { ref, data } of slice) batch.set(ref, data)
    return withTimeout(batch.commit(), attemptLabel)
  }
  try {
    await commitOnce(label)
  } catch (err) {
    if (slice.length > CHUNK_COMMIT_MIN_BATCH_SIZE) {
      const mid = start + Math.ceil(slice.length / 2)
      await commitChunkSlice(db, entries, start, mid, total, onProgress)
      await commitChunkSlice(db, entries, mid, end, total, onProgress)
      return
    }
    let lastErr = err
    for (let attempt = 1; attempt <= CHUNK_COMMIT_MIN_SIZE_RETRIES; attempt++) {
      await new Promise((resolve) => setTimeout(resolve, CHUNK_COMMIT_RETRY_DELAY_MS))
      try {
        await commitOnce(`${label} (retry ${attempt})`)
        lastErr = null
        break
      } catch (retryErr) {
        lastErr = retryErr
      }
    }
    if (lastErr) throw lastErr
  }
  onProgress?.(end, total)
}

/**
 * Writes every `{ref, data}` pair as a sequence of `WriteBatch`s (at most
 * `CHUNK_COMMIT_BATCH_SIZE` operations each to start, backing off to
 * smaller ones on failure — see `commitChunkSlice`'s own doc comment)
 * rather than as one giant `Promise.all` of independent `setDoc()` calls —
 * confirmed directly as the cause of a real "Write stream exhausted maximum
 * allowed queued writes" error: that's the Firestore client SDK's own
 * flow-control limit on how many mutations can be in flight on one write
 * stream at once, not a Spark (free) plan quota (those are daily read/write
 * *counts*, and fail with a distinctly different, quota-specific error) —
 * genuinely a matter of how this code paces its own writes, not a plan
 * limitation. Firing `N` chunk writes via `Promise.all` sends all `N` as
 * independent mutations at once; batching a handful at a time into one
 * atomic commit each, awaited in sequence, both respects the SDK's
 * flow-control and keeps each individual network operation small enough to
 * actually finish on a slow connection. `onProgress` fires after each
 * top-level batch's own range finishes committing (however many smaller
 * pieces it actually took to get there), so a caller pushing a large
 * multi-chunk payload can show real movement instead of one static message
 * for however long the whole multi-megabyte transfer takes.
 */
export async function writeChunkedDocs(
  db: Firestore,
  entries: { ref: ReturnType<typeof doc>; data: Record<string, unknown> }[],
  onProgress?: (done: number, total: number) => void,
): Promise<void> {
  const batchSize = Math.min(CHUNK_COMMIT_BATCH_SIZE, MAX_BATCH_WRITES)
  for (let i = 0; i < entries.length; i += batchSize) {
    await commitChunkSlice(db, entries, i, Math.min(i + batchSize, entries.length), entries.length, onProgress)
  }
}

/**
 * Deletes every doc in `refs` as a sequence of `WriteBatch`es of at most
 * `MAX_BATCH_WRITES` each — the delete counterpart to `writeChunkedDocs`,
 * but simpler: a delete carries no payload of its own to worry about
 * outgrowing one request (`CHUNK_COMMIT_BATCH_SIZE`'s whole reason for
 * being conservative), so the only real limit here is Firestore's hard
 * per-batch operation cap.
 */
async function deleteDocsBatched(db: Firestore, refs: ReturnType<typeof doc>[], label: string): Promise<void> {
  for (let i = 0; i < refs.length; i += MAX_BATCH_WRITES) {
    const slice = refs.slice(i, i + MAX_BATCH_WRITES)
    const batch = writeBatch(db)
    for (const ref of slice) batch.delete(ref)
    await withTimeout(batch.commit(), `${label} (${i + 1}-${Math.min(i + MAX_BATCH_WRITES, refs.length)} of ${refs.length})`)
  }
}

/**
 * Deletes one PDF blob's remote copy — its manifest doc and every one of
 * its `chunks` subdocuments (see the "PDF blobs, chunked" section below for
 * the shape) — or does nothing if there's no manifest there at all (a blob
 * id that was deleted locally before it was ever successfully pushed, or
 * one this function already deleted on an earlier, partially-failed pass).
 * Shared by the regular sync pass's own per-deletion cleanup and
 * `sweepOrphanedRemoteBlobs`'s full reconciliation.
 */
async function deleteRemoteBlob(db: Firestore, uid: string, blobId: string): Promise<void> {
  const blobDocRef = doc(db, 'accounts', uid, 'blobs', blobId)
  const manifestSnap = await withTimeout(getDoc(blobDocRef), `blob ${blobId}'s manifest (checking before delete)`)
  if (!manifestSnap.exists()) return
  const { totalChunks } = manifestSnap.data() as { totalChunks: number }
  const refs = [blobDocRef, ...Array.from({ length: totalChunks }, (_, i) => doc(blobDocRef, 'chunks', String(i)))]
  await deleteDocsBatched(db, refs, `deleting blob ${blobId} (${totalChunks} chunks)`)
}

function splitIntoChunks(s: string, size: number): string[] {
  const chunks: string[] = []
  for (let i = 0; i < s.length; i += size) chunks.push(s.slice(i, i + size))
  return chunks.length > 0 ? chunks : ['']
}

/** A shallow, content-free structural description of `value` — its
 * constructor name and shape (length/byte count/own keys), never the
 * actual data — safe to log to the console even for a field the user
 * typed real content into. Flags anything that isn't a plain object,
 * array, or primitive (a `Map`, a `Date`, a class instance, ...) — real
 * Firestore rejects those outright, and a *bug* that put one where a
 * plain object was expected (rather than something this app's own code
 * ever intentionally constructs) is exactly the kind of thing this exists
 * to surface. */
export function describeValue(value: unknown, depth = 0): string {
  if (value === undefined) return 'undefined'
  if (value === null) return 'null'
  if (typeof value === 'string') return `string(${value.length} chars)`
  if (typeof value === 'number' || typeof value === 'boolean') return typeof value
  if (Object.prototype.toString.call(value) === '[object Uint8Array]') return `Uint8Array(${(value as Uint8Array).byteLength} bytes)`
  if (Array.isArray(value)) {
    if (depth >= 2) return `Array(${value.length})`
    return `Array(${value.length})[${value.map((v) => describeValue(v, depth + 1)).join(', ')}]`
  }
  if (typeof value === 'object') {
    const proto = Object.getPrototypeOf(value)
    const isPlain = proto === Object.prototype || proto === null
    const entries = Object.entries(value as Record<string, unknown>)
    const shape = depth >= 2 ? `{${entries.length} keys}` : `{${entries.map(([k, v]) => `${k}: ${describeValue(v, depth + 1)}`).join(', ')}}`
    return isPlain ? shape : `${value.constructor?.name ?? 'non-plain object'} ${shape} — NOT A PLAIN OBJECT`
  }
  return `${typeof value} (unexpected type!)`
}

/** Pulls out whatever's most human-identifying for a collection's own
 * document shape (a source's title, an essay/node's own title, ...) plus a
 * per-field structural report — see `describeValue`. `identify` is
 * `undefined` when nothing usable is found (an untitled/blank document),
 * not an error. */
export function describeLocalDoc(collectionName: SyncedCollection, localDoc: LocalDoc): { identify?: string; fields: Record<string, string> } {
  const fields: Record<string, string> = {}
  for (const [k, v] of Object.entries(localDoc)) fields[k] = describeValue(v)

  let identify: string | undefined
  if (collectionName === 'sources') {
    const bibtex = localDoc.bibtex as { fields?: Record<string, string> } | undefined
    identify = bibtex?.fields?.title || (localDoc.pdfFileName as string) || (localDoc.comment as string)?.slice(0, 60)
  } else if (collectionName === 'essays' || collectionName === 'nodes') {
    identify = localDoc.title as string
  } else if (collectionName === 'quotes') {
    identify = (localDoc.quoteText as string)?.slice(0, 60)
  } else if (collectionName === 'graveyard') {
    identify = localDoc.nodeTitle as string
  } else if (collectionName === 'bookmarks') {
    identify = (localDoc.label as string) || undefined
  } else if (collectionName === 'todos') {
    identify = (localDoc.text as string)?.slice(0, 60)
  } else if (collectionName === 'slideshows') {
    identify = localDoc.title as string
  }
  return { identify: identify || undefined, fields }
}

/**
 * `_enc.data` is the base64 ciphertext of a document's entire sensitive
 * payload as one JSON blob — for most documents (a title, some prose, a
 * short comment) that's a few KB at most, comfortably inside a single
 * Firestore field. A source's `pageHtmlCompressed` breaks that assumption:
 * it's already-gzipped bytes that can themselves run past a megabyte for a
 * long or heavily-illustrated PDF (layout extraction
 * embeds each figure as its own base64 PNG), and by the time that's
 * base64-tagged for JSON (`jsonReplacer` in `lib/crypto.ts`) *and then*
 * the resulting ciphertext is base64-encoded again for storage, it's
 * roughly 1.8x its own already-compressed size — comfortably past
 * Firestore's ~1,048,487-byte single-field cap on its own, well before
 * anything else on the document even counts. Confirmed directly: a real
 * account hit exactly this (`Property _enc contains an invalid nested
 * entity`, Firestore's rejection for an oversized nested field value) on
 * a source whose compressed page text alone was already 1.1MB.
 *
 * The fix is the same one already used for PDF blobs (see the section
 * below): when the encrypted payload is too big for one field, its base64
 * `data` moves out into a `encChunks` subcollection under the document
 * (each chunk a small doc of its own, same shape a blob's `chunks`
 * subcollection uses), and the field left on the document itself becomes
 * a small pointer — `{iv, chunked: true, totalChunks}` — rather than the
 * ciphertext directly. A document whose payload fits in one field (the
 * overwhelming majority) is completely unaffected — this only ever
 * activates once `data` is actually too large to store inline.
 */
interface ChunkedEncPointer {
  iv: string
  chunked: true
  totalChunks: number
}

function isChunkedEncPointer(value: unknown): value is ChunkedEncPointer {
  return !!value && typeof value === 'object' && (value as ChunkedEncPointer).chunked === true
}

async function encodeForRemote(
  collectionName: SyncedCollection,
  localDoc: LocalDoc,
  cryptoKey: CryptoKey,
  db: Firestore,
  docRef: ReturnType<typeof doc>,
  onChunkProgress?: (done: number, total: number) => void,
): Promise<Record<string, unknown>> {
  const sensitiveFields = SENSITIVE_FIELDS[collectionName]
  const metadata: Record<string, unknown> = {}
  const payload: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(localDoc)) {
    if (sensitiveFields.includes(k)) {
      // `payload` is only ever read back out via `JSON.stringify` (inside
      // `encryptJson`), which already silently drops an `undefined`-valued
      // object property on its own — nothing to do here for this branch.
      payload[k] = v
      continue
    }
    // An optional field an app-level type allows to be `undefined` (e.g.
    // `Source.pdfBlobId` once a PDF is removed — `removeSourcePdf` sets it
    // to `undefined` rather than deleting the key) reaches here as a plain
    // object property whose value is `undefined`. Firestore's `setDoc`
    // rejects that outright ("Unsupported field value: undefined") — unlike
    // `JSON.stringify`, it never silently drops it, so it has to be handled
    // here instead. Simply omitting the key is correct either way: this is
    // a plain (non-merge) `setDoc` that replaces the whole remote document,
    // so a key that isn't present in the object being written ends up
    // absent from the resulting document exactly as an explicit "delete
    // this field" would — no `deleteField()` sentinel needed.
    if (v === undefined) continue
    metadata[k] = v
  }
  if (sensitiveFields.length > 0) {
    const enc = await encryptJson(cryptoKey, payload)
    if (enc.data.length > FIRESTORE_STRING_CHUNK_SIZE) {
      const chunks = splitIntoChunks(enc.data, FIRESTORE_STRING_CHUNK_SIZE)
      await writeChunkedDocs(
        db,
        chunks.map((data, i) => ({ ref: doc(docRef, 'encChunks', String(i)), data: { data } })),
        onChunkProgress,
      )
      const pointer: ChunkedEncPointer = { iv: enc.iv, chunked: true, totalChunks: chunks.length }
      metadata._enc = pointer
    } else {
      metadata._enc = enc
    }
  }
  return metadata
}

async function decodeFromRemote(remote: Record<string, unknown>, cryptoKey: CryptoKey, docRef: ReturnType<typeof doc>): Promise<LocalDoc> {
  const { _enc, ...metadata } = remote
  if (_enc) {
    let field: EncryptedField
    if (isChunkedEncPointer(_enc)) {
      const chunkSnaps = await Promise.all(Array.from({ length: _enc.totalChunks }, (_, i) => getDoc(doc(docRef, 'encChunks', String(i)))))
      const data = chunkSnaps.map((snap) => (snap.data()?.data as string) ?? '').join('')
      field = { iv: _enc.iv, data }
    } else {
      field = _enc as EncryptedField
    }
    const payload = await decryptJson<Record<string, unknown>>(cryptoKey, field)
    return { ...metadata, ...payload } as LocalDoc
  }
  return metadata as LocalDoc
}

/**
 * A `DocStore` adapter over one account's remote Firestore data — reads
 * decrypt via `decodeFromRemote`, writes encrypt via `encodeForRemote` —
 * so a `Migration` (see `storage/migrations.ts`) written against the
 * generic `DocStore` interface runs against remote data exactly the same
 * way it already runs against local IndexedDB (`localBackend.ts`'s own
 * migration bootstrap), with zero knowledge that Firestore, encryption, or
 * chunked uploads are even involved. `remoteMigrationRegistry.ts`'s own
 * `migrateEncryptEveryField` is a good example of what this buys: "decode
 * then re-encode every document" is *exactly* what a plain `list` followed
 * by a `put` of the same records already does through this adapter, so
 * that migration needs no Firestore- or encryption-specific code of its
 * own at all.
 *
 * `__meta` (see `storage/migrations.ts`'s own doc comment on
 * `SCHEMA_META_COLLECTION`) is the one exception: read/written as a plain,
 * unencrypted document rather than run through decode/encode — the same
 * way local's own schema-version doc is never itself encrypted, since a
 * bare integer isn't sensitive user data, and keeping it in plain sight in
 * the Firestore console makes an account's migration state trivial to
 * inspect directly.
 *
 * A write failure during a migration is rare enough (an account's whole
 * remote library, re-saved in one pass, regardless of whether anything in
 * it is actually unusual) that *which* document it was matters — `put`
 * wraps a failure with `describeLocalDoc`'s human-readable identification
 * of it, the same reasoning the main push loop's own try/catch below uses
 * for the exact same reason.
 */
function createFirestoreDocStore(db: Firestore, uid: string, cryptoKey: CryptoKey, onProgress?: (message: string) => void): DocStore {
  function ref(collectionName: string, id: string) {
    return doc(db, 'accounts', uid, collectionName, id)
  }
  return {
    async get<T>(collectionName: string, id: string): Promise<T | undefined> {
      const docRef = ref(collectionName, id)
      const snap = await withTimeout(getDoc(docRef), `${collectionName}/${id}`)
      if (!snap.exists()) return undefined
      if (collectionName === '__meta') return snap.data() as T
      return (await decodeFromRemote(snap.data(), cryptoKey, docRef)) as T
    },
    async put<T extends { id: string }>(collectionName: string, value: T): Promise<void> {
      const docRef = ref(collectionName, value.id)
      if (collectionName === '__meta') {
        await withTimeout(setDoc(docRef, value), `${collectionName}/${value.id} to upload`)
        return
      }
      const localDoc = value as unknown as LocalDoc
      const remoteDoc = await encodeForRemote(collectionName as SyncedCollection, localDoc, cryptoKey, db, docRef, (doneCount, total) =>
        onProgress?.(`Migrating ${collectionName}/${value.id}… uploading data (${doneCount} of ${total} pieces)`),
      )
      try {
        await withTimeout(setDoc(docRef, remoteDoc), `${collectionName}/${value.id} to upload`)
      } catch (err) {
        console.error(`Remote migration failed writing ${collectionName}/${value.id}`, { error: err, doc: describeLocalDoc(collectionName as SyncedCollection, localDoc) })
        const message = err instanceof Error ? err.message : String(err)
        throw new Error(`Failed migrating ${collectionName}/${value.id} (${describeLocalDoc(collectionName as SyncedCollection, localDoc).identify ?? 'see console for details'}): ${message}`, { cause: err })
      }
    },
    async delete(collectionName: string, id: string): Promise<void> {
      await withTimeout(deleteDoc(ref(collectionName, id)), `${collectionName}/${id} to delete`)
    },
    async list<T>(collectionName: string): Promise<T[]> {
      const snap = await withTimeout(getDocs(collection(db, 'accounts', uid, collectionName)), `remote ${collectionName}`)
      if (collectionName === '__meta') return snap.docs.map((d) => d.data() as T)
      return Promise.all(snap.docs.map(async (d) => (await decodeFromRemote(d.data(), cryptoKey, d.ref)) as T))
    },
    async listSince<T>(collectionName: string, since: number): Promise<T[]> {
      const q = query(collection(db, 'accounts', uid, collectionName), where('updatedAt', '>', since))
      const snap = await withTimeout(getDocs(q), `remote ${collectionName} since ${since}`)
      if (collectionName === '__meta') return snap.docs.map((d) => d.data() as T)
      return Promise.all(snap.docs.map(async (d) => (await decodeFromRemote(d.data(), cryptoKey, d.ref)) as T))
    },
  }
}

// ---- Essays: three-way merge instead of plain last-write-wins -----------
//
// Every other synced collection (including essays themselves, for anything
// this section doesn't take over — a not-yet-migrated essay, or one side
// missing entirely) still goes through the generic push/pull loops' own
// whole-document last-write-wins below. For a *migrated* essay that both
// this device and the remote account already have a copy of, that's not
// good enough on its own: two devices editing different parts of the same
// essay between syncs used to mean whichever synced second clobbered the
// other's entire essay, not just the parts that actually conflicted. This
// section reconciles those essays with a real three-way merge
// (`lib/essayMerge.ts`) instead, using the last content this device and
// the remote account were known to agree on (`essaySyncBases`, below) as
// the merge base — then lets the generic loops run completely unchanged
// afterward, since every essay this section actually resolves ends up with
// *identical* `updatedAt` on both sides, which is exactly what makes the
// generic loops' own newer-wins checks naturally skip it as already
// converged (see this section's own placement — before either generic
// loop runs).

const ESSAY_SYNC_BASE_COLLECTION = 'essaySyncBases'

/**
 * This device's own record of the last essay content it and the remote
 * account were known to agree on — purely local bookkeeping, never itself
 * synced (deliberately not part of `SYNCED_COLLECTIONS`): the merge base a
 * three-way merge needs is inherently per-device, the same way a git
 * clone's own merge-base is relative to *that* clone's history, not a
 * single global fact. Written every time `reconcileEssaysThreeWay` resolves
 * an essay — including the very first time, with no prior base to compare
 * against (see `mergeEssayContent`'s own doc comment on that bootstrap
 * case) — so the *next* divergence always has a real base to work from.
 */
interface EssaySyncBase extends EssayMergeSnapshot {
  id: string
}

/** Serializes a handful of plain PM JSON nodes (`EssayMergeConflict.nodes` — the losing side of a genuine merge conflict) to HTML via the schema's own `toDOM`, the same technique `pmCommands.ts`'s own `sliceToHtml` uses for "Send to graveyard" — kept as its own small, self-contained helper here rather than importing that one directly, which would mean this data-layer module reaching into `components/essays/` for it. */
function conflictNodesToHtml(nodes: unknown[]): string {
  const pmNodes = nodes.map((n) => essayDocFromJSON(n))
  const fragment = Fragment.fromArray(pmNodes)
  const dom = DOMSerializer.fromSchema(essaySchema).serializeFragment(fragment)
  const div = document.createElement('div')
  div.appendChild(dom)
  return div.innerHTML
}

function toMergeSnapshot(essay: Essay): EssayMergeSnapshot & { updatedAt: number } {
  return { title: essay.title, doc: essay.doc, authorNote: essay.authorNote, deleted: essay.deleted, updatedAt: essay.updatedAt }
}

/**
 * Reconciles every essay that's dirty on either side this pass (locally
 * since `cursors.pushedAt`, or remotely since `cursors.pulledAt`) *and*
 * that both this device and the remote account already have a migrated
 * (`doc`-having) copy of — the only case there's an actual divergence to
 * merge rather than a plain push or pull. Anything else (a brand-new essay
 * only one side has at all, or one that hasn't been migrated) is left
 * entirely to the generic loops in `runSyncPassNow`, which already handle
 * those correctly on their own.
 *
 * Returns the latest remote `updatedAt` this step itself observed (folded
 * into the same `maxSeenRemoteUpdatedAt` the generic pull loop tracks) and
 * any errors — collected rather than thrown, same reasoning as every other
 * per-document failure in this module: one essay that can't be resolved
 * (a transient network error, say) must not block every other essay, or
 * the generic loops' own pull/push phases, from still running.
 */
async function reconcileEssaysThreeWay(
  db: Firestore,
  uid: string,
  cryptoKey: CryptoKey,
  cursors: Cursors,
  result: SyncResult,
  onProgress?: (message: string) => void,
): Promise<{ maxRemoteUpdatedAtSeen: number; errors: Error[] }> {
  const errors: Error[] = []
  let maxRemoteUpdatedAtSeen = cursors.pulledAt

  const localDirty = await backend.docs.listSince<Essay>('essays', cursors.pushedAt)
  const remoteDirty = new Map<string, Essay>()
  try {
    const q = query(collection(db, 'accounts', uid, 'essays'), where('updatedAt', '>', cursors.pulledAt))
    const snap = await withTimeout(getDocs(q), 'remote essays (checking for a three-way merge)')
    for (const docSnap of snap.docs) {
      const decoded = (await decodeFromRemote(docSnap.data(), cryptoKey, docSnap.ref)) as unknown as Essay
      remoteDirty.set(docSnap.id, decoded)
      const u = (docSnap.data().updatedAt as number) ?? 0
      if (u > maxRemoteUpdatedAtSeen) maxRemoteUpdatedAtSeen = u
    }
  } catch (err) {
    console.error('Sync: failed listing remote essays for three-way merge', err)
    errors.push(err instanceof Error ? err : new Error(`Failed checking remote essays for changes to merge: ${String(err)}`))
    return { maxRemoteUpdatedAtSeen, errors }
  }

  const candidateIds = new Set<string>([...localDirty.map((e) => e.id), ...remoteDirty.keys()])
  let processed = 0
  for (const id of candidateIds) {
    processed++
    onProgress?.(`Checking essays for changes on both sides to merge… (${processed} of ${candidateIds.size})`)
    try {
      const localEssay = localDirty.find((e) => e.id === id) ?? (await backend.docs.get<Essay>('essays', id))
      let remoteEssay = remoteDirty.get(id)
      if (!remoteEssay) {
        const ref = doc(db, 'accounts', uid, 'essays', id)
        const snap = await withTimeout(getDoc(ref), `${id} (checking before a three-way merge)`)
        if (snap.exists()) remoteEssay = (await decodeFromRemote(snap.data(), cryptoKey, snap.ref)) as unknown as Essay
      }
      // Only a genuine divergence — both sides already have a migrated
      // copy — is this step's job; anything else is a plain push or pull,
      // already handled correctly by the generic loops that run right
      // after this.
      if (!localEssay || !remoteEssay || !localEssay.doc || !remoteEssay.doc) continue

      const base = await backend.docs.get<EssaySyncBase>(ESSAY_SYNC_BASE_COLLECTION, id)
      const baseSnapshot: EssayMergeSnapshot | null = base ? { title: base.title, doc: base.doc, authorNote: base.authorNote, deleted: base.deleted } : null

      const merge = mergeEssayContent(baseSnapshot, toMergeSnapshot(localEssay), toMergeSnapshot(remoteEssay))
      const mergedUpdatedAt = Math.max(localEssay.updatedAt, remoteEssay.updatedAt)
      // Plain metadata this merge doesn't otherwise reconcile (archived,
      // projectId, rootNodeId, …) just follows whichever whole essay is
      // newer — the same rule every one of those fields was already
      // subject to under plain last-write-wins, unaffected by this
      // feature's own, narrower scope (title/authorNote/doc/deleted —
      // see `lib/essayMerge.ts`'s own doc comment). Comments live inside
      // `doc` now (`pmSchema.ts`'s own `comment_thread` node), not a
      // separate field, so `merge.doc` already carries them through.
      const metadataSource = localEssay.updatedAt >= remoteEssay.updatedAt ? localEssay : remoteEssay
      const mergedEssay: Essay = {
        ...metadataSource,
        title: merge.title,
        doc: merge.doc,
        authorNote: merge.authorNote,
        deleted: merge.deleted,
        updatedAt: mergedUpdatedAt,
      }

      if (!deepEqual(mergedEssay, localEssay)) {
        await backend.docs.put('essays', mergedEssay)
        result.pulled.essays++
      }
      if (!deepEqual(mergedEssay, remoteEssay)) {
        const remoteRef = doc(db, 'accounts', uid, 'essays', id)
        const remoteDoc = await encodeForRemote('essays', mergedEssay as unknown as LocalDoc, cryptoKey, db, remoteRef, (done, total) =>
          onProgress?.(`Pushing merged essay… — uploading data (${done} of ${total} pieces)`),
        )
        await withTimeout(setDoc(remoteRef, remoteDoc), `${id} to upload (merged)`)
        result.pushed.essays++
      }

      const newBase: EssaySyncBase = { id, title: merge.title, doc: merge.doc, authorNote: merge.authorNote, deleted: merge.deleted }
      await backend.docs.put(ESSAY_SYNC_BASE_COLLECTION, newBase)

      for (const conflict of merge.conflicts) {
        const html = conflictNodesToHtml(conflict.nodes)
        await addToGraveyard(id, conflict.sectionId, conflict.sectionTitle, html)
      }
    } catch (err) {
      console.error(`Sync: three-way merge failed for essays/${id}`, err)
      errors.push(err instanceof Error ? err : new Error(`Failed merging essay ${id} between devices: ${String(err)}`))
    }
  }

  return { maxRemoteUpdatedAtSeen, errors }
}

// ---- PDF blobs, chunked to fit Firestore's ~1MiB-per-document cap -------
//
// A blob is stored as one manifest doc (`accounts/{uid}/blobs/{blobId}`,
// holding the encryption IV and how many chunks to expect) plus that many
// chunk docs in a `chunks` subcollection under it, each just one base64
// string field — see `FIRESTORE_STRING_CHUNK_SIZE`'s own doc comment for
// the chunk size itself. A few-MB PDF is a few chunk documents — more
// Firestore reads/writes than a single-file upload would cost, which eats
// into the free (Spark) plan's daily quota faster, but needs nothing
// beyond Firestore itself: no Storage bucket, no Blaze plan.

// Shared by every concurrent caller of runSyncPass — see the module doc
// comment above. `onProgress` is deliberately per-caller even when a pass
// is shared: a caller that joins a pass already underway should still hear
// about whatever progress happens from that point on, not just get silence
// until it resolves.
let inFlightPass: Promise<SyncResult> | null = null
const inFlightProgressListeners = new Set<(message: string) => void>()

export async function runSyncPass(onProgress?: (message: string) => void): Promise<SyncResult> {
  if (inFlightPass) {
    if (onProgress) inFlightProgressListeners.add(onProgress)
    try {
      return await inFlightPass
    } finally {
      if (onProgress) inFlightProgressListeners.delete(onProgress)
    }
  }
  if (onProgress) inFlightProgressListeners.add(onProgress)
  const broadcast = (message: string) => inFlightProgressListeners.forEach((fn) => fn(message))
  inFlightPass = runSyncPassNow(broadcast).finally(() => {
    inFlightPass = null
    inFlightProgressListeners.clear()
  })
  return inFlightPass
}

async function runSyncPassNow(onProgress?: (message: string) => void): Promise<SyncResult> {
  const user = currentUser()
  if (!user) throw new Error('Sign in with Google first — open Sync settings.')
  const uid = user.uid

  const localKey = await getLocalKey(uid)
  if (!localKey) throw new Error('No encryption key set up for this Google account on this device yet — open Sync settings.')

  const db = firestoreDb()
  const meta = await getAccountMeta(uid)
  if (meta && meta.keyFingerprint !== localKey.fingerprint) {
    throw new Error(
      "The encryption key on this device doesn't match the one this account was already set up with elsewhere. Re-import the correct key (QR code or key file) from Sync settings — or, only as a last resort, reset the account there.",
    )
  }
  const cryptoKey = localKey.cryptoKey
  if (!meta) {
    // First sync ever for this account, from any device — this device's
    // key becomes the account's canonical one from here on, and there's
    // nothing remote yet to migrate.
    await setAccountMeta(uid, localKey.fingerprint)
  } else {
    // An account that might predate some (or all) of the remote schema
    // history in `remoteMigrationRegistry.ts` — bring its remote data up
    // to the current version before doing anything else this pass, so the
    // push/pull loops below always see (and only ever have to write) the
    // current shape. `runMigrations` itself is a fast no-op, beyond the
    // one version read, for an account already fully migrated.
    const remoteStore = createFirestoreDocStore(db, uid, cryptoKey, onProgress)
    try {
      await runMigrations(remoteStore, remoteMigrations, {
        onProgress,
        // An account whose remote data predates this general, chained
        // migration system (or predates it having a schema-version doc of
        // its own at all) seeds this run's starting point from the older,
        // single-purpose `encryptionVersion` counter — see
        // `AccountMeta.encryptionVersion`'s own doc comment — so it
        // resumes the chain from wherever it actually left off instead of
        // redundantly re-running migrations its data has already
        // effectively been through.
        seedVersion: () => meta.encryptionVersion ?? 1,
      })
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      // Every migration that rewrites a per-essay `essayHistory` chain now
      // catches and skips a corrupted one internally rather than letting
      // it reach here (see `models/essaysMigrations.ts`'s and `models/
      // quoteInlineMigrations.ts`'s own try/catches around exactly this),
      // so this should be rare — but if some other migration step still
      // throws the same "patch does not apply" error, or an older,
      // not-yet-updated build of this app is what hit it, point at the
      // actual fix rather than leaving someone stuck on a bare message.
      const hint = message.includes('patch does not apply') ? ' Open Sync settings and use "Scan for corrupted essay history" to find and reset the essay responsible.' : ''
      throw new Error(`Failed migrating this account's remote data to the current version: ${message}${hint}`, { cause: err })
    }
  }

  const cursors = loadCursors()
  const passStartedAt = Date.now()
  const result: SyncResult = {
    pushed: { essays: 0, nodes: 0, sources: 0, sourceContent: 0, essayHistory: 0, projects: 0, quotes: 0, graveyard: 0, bookmarks: 0, todos: 0, slideshows: 0, blobs: 0 },
    pulled: { essays: 0, nodes: 0, sources: 0, sourceContent: 0, essayHistory: 0, projects: 0, quotes: 0, graveyard: 0, bookmarks: 0, todos: 0, slideshows: 0, blobs: 0 },
    deletedBlobs: 0,
  }

  // A failure anywhere in here used to abort the *entire* pass outright —
  // including the pull and PDF-download sections below, which have nothing
  // to do with whatever one bad local document failed to push. On a flaky
  // mobile connection that turned "one source is too large/slow to push
  // right now" into "this device never receives anything from any other
  // device either," pass after pass, for as long as that one push kept
  // failing — indistinguishable from a sync that's simply stopped working.
  // Collecting failures instead of throwing immediately lets every other
  // doc, and the pull/download phases entirely, still get a chance; the
  // collected errors are reported together at the end, once nothing that
  // *could* succeed has been skipped on their account.
  const pushErrors: Error[] = []

  // A safety net for every essay/slideshow this device is about to push —
  // committed to its own `essayHistory` *before* anything else this pass
  // touches it, so there's always a real point to recover from afterward
  // regardless of how the rest of the pass goes: a three-way essay merge
  // that still gets a region wrong (`reconcileEssaysThreeWay`, right below
  // this, already does its best — Graveyard-preserving every conflict it
  // can't cleanly resolve — but "best" isn't "guaranteed correct"), or a
  // slideshow's own plain last-write-wins overwrite (the generic
  // per-collection loop further down has no merge logic for it at all —
  // whichever side has the newer `updatedAt` simply replaces the other
  // outright). `commitPmEssay`/`commitSlideshow` (`models/
  // essayHistoryRepo.ts`) both already no-op if nothing's actually changed
  // since the last commit, so this costs nothing beyond the one
  // `listSince` scan on an ordinary pass where nothing's dirty.
  //
  // Deliberately the *very first* thing this pass does with real content —
  // before the essay merge, before any push — so the commit it makes is
  // always of this device's own pre-merge, pre-push state, never
  // something that already reflects whatever the rest of the pass went on
  // to do to it. Each new commit is itself just another `essayHistory` doc
  // with a fresh `updatedAt` (see that field's own doc comment in
  // `models/types.ts` for why this specifically is what makes a commit
  // reach the remote account at all) — so it needs no special-cased push
  // of its own: the generic per-collection loop below, which already
  // walks `essayHistory` like any other synced collection, picks it up
  // and pushes it along with everything else, same pass.
  //
  // Scoped to exactly the essays/slideshows already `listSince`
  // identifies as dirty since the last push — the same set the push loop
  // below is about to visit anyway — rather than every essay/slideshow in
  // the account, so an ordinary sync pass pays this cost only for what
  // actually changed. One doc's own commit failing (a pathological
  // doc that can't be diffed/serialized, say) is logged and skipped
  // rather than aborting the pass — same "collect, don't throw" shape
  // every other per-doc loop in this function already follows.
  onProgress?.('Committing changed essays and slideshows before syncing…')
  const dirtyEssays = await backend.docs.listSince<Essay>('essays', cursors.pushedAt)
  for (const essay of dirtyEssays) {
    if (essay.deleted || !essay.doc) continue // a deleted essay has nothing left worth freezing; a not-yet-migrated one has no PM doc for commitPmEssay to diff
    try {
      await commitPmEssay(essay, 'Auto-commit before sync', 'auto')
    } catch (err) {
      console.error(`Auto-commit before sync failed for essay ${essay.id}`, err)
      pushErrors.push(new Error(`Failed to auto-commit essay "${essay.title}" before syncing: ${err instanceof Error ? err.message : String(err)}`, { cause: err }))
    }
  }
  const dirtySlideshows = await backend.docs.listSince<Slideshow>('slideshows', cursors.pushedAt)
  for (const slideshow of dirtySlideshows) {
    if (slideshow.deleted) continue
    try {
      await commitSlideshow(slideshow, 'Auto-commit before sync', 'auto')
    } catch (err) {
      console.error(`Auto-commit before sync failed for slideshow ${slideshow.id}`, err)
      pushErrors.push(new Error(`Failed to auto-commit slideshow "${slideshow.title}" before syncing: ${err instanceof Error ? err.message : String(err)}`, { cause: err }))
    }
  }

  // Reconciles any essay both this device and the remote account already
  // have a divergent copy of via a real three-way merge, *before* the
  // generic per-collection loops below ever look at 'essays' — see this
  // function's own doc comment for why running it first is what lets the
  // generic loops then run completely unmodified afterward.
  const essayMergeOutcome = await reconcileEssaysThreeWay(db, uid, cryptoKey, cursors, result, onProgress)
  pushErrors.push(...essayMergeOutcome.errors)
  const maxSeenRemoteUpdatedAtFromMerge = essayMergeOutcome.maxRemoteUpdatedAtSeen

  for (const col of SYNCED_COLLECTIONS) {
    onProgress?.(`Checking ${col} for local changes…`)
    // listSince() (backed by an index on updatedAt — see localBackend.ts)
    // finds only what's actually dirty without having to read every
    // document in the collection to check — list()+filter's old approach,
    // which meant fully deserializing a whole library's worth of sources
    // (compressed extracted-PDF-text payload included) on every single
    // pass, even when nothing had changed.
    const dirty = await backend.docs.listSince<LocalDoc>(col, cursors.pushedAt)
    for (const [i, localDoc] of dirty.entries()) {
      onProgress?.(`Pushing ${col}… (${i + 1} of ${dirty.length})`)
      const remoteRef = doc(db, 'accounts', uid, col, localDoc.id)
      try {
        // "Dirty since I last pushed" only tells us this device has a
        // change to send — it says nothing about whether the *remote* copy
        // has since moved on without this device knowing (e.g. this is this
        // device's first-ever sync of a doc it's actually had all along, and
        // some other device already pushed a newer edit in the meantime).
        // Pushing unconditionally would silently clobber that newer remote
        // edit with this device's older content the moment its own local
        // watermark says "dirty," regardless of which edit is actually
        // newer — a real last-*push*-wins bug, not the last-write-wins the
        // rest of this module is built around. One extra read per dirty doc
        // makes push symmetric with pull's own check below: skip if what's
        // already there is newer than what this device is about to send.
        const remoteSnap = await withTimeout(getDoc(remoteRef), `${col}/${localDoc.id} to check before pushing`)
        const remoteUpdatedAt = remoteSnap.exists() ? ((remoteSnap.data()?.updatedAt as number) ?? 0) : 0
        if (remoteUpdatedAt >= (localDoc.updatedAt ?? 0)) continue
        const remoteDoc = await encodeForRemote(col, localDoc, cryptoKey, db, remoteRef, (done, total) =>
          onProgress?.(`Pushing ${col}… (${i + 1} of ${dirty.length}) — uploading data (${done} of ${total} pieces)`),
        )
        await withTimeout(setDoc(remoteRef, remoteDoc), `${col}/${localDoc.id} to upload`)
        result.pushed[col]++
      } catch (err) {
        // A raw Firestore rejection on its own only ever says what's wrong
        // in the abstract ("Property _enc contains an invalid nested
        // entity") — it says nothing about *which* local document triggered
        // it (an id alone isn't something a person can recognize their own
        // library by), nor which field. `describeLocalDoc` pulls out
        // whatever's most human-identifying for this collection (a
        // source's title, an essay/node's title, ...) and a shallow
        // per-field structural report — constructor name and shape, never
        // the actual field *content* — so the console shows enough to find
        // both the document and the culprit field without ever logging
        // real user text.
        console.error(`Sync push failed for ${col}/${localDoc.id}`, { error: err, doc: describeLocalDoc(col, localDoc) })
        const message = err instanceof Error ? err.message : String(err)
        pushErrors.push(new Error(`Failed pushing ${col}/${localDoc.id} (${describeLocalDoc(col, localDoc).identify ?? 'see console for details'}): ${message}`, { cause: err }))
      }
    }
  }

  // The new pulledAt watermark is the latest `updatedAt` actually *seen* in
  // this pass's query results — not wall-clock "now." Using "now" would be
  // a subtler version of the same bug Force Full Resync exists for: two
  // devices editing independently can easily have device B push something
  // timestamped *before* device A's own passStartedAt (B's edit simply
  // happened first in wall-clock terms, even though B doesn't push it
  // until after A's pass already started) — if A then stamped its cursor
  // with "now," A would consider itself caught up to a point in time
  // already past B's edit, and permanently skip pulling it on every future
  // pass, having never actually fetched it. Tracking the max timestamp
  // this device has actually retrieved can only ever advance the cursor to
  // something it has genuine evidence of, so nothing already pushed but
  // not yet observed can be skipped this way — the cost is occasionally
  // re-querying a slightly wider window than strictly necessary, not lost
  // data.
  // Same reasoning as the push loop above: a decode/apply failure on one
  // remote doc (or a listing failure on one collection) must not stop the
  // rest of the pull, or the blob upload/download phases after it.
  let maxSeenRemoteUpdatedAt = Math.max(cursors.pulledAt, maxSeenRemoteUpdatedAtFromMerge)
  const pullErrors: Error[] = []
  for (const col of SYNCED_COLLECTIONS) {
    onProgress?.(`Checking remote ${col} for changes…`)
    let snap: QuerySnapshot<DocumentData>
    try {
      const q = query(collection(db, 'accounts', uid, col), where('updatedAt', '>', cursors.pulledAt))
      snap = await withTimeout(getDocs(q), `remote ${col}`)
    } catch (err) {
      console.error(`Sync pull failed listing remote ${col}`, err)
      pullErrors.push(err instanceof Error ? err : new Error(String(err)))
      continue
    }
    for (const [i, docSnap] of snap.docs.entries()) {
      onProgress?.(`Pulling ${col}… (${i + 1} of ${snap.docs.length})`)
      const remote = docSnap.data()
      const remoteUpdatedAt = (remote.updatedAt as number) ?? 0
      try {
        const localDoc = await backend.docs.get<LocalDoc>(col, docSnap.id)
        if (!(localDoc && (localDoc.updatedAt ?? 0) >= remoteUpdatedAt)) {
          const decoded = await decodeFromRemote(remote, cryptoKey, docSnap.ref)
          await backend.docs.put(col, decoded as LocalDoc & { id: string })
          result.pulled[col]++
        }
        // Only advance the high-water mark once this doc has actually been
        // resolved (applied, or correctly skipped as already superseded
        // locally) — bumping it unconditionally, before knowing whether
        // this doc was handled, would let a doc that just threw get silently
        // skipped forever the next time the cursor excludes it from the
        // query above, the same bug the comment below this loop already
        // guards against for an *empty* pass.
        if (remoteUpdatedAt > maxSeenRemoteUpdatedAt) maxSeenRemoteUpdatedAt = remoteUpdatedAt
      } catch (err) {
        console.error(`Sync pull failed for ${col}/${docSnap.id}`, err)
        pullErrors.push(err instanceof Error ? err : new Error(`Failed pulling ${col}/${docSnap.id}: ${String(err)}`))
      }
    }
  }

  const blobErrors: Error[] = []

  // Blobs this device deleted locally since its last sync (a PDF removed,
  // replaced, or its whole source deleted — see `storage/pendingBlobDeletions.ts`)
  // get their remote copy deleted now too, before anything else blob-related
  // runs. Only ever this device's own small to-do list, not a scan of
  // everything in Firestore — `sweepOrphanedRemoteBlobs` below is that.
  const pendingDeletions = loadPendingBlobDeletions()
  const actuallyDeleted: string[] = []
  for (const [i, blobId] of [...pendingDeletions].entries()) {
    onProgress?.(`Removing a deleted PDF's old copy from the cloud… (${i + 1} of ${pendingDeletions.size})`)
    try {
      await deleteRemoteBlob(db, uid, blobId)
      actuallyDeleted.push(blobId)
      result.deletedBlobs++
    } catch (err) {
      console.error(`Sync blob deletion failed for ${blobId}`, err)
      blobErrors.push(err instanceof Error ? err : new Error(`Failed removing a deleted PDF's old cloud copy: ${String(err)}`))
    }
  }
  clearPendingBlobDeletions(actuallyDeleted)

  // PDFs — chunked through Firestore, see the note above.
  const pushedBlobIds = loadPushedBlobIds()
  const sources = await backend.docs.list<Source>('sources')
  const toUpload = sources.filter((s) => s.pdfBlobId && !pushedBlobIds.has(s.pdfBlobId))
  for (const [i, source] of toUpload.entries()) {
    const blob = await backend.blobs.get(source.pdfBlobId!)
    if (!blob) continue
    onProgress?.(`Uploading ${source.pdfFileName || 'a PDF'}… (${i + 1} of ${toUpload.length})`)
    try {
      const bytes = await blob.arrayBuffer()
      const { iv, cipher } = await encryptBytes(cryptoKey, bytes)
      const chunks = splitIntoChunks(bufToB64(cipher), FIRESTORE_STRING_CHUNK_SIZE)
      const blobDocRef = doc(db, 'accounts', uid, 'blobs', source.pdfBlobId!)
      await writeChunkedDocs(
        db,
        [
          { ref: blobDocRef, data: { iv, totalChunks: chunks.length, updatedAt: Date.now() } },
          ...chunks.map((data, i) => ({ ref: doc(blobDocRef, 'chunks', String(i)), data: { data } })),
        ],
        (done, total) => onProgress?.(`Uploading ${source.pdfFileName || 'a PDF'}… (${i + 1} of ${toUpload.length}) — ${done} of ${total} pieces`),
      )
      pushedBlobIds.add(source.pdfBlobId!)
      result.pushed.blobs++
    } catch (err) {
      console.error(`Sync blob upload failed for ${source.pdfFileName || source.pdfBlobId}`, err)
      blobErrors.push(err instanceof Error ? err : new Error(`Failed uploading ${source.pdfFileName || 'a PDF'}: ${String(err)}`))
    }
  }
  savePushedBlobIds(pushedBlobIds)

  const toDownload: Source[] = []
  for (const source of sources) {
    if (!source.pdfBlobId || source.deleted) continue
    if (await backend.blobs.has(source.pdfBlobId)) continue
    toDownload.push(source)
  }
  for (const [i, source] of toDownload.entries()) {
    onProgress?.(`Downloading ${source.pdfFileName || 'a PDF'}… (${i + 1} of ${toDownload.length})`)
    try {
      const blobDocRef = doc(db, 'accounts', uid, 'blobs', source.pdfBlobId!)
      const manifestSnap = await withTimeout(getDoc(blobDocRef), `${source.pdfFileName || 'a PDF'}'s manifest`)
      if (!manifestSnap.exists()) continue
      const { iv, totalChunks } = manifestSnap.data() as { iv: string; totalChunks: number }
      const chunkSnaps = await withTimeout(
        Promise.all(Array.from({ length: totalChunks }, (_, i) => getDoc(doc(blobDocRef, 'chunks', String(i))))),
        `${source.pdfFileName || 'a PDF'} (${totalChunks} chunks)`,
      )
      const base64 = chunkSnaps.map((snap) => (snap.data()?.data as string) ?? '').join('')
      const plain = await decryptBytes(cryptoKey, iv, b64ToBuf(base64))
      await backend.blobs.put(source.pdfBlobId!, new Blob([plain], { type: 'application/pdf' }))
      result.pulled.blobs++
    } catch (err) {
      // The one truly expected case — nothing uploaded there yet — already
      // takes the `continue` above instead of reaching here; by the time
      // this fires it's a real failure (timeout, a corrupt/undecryptable
      // chunk, …), just one this pass deliberately doesn't fail over: a
      // source without its PDF yet is still usable (bibtex/notes are
      // already there), and the next pass retries it on its own. Still
      // logged, not swallowed outright, so a *persistent* failure here is
      // at least visible in the console instead of silently never
      // finishing for this PDF.
      console.error(`Sync: failed downloading ${source.pdfFileName || source.pdfBlobId}`, err)
    }
  }

  // `pulledAt` is always safe to advance to whatever was actually observed
  // (see the comment above that loop) regardless of errors elsewhere.
  // `pushedAt`, though, is only safe to advance to this pass's own start
  // time when every dirty doc was actually resolved one way or
  // another — advancing it past a doc that failed to push would drop that
  // doc from every future `listSince(pushedAt)` query (its `updatedAt`
  // already predates the new cursor), silently abandoning it rather than
  // retrying it next pass. Leaving the cursor where it was costs a handful
  // of harmless re-checks (the ones that already succeeded just see their
  // own remote copy is already current and skip again) in exchange for
  // never losing track of the one that didn't.
  saveCursors({ pushedAt: pushErrors.length > 0 ? cursors.pushedAt : passStartedAt, pulledAt: maxSeenRemoteUpdatedAt })

  const pulledTotal = Object.values(result.pulled).reduce((a, b) => a + b, 0)
  if (pulledTotal > 0) notifySyncApplied()

  const allErrors = [...pushErrors, ...pullErrors, ...blobErrors]
  if (allErrors.length > 0) {
    const pushedTotal = Object.values(result.pushed).reduce((a, b) => a + b, 0)
    const partialNote = pushedTotal > 0 || pulledTotal > 0 ? ` The rest of this sync pass still completed — ${pushedTotal} pushed, ${pulledTotal} pulled.` : ''
    const summary = allErrors.length === 1 ? allErrors[0].message : `${allErrors.length} items failed to sync. First error: ${allErrors[0].message}`
    throw new Error(`${summary}${partialNote}`, { cause: allErrors })
  }

  return result
}

export interface SweepResult {
  /** Remote blobs (manifest + chunk docs) actually deleted. */
  deleted: number
  /** Remote blobs this sweep found but failed to delete (a transient
   * network error, most likely) — still orphaned, and still only
   * discoverable by running the sweep again, since nothing ever marked
   * them as locally pending in the first place. */
  errors: Error[]
}

/**
 * The on-demand, full-reconciliation counterpart to the regular sync pass's
 * own per-deletion blob cleanup above — "Sweep orphaned PDFs" in Sync
 * settings. Lists *every* blob id actually sitting in this account's
 * Firestore `blobs` collection, diffs it against every *non-deleted* local
 * source's own `pdfBlobId` (a deleted source's tombstone keeps its old
 * `pdfBlobId` field around — see `deleteSource` — so this deliberately
 * excludes those rather than treating them as still-valid references), and
 * deletes whatever remote blob matches nothing. Catches whatever the
 * regular per-deletion tracking doesn't:
 *  - A 'replace'-mode backup restore (`lib/backup.ts`'s `clearAllLocalData`)
 *    wipes local blobs without going through `deleteBlobTracked` on
 *    purpose (see that function's own doc comment) — if the backup being
 *    restored is missing a PDF an earlier one of this account's syncs
 *    pushed, that blob becomes exactly this kind of orphan.
 *  - A blob a device deleted *before* this tracking existed at all, or
 *    while sync itself was broken for some other reason.
 *  - Simple belt-and-suspenders reassurance that the regular per-pass
 *    cleanup is actually keeping up, for anyone who wants to check.
 *
 * Deliberately not run as part of every ordinary sync pass — it has to
 * read every single remote blob id to do its diff, which on an account
 * with a genuinely large PDF library is real, paid Firestore read volume
 * for something the regular tracking already handles for the overwhelming
 * majority of real deletions. Manual and occasional is the right cost for
 * what's meant to be an occasional safety net, not a routine step.
 */
export async function sweepOrphanedRemoteBlobs(onProgress?: (message: string) => void): Promise<SweepResult> {
  const user = currentUser()
  if (!user) throw new Error('Sign in with Google first — open Sync settings.')
  const uid = user.uid
  const db = firestoreDb()

  onProgress?.('Listing every PDF stored in the cloud…')
  const snap = await withTimeout(getDocs(collection(db, 'accounts', uid, 'blobs')), 'listing remote blobs')
  const remoteBlobIds = snap.docs.map((d) => d.id)

  const sources = await backend.docs.list<Source>('sources')
  const validBlobIds = new Set(sources.filter((s) => !s.deleted && s.pdfBlobId).map((s) => s.pdfBlobId!))
  const orphaned = remoteBlobIds.filter((id) => !validBlobIds.has(id))

  const errors: Error[] = []
  const succeeded: string[] = []
  for (const [i, blobId] of orphaned.entries()) {
    onProgress?.(`Removing orphaned PDF ${i + 1} of ${orphaned.length} from the cloud…`)
    try {
      await deleteRemoteBlob(db, uid, blobId)
      succeeded.push(blobId)
    } catch (err) {
      console.error(`Sweep: failed deleting orphaned blob ${blobId}`, err)
      errors.push(err instanceof Error ? err : new Error(`Failed deleting an orphaned PDF: ${String(err)}`))
    }
  }
  // Whether or not it was this exact sweep that found them, any of these
  // ids sitting in the regular per-deletion to-do list are now resolved —
  // leaving them there would just have the next ordinary sync pass redo
  // (harmlessly, but needlessly) work this sweep already did.
  clearPendingBlobDeletions(succeeded)

  return { deleted: succeeded.length, errors }
}

/** Same sign-in/key/fingerprint checks `runSyncPassNow` itself opens with — every exported function here that reads or writes remote data needs them, not just the main sync pass. */
async function remoteDocStoreForCurrentUser(onProgress?: (message: string) => void): Promise<DocStore> {
  const user = currentUser()
  if (!user) throw new Error('Sign in with Google first — open Sync settings.')
  const uid = user.uid
  const localKey = await getLocalKey(uid)
  if (!localKey) throw new Error('No encryption key set up for this Google account on this device yet — open Sync settings.')
  const meta = await getAccountMeta(uid)
  if (meta && meta.keyFingerprint !== localKey.fingerprint) {
    throw new Error(
      "The encryption key on this device doesn't match the one this account was already set up with elsewhere. Re-import the correct key (QR code or key file) from Sync settings — or, only as a last resort, reset the account there.",
    )
  }
  return createFirestoreDocStore(firestoreDb(), uid, localKey.cryptoKey, onProgress)
}

/**
 * Scans this account's *remote* essays for one whose own `essayHistory`
 * commit chain is broken (`models/essayHistoryRepair.ts`'s own
 * `findCorruptedEssayHistories`) — the thing that otherwise makes
 * `runSyncPassNow`'s own migration step above throw "patch does not apply
 * to the given text" and block every sync for this account from then on,
 * for every device, until it's fixed. Read-only; pair with
 * `repairRemoteEssayHistory` below to actually fix whatever this finds.
 * A full scan (every essay, every commit), so meant to be run on demand
 * from Sync settings, not as part of every ordinary pass — same "manual
 * and occasional, not routine" cost tradeoff `sweepOrphanedRemoteBlobs`
 * above already makes for the same reason (real, paid read volume on a
 * large account).
 */
export async function listCorruptedRemoteEssayHistories(): Promise<{ essayId: string; title: string }[]> {
  const remoteStore = await remoteDocStoreForCurrentUser()
  return findCorruptedEssayHistories(remoteStore)
}

/**
 * The actual fix for one essay `listCorruptedRemoteEssayHistories` found —
 * discards its remote commit history entirely and replaces it with a
 * single fresh commit from whatever its current remote content already
 * is (`models/essayHistoryRepair.ts`'s own `resetEssayHistory`, run
 * against the *remote* store specifically, which is where the corruption
 * actually lives and where `runSyncPassNow`'s migration step reads from).
 * Once this returns, the next "Sync now" no longer trips over this essay
 * — its migration step can finally get past it, for this device and every
 * other one.
 */
export async function repairRemoteEssayHistory(essayId: string): Promise<void> {
  const remoteStore = await remoteDocStoreForCurrentUser()
  await resetEssayHistory(remoteStore, essayId)
}
