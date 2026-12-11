/**
 * In-memory + on-disk store for clipboard history (Ledge model).
 *
 * Responsibilities:
 *   - Keep an ordered list (most recent first) of `ClipboardItem`.
 *   - Deduplicate by content signature so a re-copy bumps `hitCount` and the
 *     timestamp instead of adding a clone.
 *   - Enforce a size cap, evicting the oldest *unpinned* items.
 *   - Persist the index to `history.json` (encrypted at rest with safeStorage
 *     when the user asked for it and the OS provides a real key store).
 *   - Keep large text on disk (only the 300-char preview in memory) and image
 *     bytes as per-id PNG files under `images/`.
 *
 * Ledge's `stack` payload is the single grouping primitive: merging two items
 * yields a stack, splitting pulls one member back out. Stacks never nest and —
 * matching Edge-Drop's rule — never hold text or links.
 */
import { existsSync, readFileSync, writeFileSync, rmSync, readdirSync, closeSync, fsyncSync, mkdirSync, openSync, renameSync, unlinkSync, writeSync } from 'node:fs'
import { basename, join } from 'node:path'
import { nativeImage, safeStorage } from 'electron'
import {
  PREVIEW_LIMIT,
  STACK_LIMIT,
  type ClipboardItem,
  type DragRequest,
  type ImagePayload,
  type ItemData,
  type MergeResult,
  type StackPayload,
  type TextPayload
} from '../../../shared/types/clipboard'
import type { Settings } from '../../../shared/types/settings'
import { PATHS } from './paths'
import { createId } from './ids'
import { contentSignature } from './signature'

/** Hard cap on stored text so a pathological megabyte paste can't bloat a payload. */
const MAX_TEXT_BYTES = 500_000

/**
 * Transient read failures are worth waiting out: an antivirus or a backup tool
 * can hold `history.json` for a moment without meaning it is gone. Three
 * attempts, 100 ms apart, then the failure is real and `load()` must react.
 */
const READ_RETRY_MAX = 2
const READ_RETRY_BACKOFF_MS = 100

interface Index {
  items: ClipboardItem[]
}

/** A decoded history file: its items, and whether the file was an encrypted envelope. */
interface DecodedIndex {
  index: Index | null
  encrypted: boolean
}

/**
 * Read a file, retrying briefly while another process (antivirus, backup) holds
 * it. EBUSY/EPERM/EACCES are transient possession errors, not corruption — a
 * plain retry usually wins. Any other error, or a held file that stays held,
 * propagates to `load()`, which must then protect the file rather than read it.
 */
function readFileRetrying(file: string): Buffer {
  for (let attempt = 0; ; attempt++) {
    try {
      return readFileSync(file)
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code
      if (attempt >= READ_RETRY_MAX || (code !== 'EBUSY' && code !== 'EPERM' && code !== 'EACCES')) throw err
      sleepSync(READ_RETRY_BACKOFF_MS)
    }
  }
}

/** Block the (main-process, startup-time) caller for a few ms. */
function sleepSync(ms: number): void {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
  } catch {
    // A runtime that forbids blocking waits: retry immediately. The retry
    // budget still bounds the loop, so this degrades to the old single read.
  }
}

/**
 * Invoked with every batch of items permanently removed from history, no matter
 * which door removed them (delete, clear, cap eviction). The staged-temp
 * lifecycle manager uses it to reap orphaned drag artifacts.
 */
export type ItemsRemovedListener = (removed: readonly ClipboardItem[]) => void

/** A stack member is any non-stack payload. */
type Member = Exclude<ItemData, { kind: 'stack' }>

export class ItemStore {
  private items: ClipboardItem[] = []
  private sigToId = new Map<string, string>()
  private persistTimer: ReturnType<typeof setTimeout> | null = null

  /**
   * The saved history could not be read this session and could not be set
   * aside either (the file is held by another process, or the verified copy
   * failed). It is never written over: nothing persists until a later launch
   * reads it again, so a passing failure costs this session's new copies,
   * never the history.
   */
  private indexUnreadable = false
  /** The saved history is an encrypted envelope: never downgraded to plain while the key store is unavailable. */
  private indexEncrypted = false

  constructor(
    private readonly getSettings: () => Settings,
    private readonly onRemoved?: ItemsRemovedListener
  ) {}

  /* ------------------------------- load/save ------------------------------ */

  /** Load persisted state from disk. Called once at startup. */
  load(): void {
    this.items = []
    this.sigToId.clear()
    this.indexUnreadable = false
    this.indexEncrypted = false
    const file = PATHS.indexFile()
    try {
      if (existsSync(file)) this.loadIndex(file)
    } catch (err) {
      // It could not even be read (held by another process, no access) after
      // the retries: leave the file exactly as it is and refuse to save over it
      // this session. A passing failure must cost this session's new copies,
      // never the history.
      console.error('[ItemStore] failed to load history; blocking persist to protect it', err)
      this.items = []
      this.sigToId.clear()
      this.indexUnreadable = existsSync(file)
    }
    // A history set aside by an earlier launch comes back as soon as it can be read.
    if (!this.indexUnreadable) this.mergeSetAside(file)
  }

  /** Read and decode one history file. Throws only when the file cannot be read. */
  private loadIndex(file: string): void {
    const raw = readFileRetrying(file)
    // Nothing in it to keep (an older build wrote in place, and a crash
    // mid-save could leave an empty file). A fresh start loses nothing.
    if (!raw.toString('utf8').trim()) return
    let parsed: unknown = null
    try {
      parsed = JSON.parse(raw.toString('utf8').trim())
    } catch {
      // Not JSON at all (or an old raw DPAPI blob from Edge-Drop): set the
      // original aside byte-for-byte and start fresh rather than crash.
      this.setAsideUnreadable(file, raw)
      return
    }

    const read = this.decodeIndex(parsed)
    if (!read.index) {
      // Unreadable for now (wrong key, damaged) — but a byte-verified copy is
      // set aside, so a later launch that can read it merges it back.
      this.setAsideUnreadable(file, raw)
      return
    }
    this.indexEncrypted = read.encrypted
    this.items = read.index.items.filter((it) => it && it.data && typeof it.id === 'string')
    // Any text item missing an on-disk payload but longer than the preview is
    // migrated to disk so memory stays flat regardless of how it was written.
    for (const it of this.items) {
      if (it.data.kind === 'text' && it.data.truncated && !existsSync(this.textPayloadPath(it.id))) {
        // Full text is unrecoverable (never spilled); mark as not-truncated so
        // getFullText returns the preview rather than an empty read.
        it.data.truncated = false
      }
    }
    this.rebuildIndex()
  }

  /**
   * Decode a raw history file into a `DecodedIndex`. `index` is null when it is
   * not one we understand; `encrypted` says the file was an encrypted envelope
   * (even when it could not be decrypted — that is exactly when the file must
   * not be traded for a plain copy). Handles both the plaintext envelope and
   * the safeStorage one, and — per the migration contract — treats an old
   * Edge-Drop DPAPI file that fails to decode into our shape as "unreadable"
   * instead of throwing.
   */
  private decodeIndex(parsed: unknown): DecodedIndex {
    if (!parsed || typeof parsed !== 'object') return { index: null, encrypted: false }
    const obj = parsed as Record<string, unknown>

    if (obj['encrypted'] === true && typeof obj['payload'] === 'string') {
      if (!safeStorage.isEncryptionAvailable()) {
        console.warn('[ItemStore] history is encrypted but safeStorage is unavailable; starting empty')
        return { index: null, encrypted: true }
      }
      try {
        const json = safeStorage.decryptString(Buffer.from(obj['payload'], 'base64'))
        const inner: unknown = JSON.parse(json)
        return { index: this.asIndex(inner), encrypted: true }
      } catch (err) {
        // Wrong key (another machine/user) or a foreign DPAPI blob — skip safely.
        console.warn('[ItemStore] could not decrypt history; setting it aside to merge back later', err)
        return { index: null, encrypted: true }
      }
    }
    return { index: this.asIndex(obj), encrypted: false }
  }

  private asIndex(value: unknown): Index | null {
    if (value && typeof value === 'object' && Array.isArray((value as { items?: unknown }).items)) {
      return { items: (value as { items: ClipboardItem[] }).items }
    }
    return null
  }

  /**
   * The saved history is there but this launch cannot read it (it will not
   * decrypt, or it is damaged). A byte-for-byte copy is set aside first and
   * verified; a later launch that can read it merges it back (`mergeSetAside`),
   * and only then is the copy removed. Once the verified copy exists the
   * session may start a new history — the old one is safe on disk. If the copy
   * cannot be made, `indexUnreadable` blocks every persist so the original
   * stays exactly as it is.
   */
  private setAsideUnreadable(file: string, raw: Buffer): void {
    const dest = `${file}.unreadable.${Date.now()}.bak`
    try {
      // An identical copy from a previous failing launch already preserves this
      // exact file: keep one, not one per launch.
      if (this.identicalSetAsideExists(file, raw)) {
        console.warn(`[ItemStore] unreadable history already preserved under ${basename(file)}.unreadable.*.bak`)
        return
      }
      writeFileSync(dest, raw)
      if (!readFileSync(dest).equals(raw)) throw new Error('the set-aside copy does not match the original')
      console.warn(`[ItemStore] unreadable history preserved at ${dest}; a later launch will try to merge it back`)
    } catch (err) {
      // Do NOT swallow this (the old backupUnreadable did): without a verified
      // copy, overwriting history would be a real loss, so persist is blocked.
      console.error('[ItemStore] could not set the unreadable history aside; blocking persist this session', err)
      this.indexUnreadable = true
    }
  }

  /** True when a `.unreadable.*.bak` next to `file` already holds exactly these bytes. */
  private identicalSetAsideExists(file: string, raw: Buffer): boolean {
    const dir = PATHS.root()
    const base = basename(file)
    let names: string[]
    try {
      names = readdirSync(dir).filter((n) => n.startsWith(`${base}.unreadable.`) && n.endsWith('.bak'))
    } catch {
      return false
    }
    for (const name of names) {
      try {
        if (readFileSync(join(dir, name)).equals(raw)) return true
      } catch {
        /* unreadable copy: it may still merge back later, keep scanning */
      }
    }
    return false
  }

  /**
   * Bring back histories set aside because a launch could not read them, and
   * `.corrupted` copies from older builds in the same situation: once one
   * reads, its items that are not already here join the history (newest
   * first). Multiple set-aside copies from different episodes are UNIONED with
   * dedup (by id, then by content signature) rather than reduced to the newest
   * by mtime — picking one winner would discard the older copy's unique items,
   * and each copy read on its own is trustworthy. A copy is removed only after
   * the merged history was actually saved; one that still fails to read stays
   * for a later launch.
   */
  private mergeSetAside(file: string): void {
    const dir = PATHS.root()
    const base = basename(file)
    let names: string[]
    try {
      names = readdirSync(dir)
        .filter((n) => (n.startsWith(`${base}.unreadable.`) && n.endsWith('.bak')) || n.startsWith(`${base}.corrupted.`))
        .sort()
    } catch {
      return
    }
    for (const name of names) {
      const copy = join(dir, name)
      let read: DecodedIndex
      try {
        read = this.decodeIndex(JSON.parse(readFileSync(copy, 'utf8').trim()))
      } catch {
        continue // still unreadable: kept for a later launch
      }
      if (!read.index) continue

      const here = new Set(this.items.map((it) => it.id))
      const back = read.index.items.filter((it) => it && it.data && typeof it.id === 'string' && !here.has(it.id))
      const fresh = back.filter((it) => !this.sigToId.has(it.signature))
      if (fresh.length) {
        this.items = [...this.items, ...fresh].sort((x, y) => y.updatedAt - x.updatedAt)
        this.rebuildIndex()
      }
      if (!this.persistSync()) break // not saved: keep every copy and try again next launch
      try {
        rmSync(copy, { force: true })
      } catch {
        continue // saved, but the copy is stubborn: it merges to nothing next launch
      }
      console.log(`[ItemStore] merged ${fresh.length} item(s) back from ${name}`)
    }
  }

  private rebuildIndex(): void {
    this.sigToId.clear()
    for (const it of this.items) this.sigToId.set(it.signature, it.id)
  }

  /** Debounced disk write; coalesces bursts of mutations. */
  private persist(): void {
    if (this.persistTimer) clearTimeout(this.persistTimer)
    this.persistTimer = setTimeout(() => {
      this.persistTimer = null
      this.persistSync()
    }, 150)
  }

  /**
   * Synchronous, atomic disk write (temp file + fsync + rename). Returns true
   * only when the new contents are actually on disk under the target name —
   * callers that decide whether a backup copy may be deleted rely on it.
   */
  persistSync(): boolean {
    if (this.persistTimer) {
      clearTimeout(this.persistTimer)
      this.persistTimer = null
    }
    // The saved history could not be read or set aside this session: it is never
    // written over (see load). This session's in-memory additions are lost at
    // quit rather than the whole history.
    if (this.indexUnreadable) return false
    try {
      const index: Index = { items: this.items }
      const plain = JSON.stringify(index)
      let contents: string
      if (this.getSettings().shelf.encryptHistory && safeStorage.isEncryptionAvailable()) {
        const payload = safeStorage.encryptString(plain).toString('base64')
        contents = JSON.stringify({ v: 2, encrypted: true, payload }, null, 2)
        this.indexEncrypted = true
      } else if (this.indexEncrypted && !safeStorage.isEncryptionAvailable()) {
        // The file on disk is an encrypted envelope and the key store is gone:
        // never trade it for a plain copy. The next save with encryption back
        // writes it; this session's changes stay in memory. (A user who turned
        // encryption off with the key store still up is handled by the branch
        // above: their intent is plain, and it downgrades only a file we could
        // fully read this session.)
        console.warn('[ItemStore] safeStorage unavailable; not replacing the encrypted history with a plain copy')
        return false
      } else {
        // Plaintext on disk: either the user opted out, or the OS has no
        // hardware-backed key store (Linux without a keyring), in which case
        // encrypting would only obfuscate. Documented, deliberate fallback.
        contents = JSON.stringify({ v: 2, ...index }, null, 2)
      }
      return this.writeAtomic(PATHS.indexFile(), contents)
    } catch (err) {
      console.error('[ItemStore] persist failed', err)
      return false
    }
  }

  private writeAtomic(path: string, contents: string): boolean {
    const tmp = `${path}.${process.pid}.tmp`
    try {
      mkdirSync(PATHS.root(), { recursive: true })
      const fd = openSync(tmp, 'w')
      try {
        writeSync(fd, contents)
        fsyncSync(fd) // rename is only crash-atomic once the bytes are on disk
      } finally {
        closeSync(fd)
      }
      renameSync(tmp, path)
      return true
    } catch (err) {
      console.error('[ItemStore] atomic write failed', err)
      try {
        if (existsSync(tmp)) unlinkSync(tmp)
      } catch {
        /* temp file is inert */
      }
      return false
    }
  }

  /* --------------------------------- reads -------------------------------- */

  get(id: string): ClipboardItem | undefined {
    return this.items.find((x) => x.id === id)
  }

  list(): ClipboardItem[] {
    // A shallow copy so callers (IPC snapshots, tests) can hold the array while
    // a later mutation splices the internal one.
    return [...this.items]
  }

  /* --------------------------------- add ---------------------------------- */

  /**
   * Add or refresh a piece of content. Returns true when the list changed.
   *
   * A `text` payload arriving here may carry its FULL text in `preview` (that is
   * the `formats`/IPC-in convention); we truncate it to `PREVIEW_LIMIT` and
   * spill the remainder to a payload file, keeping only the preview in memory.
   */
  add(data: ItemData): boolean {
    const sig = contentSignature(data)
    const now = Date.now()

    const existingId = this.sigToId.get(sig)
    if (existingId) {
      const idx = this.items.findIndex((it) => it.id === existingId)
      if (idx >= 0) {
        const it = this.items[idx]
        this.items.splice(idx, 1)
        this.items.unshift({ ...it, hitCount: it.hitCount + 1, updatedAt: now })
        this.persist()
        return true
      }
    }

    const id = createId()
    const stored = data.kind === 'text' ? this.spillText(id, data) : data
    const item: ClipboardItem = {
      id,
      data: stored,
      pinned: false,
      createdAt: now,
      updatedAt: now,
      hitCount: 1,
      signature: sig
    }
    this.items.unshift(item)
    this.sigToId.set(sig, id)
    this.trim()
    this.persist()
    return true
  }

  /** Bump an existing item (e.g. after a paste) to the front without re-adding. */
  touch(id: string): boolean {
    const idx = this.items.findIndex((it) => it.id === id)
    if (idx < 0) return false
    const it = this.items[idx]
    const updated: ClipboardItem = { ...it, hitCount: it.hitCount + 1, updatedAt: Date.now() }
    if (it.pinned) {
      this.items[idx] = updated
    } else {
      this.items.splice(idx, 1)
      this.items.unshift(updated)
    }
    this.persist()
    return true
  }

  /**
   * Record that an item was dragged/pasted *out* of Ledge: bump `hitCount`
   * without reordering (a drag is not a re-copy, so it should not jump to the
   * top the way `touch` does).
   */
  recordHit(id: string): void {
    const it = this.get(id)
    if (!it) return
    it.hitCount += 1
    it.updatedAt = Date.now()
    this.persist()
  }

  /** Split a `text` payload into an in-memory preview plus an on-disk payload file. */
  private spillText(id: string, data: TextPayload): TextPayload {
    let full = data.preview
    if (full.length > MAX_TEXT_BYTES) full = full.slice(0, MAX_TEXT_BYTES)
    const charCount = full.length
    if (charCount > PREVIEW_LIMIT) {
      this.writeTextPayload(id, full)
      return { kind: 'text', preview: full.slice(0, PREVIEW_LIMIT), truncated: true, charCount, html: data.html }
    }
    return { kind: 'text', preview: full, truncated: false, charCount, html: data.html }
  }

  /**
   * Evict oldest *unpinned* items down to `settings.shelf.maxItems`. Walks from
   * the tail (oldest) forward, skipping pinned so favorites survive.
   */
  private trim(): void {
    const limit = this.getSettings().shelf.maxItems
    if (this.items.length <= limit) return
    let over = this.items.length - limit
    const survivors: ClipboardItem[] = []
    const evicted: ClipboardItem[] = []
    for (let i = this.items.length - 1; i >= 0; i--) {
      const it = this.items[i]
      if (over > 0 && !it.pinned) {
        this.disownFiles(it)
        evicted.push(it)
        over--
      } else {
        survivors.unshift(it)
      }
    }
    this.items = survivors
    this.notifyRemoved(evicted)
  }

  /* ------------------------------- mutations ------------------------------ */

  setPinned(id: string, pinned: boolean): void {
    const it = this.get(id)
    if (!it || it.pinned === pinned) return
    it.pinned = pinned
    this.persist()
  }

  /** Permanently remove items by id. Deletes owned image/text files. */
  delete(ids: string[]): void {
    if (!ids.length) return
    const set = new Set(ids)
    const removed: ClipboardItem[] = []
    this.items = this.items.filter((it) => {
      if (set.has(it.id)) {
        this.disownFiles(it)
        removed.push(it)
        return false
      }
      return true
    })
    this.persistSync()
    this.notifyRemoved(removed)
  }

  /** Clear history, optionally keeping pinned items. */
  clear(keepPinned: boolean): void {
    const kept: ClipboardItem[] = []
    const removed: ClipboardItem[] = []
    for (const it of this.items) {
      if (keepPinned && it.pinned) kept.push(it)
      else {
        this.disownFiles(it)
        removed.push(it)
      }
    }
    this.items = kept
    this.rebuildIndex()
    this.persistSync()
    this.notifyRemoved(removed)
  }

  /**
   * Remove every unpinned item captured more than `ms` ago (measured from
   * `createdAt` — a re-copy of identical content bumps to the front without
   * resetting it, so age tracks first capture, not last use). Powers both the
   * "Clear last 1h/6h/24h" menu items and the auto-delete sweep.
   *
   * `keepPinned` is enforced here rather than trusted from the caller: this is
   * the one place that can never let a pinned item die, no matter who asks.
   * Returns the ids actually removed.
   */
  clearOlderThan(ms: number, keepPinned: boolean): string[] {
    const cutoff = Date.now() - ms
    const kept: ClipboardItem[] = []
    const removed: ClipboardItem[] = []
    for (const it of this.items) {
      const stale = it.createdAt <= cutoff
      if (stale && !(keepPinned && it.pinned)) {
        this.disownFiles(it)
        removed.push(it)
      } else {
        kept.push(it)
      }
    }
    this.items = kept
    this.rebuildIndex()
    this.persistSync()
    this.notifyRemoved(removed)
    return removed.map((it) => it.id)
  }

  /**
   * Remove exactly the given ids. `keepPinned` — when true — refuses to remove
   * any id that turns out to be pinned; an id that does not exist is silently
   * skipped. Both checks matter because this id list arrives from a renderer's
   * "clear this view" selection, which may be stale by the time it reaches
   * main (an item could have been pinned, or already deleted, in between).
   * Returns the ids actually removed.
   */
  clearIds(ids: string[], keepPinned: boolean): string[] {
    if (!ids.length) return []
    const set = new Set(ids)
    const kept: ClipboardItem[] = []
    const removed: ClipboardItem[] = []
    for (const it of this.items) {
      if (set.has(it.id) && !(keepPinned && it.pinned)) {
        this.disownFiles(it)
        removed.push(it)
      } else {
        kept.push(it)
      }
    }
    this.items = kept
    this.rebuildIndex()
    this.persistSync()
    this.notifyRemoved(removed)
    return removed.map((it) => it.id)
  }

  /**
   * Merge `source` into `target`, producing a stack on the target item. Text and
   * links cannot be stacked. De-dupes members by signature and refuses to exceed
   * `STACK_LIMIT`.
   */
  merge(sourceId: string, targetId: string): MergeResult {
    if (sourceId === targetId) return { ok: false, stackId: null, reason: 'incompatible' }
    const src = this.get(sourceId)
    const tgt = this.get(targetId)
    if (!src || !tgt) return { ok: false, stackId: null, reason: 'not-found' }
    if (!isStackable(src.data) || !isStackable(tgt.data)) {
      return { ok: false, stackId: null, reason: 'incompatible' }
    }

    const tgtMembers = membersOf(tgt.data)
    const srcMembers = membersOf(src.data)
    const seen = new Set(tgtMembers.map(memberSig))
    const combined = [...tgtMembers, ...srcMembers.filter((m) => !seen.has(memberSig(m)))]
    if (combined.length > STACK_LIMIT) return { ok: false, stackId: null, reason: 'stack-full' }

    // Retarget the target to the combined stack.
    this.sigToId.delete(tgt.signature)
    tgt.data = { kind: 'stack', members: combined }
    tgt.signature = contentSignature(tgt.data)
    this.sigToId.set(tgt.signature, tgt.id)
    tgt.updatedAt = Date.now()

    // Remove the source WITHOUT deleting its files/images — the target owns them
    // now. (disownFiles is intentionally NOT called here.)
    const srcIdx = this.items.findIndex((x) => x.id === src.id)
    if (srcIdx >= 0) this.items.splice(srcIdx, 1)
    this.sigToId.delete(src.signature)

    this.persist()
    return { ok: true, stackId: tgt.id, reason: 'ok' }
  }

  /**
   * Merge many selected items into one stack, in one pass.
   *
   * Not a loop over `merge`: that would broadcast and persist once per pair,
   * and a failure halfway through would leave the user with a half-built stack
   * they never asked for. This either forms the whole stack or changes nothing.
   *
   * The target is the FIRST of the given ids in list order — the topmost, and
   * so the newest — because that is the row the user is looking at, and a
   * stack that materialises where the selection began reads as a gather rather
   * than a jump. Members follow in list order too, so the visible top-to-bottom
   * arrangement survives into the fan.
   *
   * Unstackable selections (text, links) are not silently dropped: mixing them
   * in is a mistake worth reporting, so the whole call returns `incompatible`
   * rather than quietly stacking the half that happened to qualify.
   */
  mergeMany(ids: readonly string[]): MergeResult {
    const unique = [...new Set(ids)]
    if (unique.length < 2) return { ok: false, stackId: null, reason: 'incompatible' }

    // List order, not selection order — the fan should read the way the shelf
    // does, whatever sequence the user happened to click in.
    const chosen = this.items.filter((item) => unique.includes(item.id))
    if (chosen.length !== unique.length) return { ok: false, stackId: null, reason: 'not-found' }
    if (chosen.some((item) => !isStackable(item.data))) {
      return { ok: false, stackId: null, reason: 'incompatible' }
    }

    const target = chosen[0]!
    const seen = new Set<string>()
    // A stack member is never itself a stack, so this is the member union
    // rather than ItemData — the same shape `membersOf` already flattens to.
    const combined: StackPayload['members'] = []
    for (const item of chosen) {
      for (const member of membersOf(item.data)) {
        const sig = memberSig(member)
        if (seen.has(sig)) continue
        seen.add(sig)
        combined.push(member)
      }
    }
    if (combined.length > STACK_LIMIT) return { ok: false, stackId: null, reason: 'stack-full' }
    // Every member deduplicated down to one: there is no stack to make, and
    // saying so beats collapsing the selection into a single item the user did
    // not ask to delete.
    if (combined.length < 2) return { ok: false, stackId: null, reason: 'incompatible' }

    this.sigToId.delete(target.signature)
    target.data = { kind: 'stack', members: combined }
    target.signature = contentSignature(target.data)
    this.sigToId.set(target.signature, target.id)
    target.updatedAt = Date.now()

    // The sources are removed WITHOUT disowning their files — the stack owns
    // them now. Calling `disownFiles` here would reap the very images the new
    // stack is about to render, exactly as `merge` documents.
    const absorbed = new Set(chosen.slice(1).map((item) => item.id))
    for (const item of chosen.slice(1)) this.sigToId.delete(item.signature)
    this.items = this.items.filter((item) => !absorbed.has(item.id))

    this.rebuildIndex()
    this.persist()
    return { ok: true, stackId: target.id, reason: 'ok' }
  }

  /**
   * Split one member out of a stack into its own item, placed right after the
   * source. When the stack drops to a single member it collapses back into that
   * bare payload. `memberIndex` must point at a real member.
   */
  split(req: DragRequest): boolean {
    if (req.memberIndex === null) return false
    const idx = this.items.findIndex((x) => x.id === req.itemId)
    if (idx < 0) return false
    const item = this.items[idx]
    if (item.data.kind !== 'stack') return false

    const members = item.data.members
    if (req.memberIndex < 0 || req.memberIndex >= members.length) return false

    const [extracted] = members.splice(req.memberIndex, 1)
    this.sigToId.delete(item.signature)
    if (members.length === 1) {
      item.data = members[0]
    }
    item.signature = contentSignature(item.data)
    this.sigToId.set(item.signature, item.id)

    const now = Date.now()
    const newItem: ClipboardItem = {
      id: createId(),
      data: extracted,
      pinned: false,
      createdAt: now,
      updatedAt: now,
      hitCount: 1,
      signature: contentSignature(extracted)
    }
    this.items.splice(idx + 1, 0, newItem)
    this.sigToId.set(newItem.signature, newItem.id)
    this.persist()
    return true
  }

  /* ------------------------------- text/full ------------------------------ */

  getFullText(id: string): string {
    const item = this.get(id)
    if (!item || item.data.kind !== 'text') return ''
    if (item.data.truncated) {
      try {
        const p = this.textPayloadPath(id)
        if (existsSync(p)) return readFileSync(p, 'utf8')
      } catch {
        /* fall through to preview */
      }
    }
    return item.data.preview
  }

  private textPayloadPath(id: string): string {
    return join(PATHS.payloadsDir(), `${id}.txt`)
  }

  private writeTextPayload(id: string, text: string): void {
    try {
      mkdirSync(PATHS.payloadsDir(), { recursive: true })
      writeFileSync(this.textPayloadPath(id), text, 'utf8')
    } catch {
      /* ignore — worst case fullText falls back to preview */
    }
  }

  /* -------------------------------- images -------------------------------- */

  /** Persist a captured bitmap (always PNG) to `images/<imageId>.png`. */
  stageImageBytes(imageId: string, png: Buffer): void {
    try {
      mkdirSync(PATHS.imagesDir(), { recursive: true })
      writeFileSync(this.getImagePath(imageId), png)
    } catch {
      /* ignore */
    }
  }

  /** Canonical path for a stored capture. Captures are always PNG. */
  getImagePath(imageId: string): string {
    return join(PATHS.imagesDir(), `${imageId}.png`)
  }

  /**
   * Resolve a stored image on disk, recovering via a directory scan when the
   * `.png` path is missing. Returns null only when genuinely unrecoverable.
   */
  resolveStoredImagePath(imageId: string): string | null {
    if (!imageId) return null
    const primary = this.getImagePath(imageId)
    if (existsSync(primary)) return primary
    try {
      const dir = PATHS.imagesDir()
      for (const f of readdirSync(dir)) {
        if (f.startsWith(`${imageId}.`)) return join(dir, f)
      }
    } catch {
      /* ignore */
    }
    return null
  }

  /** Best-effort dimensions for a stored image (used when re-hydrating). */
  imageSize(imageId: string): { width: number; height: number } | null {
    try {
      const p = this.resolveStoredImagePath(imageId)
      if (!p) return null
      const img = nativeImage.createFromPath(p)
      if (img.isEmpty()) return null
      return img.getSize()
    } catch {
      return null
    }
  }

  private removeImageFile(imageId: string): void {
    try {
      const dir = PATHS.imagesDir()
      if (!existsSync(dir)) return
      for (const f of readdirSync(dir)) {
        if (f.startsWith(`${imageId}.`)) rmSync(join(dir, f), { force: true })
      }
    } catch {
      /* ignore */
    }
  }

  private removeTextPayload(id: string): void {
    try {
      const p = this.textPayloadPath(id)
      if (existsSync(p)) rmSync(p, { force: true })
    } catch {
      /* ignore */
    }
  }

  /**
   * Release the on-disk artifacts a removed item owned: its own image PNGs and
   * text payload. Never touches real user files referenced by `file` payloads.
   */
  private disownFiles(it: ClipboardItem): void {
    this.sigToId.delete(it.signature)
    for (const imageId of imageIdsOf(it.data)) this.removeImageFile(imageId)
    if (it.data.kind === 'text') this.removeTextPayload(it.id)
  }

  private notifyRemoved(removed: ClipboardItem[]): void {
    if (removed.length === 0) return
    try {
      this.onRemoved?.(removed)
    } catch (err) {
      console.error('[ItemStore] onRemoved listener failed', err)
    }
  }
}

/* ------------------------------- pure helpers ----------------------------- */

/** Text and links are never stacked. */
function isStackable(data: ItemData): boolean {
  if (data.kind === 'stack') return true
  return data.kind === 'image' || data.kind === 'file'
}

/** A payload's members: the stack's own members, or the item as a singleton. */
function membersOf(data: ItemData): Member[] {
  return data.kind === 'stack' ? [...data.members] : [data as Member]
}

/** Dedup key for a member inside a stack. */
function memberSig(m: Member): string {
  return contentSignature(m)
}

/** Every stored-image id a payload owns (recursing stacks). */
function imageIdsOf(data: ItemData): string[] {
  if (data.kind === 'image') return [data.imageId]
  if (data.kind === 'stack') {
    return data.members.filter((m): m is ImagePayload => m.kind === 'image').map((m) => m.imageId)
  }
  return []
}
