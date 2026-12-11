/**
 * ItemStore safety — port of Edge-Drop `9188651`'s guarantee onto Ledge:
 * a history file that cannot be read is NEVER overwritten by a fresh
 * `"items": []`. The fs is simulated by wrapping `node:fs` with a failure
 * injector, so EBUSY-style held files and failed copies are reproducible on
 * any OS without touching a real history.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdirSync, rmSync, existsSync, writeFileSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

const roots = vi.hoisted(() => ({ userData: '' }))
const fsState = vi.hoisted(() => ({
  /** Codes consumed one-per-readFileSync call, in order; empty = read fine. */
  failReads: [] as string[],
  /** Number of writeFileSync calls that fail with EACCES before passing. */
  failWrites: 0,
  /** safeStorage.isEncryptionAvailable() — switchable per test. */
  safeStorageAvailable: false
}))

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>()
  const err = (code: string): NodeJS.ErrnoException => Object.assign(new Error(code), { code })
  return {
    ...actual,
    readFileSync: (p: Parameters<typeof actual.readFileSync>[0], ...rest: unknown[]) => {
      const code = fsState.failReads.shift()
      if (code) throw err(code)
      return (actual.readFileSync as (...a: unknown[]) => Buffer)(p, ...rest)
    },
    writeFileSync: (p: Parameters<typeof actual.writeFileSync>[0], data: unknown, ...rest: unknown[]) => {
      if (fsState.failWrites > 0) {
        fsState.failWrites--
        throw err('EACCES')
      }
      return (actual.writeFileSync as (...a: unknown[]) => void)(p, data, ...rest)
    }
  }
})

vi.mock('electron', () => ({
  app: {
    getPath: (name: string) => (name === 'userData' ? roots.userData : join(roots.userData, name)),
    getAppPath: () => join(roots.userData, 'app')
  },
  nativeImage: {
    createFromPath: () => ({ isEmpty: () => false, getSize: () => ({ width: 800, height: 600 }) }),
    createFromBuffer: () => ({ isEmpty: () => false, getSize: () => ({ width: 1, height: 1 }), toPNG: () => Buffer.alloc(0) })
  },
  safeStorage: {
    isEncryptionAvailable: () => fsState.safeStorageAvailable,
    // A stand-in envelope: a foreign blob (not wrapped) fails to decrypt, the
    // way a file moved between machines does.
    encryptString: (s: string) => Buffer.from(`enc:${s}`, 'utf8'),
    decryptString: (b: Buffer) => {
      const s = b.toString('utf8')
      if (!s.startsWith('enc:')) throw new Error('wrong key')
      return s.slice(4)
    }
  }
}))

import { ItemStore } from '../electron/features/clipboard/ItemStore'
import { contentSignature } from '../electron/features/clipboard/signature'
import type { ClipboardItem, TextPayload } from '../electron/../shared/types/clipboard'
import type { Settings } from '../shared/types/settings'
import { DEFAULT_SETTINGS } from '../shared/types/settings'

const INDEX = (): string => join(roots.userData, 'history.json')

function settings(encrypt = false): () => Settings {
  const s: Settings = { ...DEFAULT_SETTINGS, shelf: { ...DEFAULT_SETTINGS.shelf, maxItems: 200, encryptHistory: encrypt } }
  return () => s
}

function textItem(id: string, preview: string, updatedAt: number): ClipboardItem {
  const data: TextPayload = { kind: 'text', preview, truncated: false, charCount: preview.length, html: null }
  return { id, data, pinned: false, createdAt: updatedAt, updatedAt, hitCount: 1, signature: contentSignature(data) }
}

function writeHistory(items: ClipboardItem[], encrypted = false): void {
  if (encrypted) {
    const payload = Buffer.from(`enc:${JSON.stringify({ items })}`).toString('base64')
    writeFileSync(INDEX(), JSON.stringify({ v: 2, encrypted: true, payload }), 'utf8')
  } else {
    writeFileSync(INDEX(), JSON.stringify({ v: 2, items }, null, 2), 'utf8')
  }
}

function setAsideNames(): string[] {
  return readdirSync(roots.userData).filter((n) => n.startsWith('history.json.unreadable.') && n.endsWith('.bak')).sort()
}

/** A text item shape the store accepts as its own. */
const asJson = (items: ClipboardItem[]): string => JSON.stringify({ v: 2, items })

beforeEach(() => {
  fsState.failReads = []
  fsState.failWrites = 0
  fsState.safeStorageAvailable = false
  roots.userData = join(tmpdir(), `bz-clip-safety-${Date.now()}-${Math.random().toString(16).slice(2)}`)
  mkdirSync(roots.userData, { recursive: true })
})

afterEach(() => {
  try {
    rmSync(roots.userData, { recursive: true, force: true })
  } catch {
    /* ignore */
  }
})

describe('ItemStore — held/unreadable history never loses data', () => {
  it('reads a transiently held history after retrying', () => {
    writeHistory([textItem('a', 'kept', 1000)])
    fsState.failReads = ['EBUSY'] // one hold, the retry wins
    const store = new ItemStore(settings())
    store.load()
    expect(store.list()).toHaveLength(1)
    // The file was only held, not lost: persisting is allowed again.
    expect(store.persistSync()).toBe(true)
  })

  it('never overwrites a history it could not read, and reports it', () => {
    writeFileSync(INDEX(), 'damaged but precious', 'utf8')
    fsState.failReads = ['EBUSY', 'EBUSY', 'EBUSY'] // held past the retry budget
    const store = new ItemStore(settings())
    store.load()
    expect(store.list()).toHaveLength(0)
    // indexUnreadable: persist refuses, the file stays byte-for-byte.
    expect(store.persistSync()).toBe(false)
    expect(readFileSync(INDEX(), 'utf8')).toBe('damaged but precious')
  })

  it('sets an unreadable history aside byte-for-byte before starting fresh', () => {
    writeFileSync(INDEX(), 'not json at all', 'utf8')
    const store = new ItemStore(settings())
    store.load()
    expect(store.list()).toHaveLength(0)
    const baks = setAsideNames()
    expect(baks).toHaveLength(1)
    expect(readFileSync(join(roots.userData, baks[0]!), 'utf8')).toBe('not json at all')
    // The verified copy exists, so the session may start a new history.
    expect(store.persistSync()).toBe(true)
  })

  it('does not swallow a failed set-aside: the error surfaces and persist is blocked', () => {
    writeFileSync(INDEX(), 'not json at all', 'utf8')
    fsState.failWrites = 1 // the backup copy itself cannot be made
    const store = new ItemStore(settings())
    store.load()
    expect(setAsideNames()).toHaveLength(0)
    // Without a verified copy, persisting would destroy the history.
    expect(store.persistSync()).toBe(false)
    expect(readFileSync(INDEX(), 'utf8')).toBe('not json at all')
  })

  it('does not duplicate an identical set-aside copy on the next failing launch', () => {
    writeFileSync(INDEX(), 'not json at all', 'utf8')
    new ItemStore(settings()).load()
    new ItemStore(settings()).load()
    expect(setAsideNames()).toHaveLength(1)
  })
})

describe('ItemStore — set-aside copies merge back on load', () => {
  it('merges a readable copy back and removes it only after a successful save', () => {
    writeHistory([textItem('b', 'current', 2000)])
    writeFileSync(join(roots.userData, 'history.json.unreadable.111.bak'), asJson([textItem('a', 'recovered', 1000)]), 'utf8')
    const store = new ItemStore(settings())
    store.load()
    expect(store.list()).toHaveLength(2)
    store.persistSync()
    expect(setAsideNames()).toHaveLength(0)
  })

  it('unions two copies with different content, deduped by content, newest first', () => {
    // The assignment's "newest by mtime" fallback would discard the older
    // copy's unique items; the union keeps them (noted in the report).
    writeFileSync(join(roots.userData, 'history.json.unreadable.111.bak'), asJson([textItem('a', 'dupe', 1000), textItem('x', 'only-in-old', 900)]), 'utf8')
    writeFileSync(join(roots.userData, 'history.json.unreadable.222.bak'), asJson([textItem('a2', 'dupe', 1000), textItem('b', 'newest', 3000)]), 'utf8')
    const store = new ItemStore(settings())
    store.load()
    const list = store.list()
    expect(list).toHaveLength(3) // a/a2 dedupe to one by signature
    expect(list.map((it) => it.data.kind === 'text' && it.data.preview)).toEqual(['newest', 'dupe', 'only-in-old'])
    store.persistSync()
    expect(setAsideNames()).toHaveLength(0)
  })

  it('keeps a copy that still cannot be read', () => {
    writeFileSync(join(roots.userData, 'history.json.unreadable.111.bak'), 'still garbage', 'utf8')
    const store = new ItemStore(settings())
    store.load()
    store.persistSync()
    expect(setAsideNames()).toHaveLength(1)
  })

  it('merges an encrypted copy back once the key store returns', () => {
    // Episode 1: encryption on, history saved as an envelope.
    fsState.safeStorageAvailable = true
    writeHistory([textItem('a', 'encrypted', 1000)], true)

    // Episode 2: key store gone — unreadable, set aside.
    fsState.safeStorageAvailable = false
    const mid = new ItemStore(settings(true))
    mid.load()
    expect(mid.list()).toHaveLength(0)
    expect(setAsideNames()).toHaveLength(1)

    // Episode 3: keys are back — the set-aside envelope merges back.
    fsState.safeStorageAvailable = true
    const later = new ItemStore(settings(true))
    later.load()
    expect(later.list()).toHaveLength(1)
    expect(later.list()[0]!.data.kind === 'text' && later.list()[0]!.data.preview).toBe('encrypted')
    later.persistSync()
    expect(setAsideNames()).toHaveLength(0)
  })

  it('never replaces an encrypted history with a plain copy while the key store is down', () => {
    fsState.safeStorageAvailable = true
    writeHistory([textItem('a', 'secret', 1000)], true)
    const store = new ItemStore(settings(true))
    store.load()
    expect(store.list()).toHaveLength(1)

    // Key store disappears mid-session (dock moved, keyring service down).
    fsState.safeStorageAvailable = false
    store.add({ kind: 'text', preview: 'new copy', truncated: false, charCount: 8, html: null })
    expect(store.persistSync()).toBe(false)
    const onDisk = JSON.parse(readFileSync(INDEX(), 'utf8'))
    expect(onDisk.encrypted).toBe(true) // not downgraded

    // Key store back: the save goes through, encrypted again.
    fsState.safeStorageAvailable = true
    expect(store.persistSync()).toBe(true)
    expect(JSON.parse(readFileSync(INDEX(), 'utf8')).encrypted).toBe(true)
  })

  it('lets a user who turned encryption off write plain over a file it fully read', () => {
    fsState.safeStorageAvailable = true
    writeHistory([textItem('a', 'plain now', 1000)], true)
    const store = new ItemStore(settings(false)) // user opted out
    store.load()
    expect(store.list()).toHaveLength(1) // fully read this session
    expect(store.persistSync()).toBe(true)
    const onDisk = JSON.parse(readFileSync(INDEX(), 'utf8'))
    expect(onDisk.encrypted).toBeUndefined()
    expect(onDisk.items).toHaveLength(1)
  })
})
