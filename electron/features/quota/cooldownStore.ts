/**
 * Persistence for the 429 cooldown, so a restart does not spend its first
 * requests walking back into a limit the previous run had already hit.
 *
 * One small JSON file under userData:
 *
 *   { "version": 1, "providers": { "<providerId>": { "level": 2, "until": 1765412345678 } } }
 *
 * A level and an epoch-ms instant per provider. Deliberately nothing else: no
 * reading, no percentage, no token. A quota figure written to disk and read
 * back after a restart would be a number older than `STALE_TTL_MS` presented
 * as something we know — the thing the Honesty rule forbids — so the file
 * cannot carry one.
 *
 * Reading never throws: a missing, oversized, truncated or hand-edited file is
 * an empty cooldown, and every entry is validated on the way in. A tampered
 * `until` cannot hold a provider longer than the real ceiling.
 * Writing is atomic (temp file + fsync + rename), the same discipline as
 * `settings.ts`, so a crash mid-write leaves either the old file or the new
 * one, never half of each.
 */
import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeSync
} from 'node:fs'
import { dirname, join } from 'node:path'
import { THROTTLE_MAX_MS, type ThrottleEntry } from './throttle'

export const COOLDOWN_FILE_NAME = 'quota-cooldown.json'
const FILE_VERSION = 1
/** A real file is a few hundred bytes; anything this large is not ours. */
const MAX_FILE_BYTES = 64 * 1024
const MAX_ID_LENGTH = 100
/** Far above anything the ladder reaches; bounds a corrupt value. */
const MAX_LEVEL = 64

/**
 * Where the file lives, or null when Electron is not available (a plain
 * vitest process). Required lazily, exactly as `usageHistory.ts` does:
 * importing `app` at module load would drag Electron into every consumer's
 * graph and make this folder unloadable under test.
 */
export function defaultCooldownFile(): string | null {
  try {
    const { app } = require('electron') as typeof import('electron')
    return join(app.getPath('userData'), COOLDOWN_FILE_NAME)
  } catch {
    return null
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Validate parsed JSON into live entries.
 *
 * Dropped, silently: wrong version, bad ids, non-integer levels, non-finite
 * instants, and any cooldown already over. `until` is also clamped to
 * `now + THROTTLE_MAX_MS` — a clock that jumped back, or an edited file,
 * must not be able to lock a provider out for days.
 */
export function parseCooldowns(raw: unknown, now: number): Record<string, ThrottleEntry> {
  const out: Record<string, ThrottleEntry> = {}
  if (!isPlainObject(raw) || raw.version !== FILE_VERSION || !isPlainObject(raw.providers)) {
    return out
  }
  for (const [id, entry] of Object.entries(raw.providers)) {
    if (!id || id.length > MAX_ID_LENGTH || !isPlainObject(entry)) continue
    const { level, until } = entry
    if (typeof level !== 'number' || !Number.isInteger(level) || level < 1 || level > MAX_LEVEL) {
      continue
    }
    if (typeof until !== 'number' || !Number.isFinite(until) || until <= now) continue
    out[id] = { level, until: Math.min(until, now + THROTTLE_MAX_MS) }
  }
  return out
}

/** Load persisted cooldowns. Never throws; an unreadable file is empty. */
export function readCooldowns(file: string, now: number): Record<string, ThrottleEntry> {
  try {
    const stat = statSync(file)
    if (!stat.isFile() || stat.size <= 0 || stat.size > MAX_FILE_BYTES) return {}
    return parseCooldowns(JSON.parse(readFileSync(file, 'utf8')) as unknown, now)
  } catch {
    return {}
  }
}

/** Persist cooldowns atomically. Returns false (and logs) on failure; never throws. */
export function writeCooldowns(file: string, entries: Record<string, ThrottleEntry>): boolean {
  const tmp = `${file}.${process.pid}.tmp`
  try {
    mkdirSync(dirname(file), { recursive: true })
    const providers: Record<string, ThrottleEntry> = {}
    for (const [id, entry] of Object.entries(entries)) {
      // Rebuilt field by field, so nothing but the two numbers can be written
      // even if a caller hands over a richer object.
      providers[id] = { level: entry.level, until: entry.until }
    }
    const fd = openSync(tmp, 'w', 0o600)
    try {
      writeSync(fd, `${JSON.stringify({ version: FILE_VERSION, providers })}\n`)
      // Rename is only crash-atomic once the bytes are on disk.
      fsyncSync(fd)
    } finally {
      closeSync(fd)
    }
    renameSync(tmp, file)
    return true
  } catch (err) {
    console.error('[quota] failed to persist cooldown', err)
    try {
      if (existsSync(tmp)) unlinkSync(tmp)
    } catch {
      // The temp file is inert; nothing useful to do.
    }
    return false
  }
}
