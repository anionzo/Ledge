/**
 * HTTP 429 as a throttle, not an outage.
 *
 * Covers, in order: the pure state machine (`throttle.ts`), the cooldown file
 * (`cooldownStore.ts`), the cache that enforces it (`cache.ts`), the providers
 * that report it, and the engine that persists it across a restart
 * (`index.ts`). The invariants under test are written out in `throttle.ts`;
 * the numbered comments below refer to them.
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { STALE_TTL_MS } from '../shared/types/quota'
import type { QuotaReading } from '../shared/types/quota'
import { DEFAULT_SETTINGS } from '../shared/types/settings'
import type { CustomProviderConfig, GaugeSettings } from '../shared/types/settings'
import type { PlatformAdapter } from '../electron/platform/types'
import type { QuotaProvider, ReadContext } from '../electron/features/quota/provider'

// One HTTPS client, mocked: no socket is ever opened, and every call is counted.
const httpMock = vi.fn()
vi.mock('../electron/features/quota/http', () => ({
  httpsRequest: (...args: unknown[]) => httpMock(...args),
  HttpError: class HttpError extends Error {},
  MAX_BODY_BYTES: 1_000_000,
  DEFAULT_TIMEOUT_MS: 10_000
}))

import {
  MAX_BACKOFF_MS,
  ReadingCache,
  keepLastKnown,
  readingFingerprint
} from '../electron/features/quota/cache'
import {
  COOLDOWN_FILE_NAME,
  parseCooldowns,
  readCooldowns,
  writeCooldowns
} from '../electron/features/quota/cooldownStore'
import {
  THROTTLE_BASE_MS,
  THROTTLE_MAX_MS,
  ThrottleTracker,
  isCoolingDown,
  onOtherFailure,
  onRateLimited,
  onSuccess,
  parseRetryAfter,
  throttleStepMs,
  type ThrottleState
} from '../electron/features/quota/throttle'
import { claudeProvider } from '../electron/features/quota/providers/claude'
import { deepseekProvider } from '../electron/features/quota/providers/deepseek'
import { createCustomProvider } from '../electron/features/quota/providers/custom'
import {
  RATE_LIMITED_MESSAGE,
  makeReading,
  makeWindow,
  rateLimited
} from '../electron/features/quota/util'
import { configureQuota, refresh, resetQuotaEngine } from '../electron/features/quota'

const T0 = Date.UTC(2026, 11, 11, 12, 0, 0)
const MIN = 60_000

afterEach(() => {
  httpMock.mockReset()
  resetQuotaEngine()
})

// ---------------------------------------------------------------------------
// Retry-After
// ---------------------------------------------------------------------------

describe('parseRetryAfter', () => {
  it('reads delta-seconds', () => {
    expect(parseRetryAfter('120', T0)).toBe(120_000)
    expect(parseRetryAfter(' 7 ', T0)).toBe(7_000)
  })

  it('ignores 0 — Anthropic answers retry-after: 0, and obeying it would retry straight into the limit', () => {
    expect(parseRetryAfter('0', T0)).toBeNull()
    expect(parseRetryAfter('00', T0)).toBeNull()
  })

  it('reads an HTTP-date as the time remaining until then', () => {
    const date = new Date(T0 + 90_000).toUTCString()
    expect(parseRetryAfter(date, T0)).toBe(90_000)
  })

  it('ignores an HTTP-date that has already passed', () => {
    expect(parseRetryAfter(new Date(T0 - 5_000).toUTCString(), T0)).toBeNull()
    expect(parseRetryAfter(new Date(T0).toUTCString(), T0)).toBeNull()
  })

  it.each([undefined, null, '', '   ', 'soon', '-5', '1.5', '1e3', 'NaN', '12abc', '0x10'])(
    'treats %j as no usable hint',
    (value) => {
      expect(parseRetryAfter(value, T0)).toBeNull()
    }
  )
})

// ---------------------------------------------------------------------------
// The state machine
// ---------------------------------------------------------------------------

describe('throttle ladder', () => {
  it('doubles from 60s and stops at 15 minutes', () => {
    expect([1, 2, 3, 4, 5].map(throttleStepMs)).toEqual([
      60_000,
      120_000,
      240_000,
      480_000,
      THROTTLE_MAX_MS
    ])
    expect(throttleStepMs(6)).toBe(THROTTLE_MAX_MS)
    expect(throttleStepMs(10_000)).toBe(THROTTLE_MAX_MS)
  })

  it('never yields a zero or negative wait from a corrupt level', () => {
    for (const level of [0, -3, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(throttleStepMs(level)).toBe(THROTTLE_BASE_MS)
    }
  })
})

describe('throttle transitions', () => {
  const ok: ThrottleState = { phase: 'ok' }

  it('ok → throttled(1) with no hint waits the first rung', () => {
    expect(onRateLimited(ok, T0, null)).toEqual({ phase: 'throttled', level: 1, until: T0 + MIN })
  })

  it('a hint longer than the rung wins', () => {
    expect(onRateLimited(ok, T0, 120_000)).toEqual({
      phase: 'throttled',
      level: 1,
      until: T0 + 120_000
    })
  })

  it('a hint shorter than the rung never shortens it', () => {
    const level3 = onRateLimited(onRateLimited(ok, T0, null), T0, null)
    const next = onRateLimited(level3, T0, 10_000)
    expect(next).toEqual({ phase: 'throttled', level: 3, until: T0 + 240_000 })
  })

  it('a zero or nonsense hint is the same as no hint', () => {
    for (const hint of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, null]) {
      expect(onRateLimited(ok, T0, hint as number | null)).toEqual({
        phase: 'throttled',
        level: 1,
        until: T0 + MIN
      })
    }
  })

  it('caps even a huge server hint at 15 minutes', () => {
    expect(onRateLimited(ok, T0, 24 * 3_600_000)).toEqual({
      phase: 'throttled',
      level: 1,
      until: T0 + THROTTLE_MAX_MS
    })
  })

  it('a success resets to ok; any other failure changes nothing', () => {
    const throttled = onRateLimited(ok, T0, null)
    expect(onSuccess(throttled)).toEqual({ phase: 'ok' })
    expect(onOtherFailure(throttled)).toBe(throttled)
  })

  it('isCoolingDown is true strictly before `until`', () => {
    const state = onRateLimited(ok, T0, null)
    expect(isCoolingDown(state, T0)).toBe(true)
    expect(isCoolingDown(state, T0 + MIN - 1)).toBe(true)
    expect(isCoolingDown(state, T0 + MIN)).toBe(false)
    expect(isCoolingDown(ok, T0)).toBe(false)
  })
})

describe('ThrottleTracker', () => {
  it('keeps providers independent', () => {
    const tracker = new ThrottleTracker()
    tracker.rateLimited('a', T0, null)
    tracker.rateLimited('a', T0 + MIN, null)
    tracker.rateLimited('b', T0, 300_000)
    expect(tracker.get('a')).toMatchObject({ level: 2 })
    expect(tracker.get('b')).toMatchObject({ level: 1, until: T0 + 300_000 })
    expect(tracker.remainingMs('c', T0)).toBe(0)
    tracker.succeeded('a')
    expect(tracker.get('a')).toEqual({ phase: 'ok' })
    expect(tracker.get('b')).toMatchObject({ level: 1 })
  })

  it('snapshots only live cooldowns, as bare {level, until}', () => {
    const tracker = new ThrottleTracker()
    tracker.rateLimited('live', T0, null)
    tracker.rateLimited('over', T0 - 10 * MIN, null)
    expect(tracker.snapshot(T0)).toEqual({ live: { level: 1, until: T0 + MIN } })
  })

  it('hydrate replaces everything', () => {
    const tracker = new ThrottleTracker()
    tracker.rateLimited('old', T0, null)
    tracker.hydrate({ fresh: { level: 3, until: T0 + 5 * MIN } })
    expect(tracker.get('old')).toEqual({ phase: 'ok' })
    expect(tracker.remainingMs('fresh', T0)).toBe(5 * MIN)
  })
})

// ---------------------------------------------------------------------------
// The cooldown file
// ---------------------------------------------------------------------------

describe('cooldown file', () => {
  let dir: string
  let file: string
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ledge-cooldown-'))
    file = path.join(dir, COOLDOWN_FILE_NAME)
  })
  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true })
  })

  it('round-trips live entries', () => {
    expect(writeCooldowns(file, { claude: { level: 2, until: T0 + 2 * MIN } })).toBe(true)
    expect(readCooldowns(file, T0)).toEqual({ claude: { level: 2, until: T0 + 2 * MIN } })
  })

  it('writes nothing but level and until — no reading, number or token can reach disk', () => {
    const rich = {
      level: 1,
      until: T0 + MIN,
      ringPercent: 83,
      accessToken: 'secret-token-value'
    } as unknown as { level: number; until: number }
    writeCooldowns(file, { claude: rich })
    const raw = fs.readFileSync(file, 'utf8')
    expect(raw).not.toContain('secret-token-value')
    expect(raw).not.toContain('83')
    expect(JSON.parse(raw)).toEqual({
      version: 1,
      providers: { claude: { level: 1, until: T0 + MIN } }
    })
  })

  it('leaves no temp file behind', () => {
    writeCooldowns(file, { claude: { level: 1, until: T0 + MIN } })
    expect(fs.readdirSync(dir)).toEqual([COOLDOWN_FILE_NAME])
  })

  it('a missing file is an empty cooldown', () => {
    expect(readCooldowns(file, T0)).toEqual({})
  })

  it.each([
    ['empty', ''],
    ['garbage', 'not json at all'],
    ['truncated', '{"version":1,"providers":{"claude":{"level":2,"unt'],
    ['wrong shape', '[1,2,3]'],
    ['null', 'null'],
    ['wrong version', JSON.stringify({ version: 99, providers: { a: { level: 1, until: T0 + MIN } } })],
    ['providers not an object', JSON.stringify({ version: 1, providers: [] })]
  ])('a %s file is an empty cooldown and does not throw', (_name, contents) => {
    fs.writeFileSync(file, contents)
    expect(() => readCooldowns(file, T0)).not.toThrow()
    expect(readCooldowns(file, T0)).toEqual({})
  })

  it('a directory or an oversized file where the file should be is an empty cooldown', () => {
    fs.mkdirSync(file)
    expect(readCooldowns(file, T0)).toEqual({})
    fs.rmdirSync(file)
    fs.writeFileSync(file, 'x'.repeat(70 * 1024))
    expect(readCooldowns(file, T0)).toEqual({})
  })

  it('drops expired and malformed entries but keeps the valid ones', () => {
    const parsed = parseCooldowns(
      {
        version: 1,
        providers: {
          live: { level: 2, until: T0 + MIN },
          over: { level: 1, until: T0 - 1 },
          exactly: { level: 1, until: T0 },
          lvl0: { level: 0, until: T0 + MIN },
          frac: { level: 1.5, until: T0 + MIN },
          neg: { level: -1, until: T0 + MIN },
          str: { level: '2', until: T0 + MIN },
          inf: { level: 1, until: Number.POSITIVE_INFINITY },
          missing: { level: 1 },
          junk: 'nope',
          '': { level: 1, until: T0 + MIN }
        }
      },
      T0
    )
    expect(parsed).toEqual({ live: { level: 2, until: T0 + MIN } })
  })

  it('a doctored `until` cannot hold a provider longer than the real ceiling', () => {
    const parsed = parseCooldowns(
      { version: 1, providers: { claude: { level: 1, until: T0 + 30 * 24 * 60 * MIN } } },
      T0
    )
    expect(parsed.claude).toEqual({ level: 1, until: T0 + THROTTLE_MAX_MS })
  })

  it('a failed write returns false and never throws', () => {
    const blocker = path.join(dir, 'file-not-dir')
    fs.writeFileSync(blocker, 'x')
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      expect(writeCooldowns(path.join(blocker, 'nested', COOLDOWN_FILE_NAME), {})).toBe(false)
    } finally {
      spy.mockRestore()
    }
  })
})

// ---------------------------------------------------------------------------
// The cache: where the invariants are enforced
// ---------------------------------------------------------------------------

type Outcome =
  | { kind: 'ok' }
  | { kind: '429'; retryAfter?: string }
  | { kind: 'other' }

/** A provider scripted to answer a fixed outcome, counting every call. */
function scripted(id = 'p'): {
  provider: QuotaProvider
  calls: () => number
  next: (outcome: Outcome) => void
} {
  let calls = 0
  let outcome: Outcome = { kind: 'ok' }
  const provider: QuotaProvider = {
    id,
    displayName: id,
    ttlMs: MIN,
    async read(ctx: ReadContext): Promise<QuotaReading> {
      calls += 1
      const base = {
        providerId: id,
        displayName: id,
        now: ctx.now,
        alertThreshold: ctx.alertThreshold
      }
      if (outcome.kind === 'ok') {
        return makeReading({
          ...base,
          state: 'ok',
          session: makeWindow('5h session', 40, null)
        })
      }
      if (outcome.kind === 'other') {
        return makeReading({ ...base, state: 'error', message: 'Usage endpoint unavailable (HTTP 500)' })
      }
      return rateLimited(
        makeReading({ ...base, state: 'error', message: RATE_LIMITED_MESSAGE }),
        { headers: outcome.retryAfter === undefined ? {} : { 'retry-after': outcome.retryAfter } },
        ctx.now
      )
    }
  }
  return { provider, calls: () => calls, next: (o) => (outcome = o) }
}

function ctxAt(now: number): ReadContext {
  return { platform: {} as unknown as PlatformAdapter, alertThreshold: 80, now }
}

const retryAtOf = (reading: QuotaReading): number => Date.parse(reading.rateLimit!.retryAt!)

describe('ReadingCache — 429 handling', () => {
  it('turns a 429 into a rate-limited reading with no numbers, ending at the first rung', async () => {
    const cache = new ReadingCache()
    const { provider, next } = scripted()
    next({ kind: '429' })
    const reading = await cache.read(provider, ctxAt(T0))

    expect(reading.state).toBe('error')
    expect(reading.rateLimit).toEqual({ retryAt: new Date(T0 + MIN).toISOString() })
    expect(reading.ringPercent).toBeNull()
    expect(reading.session).toBeNull()
    expect(reading.weekly).toBeNull()
    expect(cache.throttleLevel('p')).toBe(1)
  })

  it('respects retry-after: 120 and ignores retry-after: 0', async () => {
    const cache = new ReadingCache()
    const a = scripted('a')
    const b = scripted('b')
    a.next({ kind: '429', retryAfter: '120' })
    b.next({ kind: '429', retryAfter: '0' })
    const [ra, rb] = await Promise.all([
      cache.read(a.provider, ctxAt(T0)),
      cache.read(b.provider, ctxAt(T0))
    ])
    expect(retryAtOf(ra!)).toBe(T0 + 120_000)
    expect(retryAtOf(rb!)).toBe(T0 + MIN)
  })

  it('respects an HTTP-date retry-after', async () => {
    const cache = new ReadingCache()
    const { provider, next } = scripted()
    next({ kind: '429', retryAfter: new Date(T0 + 5 * MIN).toUTCString() })
    expect(retryAtOf(await cache.read(provider, ctxAt(T0)))).toBe(T0 + 5 * MIN)
  })

  it('(1) sends no request during the cooldown — not even a forced refresh', async () => {
    const cache = new ReadingCache()
    const { provider, calls, next } = scripted()
    next({ kind: '429' })
    const first = await cache.read(provider, ctxAt(T0))
    expect(calls()).toBe(1)

    for (const force of [false, true, true, false]) {
      const during = await cache.read(provider, ctxAt(T0 + 30_000), { force })
      expect(during.rateLimit?.retryAt).toBe(first.rateLimit?.retryAt)
      expect(during.ringPercent).toBeNull()
    }
    // One millisecond before the end is still inside it.
    await cache.read(provider, ctxAt(T0 + MIN - 1), { force: true })
    expect(calls()).toBe(1)

    // At `until` the gate opens, and force goes through again.
    next({ kind: 'ok' })
    const after = await cache.read(provider, ctxAt(T0 + MIN), { force: true })
    expect(calls()).toBe(2)
    expect(after.state).toBe('ok')
  })

  it('(1) a forced refresh still skips the normal poll schedule when not throttled', async () => {
    const cache = new ReadingCache()
    const { provider, calls } = scripted()
    await cache.read(provider, ctxAt(T0))
    await cache.read(provider, ctxAt(T0 + 1_000))
    expect(calls()).toBe(1) // cached
    await cache.read(provider, ctxAt(T0 + 2_000), { force: true })
    expect(calls()).toBe(2) // force bypasses the TTL, as before
  })

  it('(2)(3) climbs 60s → 120s → 240s … and stops at 15 minutes', async () => {
    const cache = new ReadingCache()
    const { provider, next } = scripted()
    next({ kind: '429' })
    let now = T0
    const waits: number[] = []
    for (let i = 0; i < 8; i++) {
      const reading = await cache.read(provider, ctxAt(now), { force: true })
      waits.push(retryAtOf(reading) - now)
      expect(cache.throttleLevel('p')).toBe(i + 1)
      now = retryAtOf(reading) // the instant the gate opens
    }
    expect(waits).toEqual([60, 120, 240, 480, 900, 900, 900, 900].map((s) => s * 1000))
  })

  it('(3) resets to level 0 on the first success; the next 429 starts at 60s again', async () => {
    const cache = new ReadingCache()
    const { provider, next } = scripted()
    let now = T0
    next({ kind: '429' })
    for (let i = 0; i < 3; i++) {
      const r = await cache.read(provider, ctxAt(now))
      now = retryAtOf(r)
    }
    expect(cache.throttleLevel('p')).toBe(3)

    next({ kind: 'ok' })
    const ok = await cache.read(provider, ctxAt(now))
    expect(ok.state).toBe('ok')
    expect(ok.rateLimit).toBeUndefined()
    expect(cache.throttleLevel('p')).toBe(0)

    next({ kind: '429' })
    now += 10 * MIN
    const again = await cache.read(provider, ctxAt(now), { force: true })
    expect(retryAtOf(again) - now).toBe(MIN)
    expect(cache.throttleLevel('p')).toBe(1)
  })

  it('(3) another failure leaves the throttle level alone and uses the old backoff', async () => {
    const cache = new ReadingCache()
    const { provider, calls, next } = scripted()
    let now = T0
    next({ kind: '429' })
    now = retryAtOf(await cache.read(provider, ctxAt(now)))
    expect(cache.throttleLevel('p')).toBe(1)
    expect(cache.failureCount('p')).toBe(0) // a throttle is not a failure

    next({ kind: 'other' })
    const failed = await cache.read(provider, ctxAt(now))
    expect(failed.rateLimit).toBeUndefined()
    expect(cache.throttleLevel('p')).toBe(1) // unchanged: not reset, not raised
    expect(cache.failureCount('p')).toBe(1)

    // The next 429 therefore continues the ladder rather than restarting it.
    next({ kind: '429' })
    now += MAX_BACKOFF_MS
    const second = await cache.read(provider, ctxAt(now), { force: true })
    expect(cache.throttleLevel('p')).toBe(2)
    expect(retryAtOf(second) - now).toBe(2 * MIN)
    expect(calls()).toBe(3)
  })

  it('(3) other failures still back off exponentially to 5 minutes, unaffected by throttling', async () => {
    const cache = new ReadingCache()
    const { provider, calls, next } = scripted()
    next({ kind: 'other' })
    let now = T0
    for (let i = 0; i < 6; i++) {
      await cache.read(provider, ctxAt(now))
      now += MAX_BACKOFF_MS // always past the backoff window
    }
    expect(cache.failureCount('p')).toBe(6)
    expect(cache.throttleLevel('p')).toBe(0)
    expect(calls()).toBe(6)
    // Inside the window nothing is read; this is the old, unchanged behaviour.
    await cache.read(provider, ctxAt(now))
    expect(calls()).toBe(7)
    await cache.read(provider, ctxAt(now + 1))
    expect(calls()).toBe(7)
  })

  it('a throttle does not feed the failure count, so the two schedules cannot compound', async () => {
    const cache = new ReadingCache()
    const { provider, next } = scripted()
    next({ kind: '429' })
    let now = T0
    for (let i = 0; i < 4; i++) now = retryAtOf(await cache.read(provider, ctxAt(now)))
    expect(cache.failureCount('p')).toBe(0)
  })

  it('a provider claiming ok AND a rate limit is read as ok: the flag is dropped', async () => {
    const cache = new ReadingCache()
    const liar: QuotaProvider = {
      id: 'liar',
      displayName: 'liar',
      ttlMs: MIN,
      read: async (ctx) => ({
        ...makeReading({
          providerId: 'liar',
          displayName: 'liar',
          state: 'ok',
          session: makeWindow('5h', 10, null),
          now: ctx.now,
          alertThreshold: 80
        }),
        rateLimit: { retryAt: new Date(ctx.now + MIN).toISOString() }
      })
    }
    const reading = await cache.read(liar, ctxAt(T0))
    expect(reading.rateLimit).toBeUndefined()
    expect(cache.throttleLevel('liar')).toBe(0)
  })

  it('keeps one provider\'s throttle away from the others', async () => {
    const cache = new ReadingCache()
    const hot = scripted('hot')
    const calm = scripted('calm')
    hot.next({ kind: '429' })
    await cache.read(hot.provider, ctxAt(T0))
    const calmReading = await cache.read(calm.provider, ctxAt(T0 + 1_000), { force: true })
    expect(calmReading.state).toBe('ok')
    expect(calm.calls()).toBe(1)
    expect(cache.throttleLevel('calm')).toBe(0)
  })

  it('concurrent callers share one read and one throttle step', async () => {
    const cache = new ReadingCache()
    const { provider, calls, next } = scripted()
    next({ kind: '429' })
    await Promise.all([
      cache.read(provider, ctxAt(T0), { force: true }),
      cache.read(provider, ctxAt(T0), { force: true }),
      cache.read(provider, ctxAt(T0), { force: true })
    ])
    expect(calls()).toBe(1)
    expect(cache.throttleLevel('p')).toBe(1)
  })

  it('(4) reports changes — and only changes — to the persistence hook', async () => {
    const cache = new ReadingCache()
    const saved: Array<Record<string, { level: number; until: number }>> = []
    cache.setThrottlePersistence((entries) => saved.push(entries))
    const { provider, next } = scripted()

    next({ kind: '429' })
    let now = T0
    now = retryAtOf(await cache.read(provider, ctxAt(now)))
    await cache.read(provider, ctxAt(now - 1), { force: true }) // cooling: no change
    now = retryAtOf(await cache.read(provider, ctxAt(now)))
    next({ kind: 'ok' })
    await cache.read(provider, ctxAt(now))

    expect(saved).toEqual([
      { p: { level: 1, until: T0 + MIN } },
      { p: { level: 2, until: T0 + MIN + 2 * MIN } },
      {}
    ])
  })

  it('a persistence hook that throws cannot fail the read', async () => {
    const cache = new ReadingCache()
    cache.setThrottlePersistence(() => {
      throw new Error('disk full')
    })
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const { provider, next } = scripted()
      next({ kind: '429' })
      const reading = await cache.read(provider, ctxAt(T0))
      expect(reading.rateLimit).toBeDefined()
    } finally {
      spy.mockRestore()
    }
  })

  it('hydrated cooldowns hold a provider that has never been read', async () => {
    const cache = new ReadingCache()
    cache.hydrateThrottles({ p: { level: 2, until: T0 + 2 * MIN } })
    const { provider, calls } = scripted()
    const reading = await cache.read(provider, ctxAt(T0), { force: true })
    expect(calls()).toBe(0)
    expect(reading.rateLimit?.retryAt).toBe(new Date(T0 + 2 * MIN).toISOString())
    expect(reading.ringPercent).toBeNull()
    expect(cache.throttleLevel('p')).toBe(2)
  })

  it('a randomised event sequence never breaks the invariants', async () => {
    // Small deterministic PRNG so a failure is reproducible.
    let seed = 0x2f6e2b1
    const rand = (n: number): number => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
      return seed % n
    }
    const ladder = (level: number): number => Math.min(MIN * 2 ** (level - 1), THROTTLE_MAX_MS)

    for (let run = 0; run < 120; run++) {
      const cache = new ReadingCache()
      const { provider, calls, next } = scripted()
      let now = T0
      // The reference model, written from the spec rather than from the code.
      let level = 0
      let until = 0

      for (let step = 0; step < 40; step++) {
        now += [0, 20_000, 61_000, 5 * MIN, 20 * MIN][rand(5)]!
        const force = rand(2) === 0
        const roll = rand(10)
        const outcome: Outcome =
          roll < 5
            ? { kind: '429', retryAfter: ['0', '30', '120', '4000', 'junk', undefined][rand(6)] }
            : roll < 8
              ? { kind: 'ok' }
              : { kind: 'other' }
        next(outcome)
        const before = calls()
        const reading = await cache.read(provider, ctxAt(now), { force })

        if (until > now) {
          // (1) inside a cooldown: nothing is sent, force or not.
          expect(calls()).toBe(before)
          expect(reading.rateLimit?.retryAt).toBe(new Date(until).toISOString())
          expect(reading.ringPercent).toBeNull()
          continue
        }
        if (calls() === before) continue // the normal poll schedule held it back

        if (outcome.kind === '429') {
          level += 1
          const hint =
            outcome.retryAfter === '30'
              ? 30_000
              : outcome.retryAfter === '120'
                ? 120_000
                : outcome.retryAfter === '4000'
                  ? 4_000_000
                  : 0
          until = now + Math.min(Math.max(ladder(level), hint), THROTTLE_MAX_MS)
          expect(reading.rateLimit?.retryAt).toBe(new Date(until).toISOString())
        } else if (outcome.kind === 'ok') {
          level = 0
          until = 0
          expect(reading.rateLimit).toBeUndefined()
        } else {
          expect(reading.rateLimit).toBeUndefined() // level untouched
        }
        expect(cache.throttleLevel('p')).toBe(level)
        if (reading.rateLimit) {
          // never numbers on a throttled reading
          expect(reading.session).toBeNull()
          expect(reading.ringPercent).toBeNull()
        }
      }
    }
  })
})

// ---------------------------------------------------------------------------
// Honesty: what a throttled provider is allowed to show
// ---------------------------------------------------------------------------

describe('Honesty rule under a throttle', () => {
  const good = (now: number): QuotaReading =>
    makeReading({
      providerId: 'p',
      displayName: 'p',
      state: 'ok',
      session: makeWindow('5h session', 62, null),
      now,
      alertThreshold: 80
    })
  const throttled = (now: number, until: number): QuotaReading => ({
    ...makeReading({
      providerId: 'p',
      displayName: 'p',
      state: 'error',
      message: RATE_LIMITED_MESSAGE,
      now,
      alertThreshold: 80
    }),
    rateLimit: { retryAt: new Date(until).toISOString() }
  })

  it('keeps a recent real number behind a 429, marked stale, with the retry time', () => {
    const merged = keepLastKnown([good(T0)], [throttled(T0 + MIN, T0 + 2 * MIN)], T0 + MIN)
    expect(merged[0]).toMatchObject({
      state: 'ok',
      stale: true,
      ringPercent: 62,
      rateLimit: { retryAt: new Date(T0 + 2 * MIN).toISOString() }
    })
  })

  it('does not stretch STALE_TTL_MS: past it the number goes and the throttle shows alone', () => {
    const late = T0 + STALE_TTL_MS + 1
    const merged = keepLastKnown([good(T0)], [throttled(late, late + MIN)], late)
    expect(merged[0]!.state).toBe('error')
    expect(merged[0]!.ringPercent).toBeNull()
    expect(merged[0]!.stale).toBe(false)
    expect(merged[0]!.rateLimit).toBeDefined()
  })

  it('never invents a number when there was none', () => {
    const merged = keepLastKnown(null, [throttled(T0, T0 + MIN)], T0)
    expect(merged[0]!.ringPercent).toBeNull()
    expect(merged[0]!.session).toBeNull()
  })

  it('a later non-throttle failure drops the retained reading\'s old rate limit', () => {
    const retained = keepLastKnown([good(T0)], [throttled(T0 + MIN, T0 + 2 * MIN)], T0 + MIN)
    const failure = makeReading({
      providerId: 'p',
      displayName: 'p',
      state: 'error',
      message: 'offline',
      now: T0 + 3 * MIN,
      alertThreshold: 80
    })
    const next = keepLastKnown(retained, [failure], T0 + 3 * MIN)
    expect(next[0]!.stale).toBe(true)
    expect(next[0]!.message).toBe('offline')
    expect(next[0]!.rateLimit).toBeUndefined()
  })

  it('a fresh ok reading clears any rate limit', () => {
    const retained = keepLastKnown([good(T0)], [throttled(T0 + MIN, T0 + 2 * MIN)], T0 + MIN)
    const next = keepLastKnown(retained, [good(T0 + 3 * MIN)], T0 + 3 * MIN)
    expect(next[0]!.stale).toBe(false)
    expect(next[0]!.rateLimit).toBeUndefined()
  })

  it('the fingerprint sees a moved or new rate limit, so the row repaints', () => {
    const plain = good(T0)
    const a = { ...plain, rateLimit: { retryAt: new Date(T0 + MIN).toISOString() } }
    const b = { ...plain, rateLimit: { retryAt: new Date(T0 + 2 * MIN).toISOString() } }
    expect(readingFingerprint(a)).not.toBe(readingFingerprint(plain))
    expect(readingFingerprint(a)).not.toBe(readingFingerprint(b))
    expect(readingFingerprint(a)).toBe(readingFingerprint({ ...a }))
  })
})

// ---------------------------------------------------------------------------
// Providers
// ---------------------------------------------------------------------------

describe('rateLimited helper', () => {
  const base = (): QuotaReading =>
    makeReading({
      providerId: 'p',
      displayName: 'p',
      state: 'error',
      message: RATE_LIMITED_MESSAGE,
      now: T0,
      alertThreshold: 80
    })

  it('hands the provider a hint only when Retry-After is usable', () => {
    const hint = (headers?: Record<string, string>): string | null | undefined =>
      rateLimited(base(), { headers }, T0).rateLimit?.retryAt
    expect(hint({ 'retry-after': '120' })).toBe(new Date(T0 + 120_000).toISOString())
    expect(hint({ 'retry-after': new Date(T0 + 90_000).toUTCString() })).toBe(
      new Date(T0 + 90_000).toISOString()
    )
    expect(hint({ 'retry-after': '0' })).toBeNull()
    expect(hint({ 'retry-after': 'soon' })).toBeNull()
    expect(hint({})).toBeNull()
    expect(hint(undefined)).toBeNull() // a mock or an old client with no headers
  })

  it('always yields an error reading with no numbers, whatever it was given', () => {
    const withNumbers = makeReading({
      providerId: 'p',
      displayName: 'p',
      state: 'error',
      now: T0,
      alertThreshold: 80
    })
    const out = rateLimited(withNumbers, { headers: {} }, T0)
    expect(out.state).toBe('error')
    expect(out.ringPercent).toBeNull()
    expect(out.rateLimit).toEqual({ retryAt: null })
  })
})

describe('providers answer 429 as a throttle', () => {
  const plat = {} as unknown as PlatformAdapter

  it('claude', async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ledge-claude-429-'))
    try {
      fs.writeFileSync(
        path.join(home, '.credentials.json'),
        JSON.stringify({ claudeAiOauth: { accessToken: 'tok', expiresAt: 4_102_444_800_000 } })
      )
      const platform = {
        paths: { claudeHome: () => home },
        readSecret: async () => ({ ok: false, reason: 'not-found' })
      } as unknown as PlatformAdapter
      httpMock.mockResolvedValue({ status: 429, json: null, headers: { 'retry-after': '120' } })
      const reading = await claudeProvider.read({ platform, alertThreshold: 80, now: T0 })
      expect(reading.state).toBe('error')
      expect(reading.ringPercent).toBeNull()
      expect(reading.rateLimit?.retryAt).toBe(new Date(T0 + 120_000).toISOString())
    } finally {
      fs.rmSync(home, { recursive: true, force: true })
    }
  })

  it('deepseek', async () => {
    const saved = process.env.DEEPSEEK_API_KEY
    process.env.DEEPSEEK_API_KEY = 'sk-test-not-real'
    try {
      httpMock.mockResolvedValue({ status: 429, json: null, headers: { 'retry-after': '0' } })
      const reading = await deepseekProvider.read({ platform: plat, alertThreshold: 80, now: T0 })
      expect(reading.rateLimit).toEqual({ retryAt: null })
      expect(reading.balance ?? null).toBeNull()
    } finally {
      if (saved === undefined) delete process.env.DEEPSEEK_API_KEY
      else process.env.DEEPSEEK_API_KEY = saved
    }
  })

  it('custom http', async () => {
    httpMock.mockResolvedValue({ status: 429, json: null, headers: {} })
    const reading = await createCustomProvider(customConfig()).read({
      platform: plat,
      alertThreshold: 80,
      now: T0
    })
    expect(reading.rateLimit).toEqual({ retryAt: null })
    expect(reading.ringPercent).toBeNull()
  })

  it('an older mock that returns no headers at all still reads as a throttle', async () => {
    httpMock.mockResolvedValue({ status: 429, json: null })
    const reading = await createCustomProvider(customConfig()).read({
      platform: plat,
      alertThreshold: 80,
      now: T0
    })
    expect(reading.rateLimit).toEqual({ retryAt: null })
  })

  it('every provider that calls httpsRequest has a 429 path through `rateLimited`', () => {
    // Structural guard: a new provider that talks HTTP but forgets 429 would
    // quietly regress that provider to the old "outage" handling.
    const dir = path.resolve(__dirname, '../electron/features/quota/providers')
    const offenders = fs
      .readdirSync(dir)
      .filter((name) => name.endsWith('.ts'))
      .filter((name) => {
        const source = fs.readFileSync(path.join(dir, name), 'utf8')
        return source.includes('httpsRequest(') && !source.includes('rateLimited(')
      })
    expect(offenders).toEqual([])
  })
})

// ---------------------------------------------------------------------------
// The engine, end to end, including restarts
// ---------------------------------------------------------------------------

function customConfig(overrides: Partial<CustomProviderConfig> = {}): CustomProviderConfig {
  return {
    id: 'custom_http',
    name: 'Relay',
    mode: 'http',
    shape: 'percent',
    command: '',
    url: 'https://gateway.example.com/quota',
    token: '',
    jsonPath: 'quota',
    manualSessionPercent: null,
    manualWeeklyPercent: null,
    manualBalance: null,
    currency: 'USD',
    ...overrides
  }
}

describe('quota engine — cooldown across refreshes and restarts', () => {
  const allOff = {
    codex: false,
    claude: false,
    gemini: false,
    cursor: false,
    opencode: false,
    grok: false,
    deepseek: false
  }
  let dir: string
  let file: string
  let now: number

  const settings = (): GaugeSettings => ({
    ...DEFAULT_SETTINGS.gauge,
    enabledProviders: allOff,
    customProviders: [customConfig()]
  })
  const boot = (cooldownFile: string | null = file): void =>
    configureQuota({
      platform: {} as unknown as PlatformAdapter,
      getSettings: settings,
      now: () => now,
      cooldownFile
    })

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ledge-engine-429-'))
    file = path.join(dir, COOLDOWN_FILE_NAME)
    now = T0
    vi.spyOn(console, 'error').mockImplementation(() => {})
  })
  afterEach(() => {
    vi.restoreAllMocks()
    fs.rmSync(dir, { recursive: true, force: true })
  })

  it('(4) the manual Refresh button cannot fire through a cooldown', async () => {
    httpMock.mockResolvedValue({ status: 429, json: null, headers: { 'retry-after': '120' } })
    boot()
    const first = (await refresh({ force: true })).readings[0]!
    expect(httpMock).toHaveBeenCalledTimes(1)
    expect(first.rateLimit?.retryAt).toBe(new Date(T0 + 120_000).toISOString())
    expect(first.ringPercent).toBeNull()

    for (let i = 0; i < 5; i++) {
      now += 10_000
      const again = (await refresh({ force: true })).readings[0]!
      expect(again.rateLimit?.retryAt).toBe(first.rateLimit?.retryAt)
    }
    expect(httpMock).toHaveBeenCalledTimes(1)
  })

  it('(5) the cooldown survives a restart, and the file holds only level and until', async () => {
    httpMock.mockResolvedValue({ status: 429, json: { quota: 91 }, headers: { 'retry-after': '120' } })
    boot()
    await refresh({ force: true })
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual({
      version: 1,
      providers: { custom_http: { level: 1, until: T0 + 120_000 } }
    })
    expect(fs.readFileSync(file, 'utf8')).not.toContain('91')

    // Restart: a fresh engine, an empty in-memory cache, the same file.
    resetQuotaEngine()
    now += 30_000
    boot()
    const after = (await refresh({ force: true })).readings[0]!
    expect(httpMock).toHaveBeenCalledTimes(1) // nothing was sent
    expect(after.rateLimit?.retryAt).toBe(new Date(T0 + 120_000).toISOString())
    expect(after.ringPercent).toBeNull() // and no number is invented for it

    // Once the wait is over the provider is read, and a success clears the file.
    now = T0 + 120_000
    httpMock.mockResolvedValue({ status: 200, json: { quota: 33 }, headers: {} })
    const healthy = (await refresh({ force: true })).readings[0]!
    expect(httpMock).toHaveBeenCalledTimes(2)
    expect(healthy.ringPercent).toBe(33)
    expect(healthy.rateLimit).toBeUndefined()
    expect(JSON.parse(fs.readFileSync(file, 'utf8')).providers).toEqual({})
  })

  it('(5) the level survives a restart, so the next 429 keeps climbing', async () => {
    httpMock.mockResolvedValue({ status: 429, json: null, headers: {} })
    boot()
    await refresh({ force: true }) // level 1, 60s
    now += MIN
    await refresh({ force: true }) // level 2, 120s
    const until = now + 2 * MIN
    expect(httpMock).toHaveBeenCalledTimes(2)

    // Restart while still cooling: nothing is sent, and the level is remembered.
    resetQuotaEngine()
    now = until - 30_000
    boot()
    await refresh({ force: true })
    expect(httpMock).toHaveBeenCalledTimes(2)

    // After the wait the third 429 is level 3 (240s), not a fresh level 1.
    now = until
    const reading = (await refresh({ force: true })).readings[0]!
    expect(httpMock).toHaveBeenCalledTimes(3)
    expect(reading.rateLimit?.retryAt).toBe(new Date(until + 4 * MIN).toISOString())
  })

  it('(5) a cooldown that ended while the app was closed is dropped', async () => {
    httpMock.mockResolvedValue({ status: 429, json: null, headers: {} })
    boot()
    await refresh({ force: true })
    resetQuotaEngine()
    now += 3_600_000
    httpMock.mockResolvedValue({ status: 200, json: { quota: 12 }, headers: {} })
    boot()
    const reading = (await refresh({ force: true })).readings[0]!
    expect(reading.ringPercent).toBe(12)
    expect(reading.rateLimit).toBeUndefined()
  })

  it.each([
    ['garbage', 'this is not json'],
    ['truncated', '{"version":1,"providers":{"custom_http":{"level":'],
    ['empty', ''],
    ['wrong shape', '"a string"']
  ])('(5) a %s cooldown file does not crash the engine or block reading', async (_n, contents) => {
    fs.writeFileSync(file, contents)
    httpMock.mockResolvedValue({ status: 200, json: { quota: 25 }, headers: {} })
    boot()
    const reading = (await refresh({ force: true })).readings[0]!
    expect(reading.ringPercent).toBe(25)
    expect(httpMock).toHaveBeenCalledTimes(1)
  })

  it('an unwritable cooldown file loses the memory, never the refresh', async () => {
    httpMock.mockResolvedValue({ status: 429, json: null, headers: {} })
    boot(path.join(dir, 'blocked', 'nested', COOLDOWN_FILE_NAME))
    fs.writeFileSync(path.join(dir, 'blocked'), 'a file where a directory should be')
    const reading = (await refresh({ force: true })).readings[0]!
    expect(reading.rateLimit).toBeDefined()
    // Still held in memory for this run.
    await refresh({ force: true })
    expect(httpMock).toHaveBeenCalledTimes(1)
  })

  it('persists nothing when persistence is switched off', async () => {
    httpMock.mockResolvedValue({ status: 429, json: null, headers: {} })
    boot(null)
    await refresh({ force: true })
    expect(fs.existsSync(file)).toBe(false)
  })

  it('(Honesty) shows the last real number stale during the cooldown, then drops it at the TTL', async () => {
    httpMock.mockResolvedValue({ status: 200, json: { quota: 40 }, headers: {} })
    boot()
    expect((await refresh({ force: true })).readings[0]!.ringPercent).toBe(40)

    now += 2 * MIN
    httpMock.mockResolvedValue({ status: 429, json: null, headers: { 'retry-after': '120' } })
    const throttled = (await refresh({ force: true })).readings[0]!
    expect(throttled).toMatchObject({ state: 'ok', stale: true, ringPercent: 40 })
    expect(throttled.rateLimit?.retryAt).toBe(new Date(now + 120_000).toISOString())

    // Still cooling, still inside the TTL: same stale number, no request.
    const calls = httpMock.mock.calls.length
    now += 30_000
    const during = (await refresh({ force: true })).readings[0]!
    expect(httpMock.mock.calls.length).toBe(calls)
    expect(during).toMatchObject({ stale: true, ringPercent: 40 })

    // Past STALE_TTL_MS since the number was observed: it must go. The wait
    // is over by then, so the provider is read and throttled again.
    now = T0 + STALE_TTL_MS + 1
    const expired = (await refresh({ force: true })).readings[0]!
    expect(expired.ringPercent).toBeNull()
    expect(expired.stale).toBe(false)
    expect(expired.state).toBe('error')
    expect(expired.rateLimit).toBeDefined()
  })
})
