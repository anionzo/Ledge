/**
 * HTTP 429 as a throttle, not an outage.
 *
 * The idea is agent-notch's (`8d2b234`, `b7a09c7`), rewritten as a small state
 * machine so the rules are checkable rather than scattered across `if`s.
 *
 * One independent machine per provider:
 *
 *     ok ──429──▶ throttled(level 1, until)
 *     throttled ──until passes, next read is 429──▶ throttled(level+1, until')
 *     throttled ──until passes, next read is ok───▶ ok          (level resets)
 *     throttled ──any other failure────────────────▶ unchanged  (level kept)
 *
 * Invariants, each enforced below and exercised in `tests/quotaThrottle.test.ts`:
 *
 *  1. While `now < until` NO request goes to the provider — the manual
 *     `force` refresh included. (`isCoolingDown` is the only gate, and
 *     `ReadingCache.read` consults it before anything else.)
 *  2. `until` is at least `now + ladder(level)` and at most `now + 15 min`;
 *     a server `Retry-After` can lengthen the wait up to that ceiling, never
 *     shorten it below the ladder. `Retry-After: 0` carries no information.
 *  3. `level` only ever rises by one per 429 and falls to ok on a success.
 *     A non-429 failure neither raises nor lowers it.
 *  4. What is persisted is `{level, until}` and nothing else: no reading, no
 *     token, no quota figure.
 */

/** First rung of the ladder: the wait after a provider's first 429. */
export const THROTTLE_BASE_MS = 60_000
/** Longest a throttle may hold a provider, whatever the server asked for. */
export const THROTTLE_MAX_MS = 15 * 60_000

export type ThrottleState =
  | { phase: 'ok' }
  | { phase: 'throttled'; level: number; until: number }

export const THROTTLE_OK: ThrottleState = { phase: 'ok' }

/**
 * The ladder: level 1 → 60 s, 2 → 120 s, 3 → 240 s, …, capped at 15 min.
 * Non-integer or sub-1 levels are treated as 1 so a corrupt value cannot
 * produce a zero or negative wait.
 */
export function throttleStepMs(level: number): number {
  const n = Number.isInteger(level) && level > 0 ? level : 1
  // The exponent is bounded so `2 ** n` cannot overflow into Infinity.
  const exponent = Math.min(n - 1, 20)
  return Math.min(THROTTLE_BASE_MS * 2 ** exponent, THROTTLE_MAX_MS)
}

/**
 * Parse a `Retry-After` header into a positive wait in ms, or null.
 *
 * Accepts delta-seconds (`120`) and an HTTP-date. Everything that carries no
 * usable wait — absent, `0`, negative, a date already past, garbage — is null,
 * so the caller falls back to its own ladder. `Retry-After: 0` in particular
 * is what Anthropic answers, and obeying it would invite an immediate retry
 * straight back into the limit.
 */
export function parseRetryAfter(value: string | null | undefined, now: number): number | null {
  if (typeof value !== 'string') return null
  const text = value.trim()
  if (!text) return null

  if (/^\d+$/.test(text)) {
    const seconds = Number(text)
    return Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : null
  }

  // A date has letters; reject bare numbers with signs or fractions ("-5",
  // "1.5") that Date.parse would otherwise read as a year.
  if (!/[A-Za-z]/.test(text)) return null
  const at = Date.parse(text)
  if (!Number.isFinite(at)) return null
  const delta = at - now
  return delta > 0 ? delta : null
}

/** True while the provider must not be contacted. */
export function isCoolingDown(state: ThrottleState, now: number): boolean {
  return state.phase === 'throttled' && state.until > now
}

/**
 * Transition on a 429. `hintMs` is the server's own wait (already validated by
 * `parseRetryAfter`), or null.
 */
export function onRateLimited(
  state: ThrottleState,
  now: number,
  hintMs: number | null
): ThrottleState {
  const level = state.phase === 'throttled' ? state.level + 1 : 1
  const hint = hintMs !== null && Number.isFinite(hintMs) && hintMs > 0 ? hintMs : 0
  const wait = Math.min(Math.max(throttleStepMs(level), hint), THROTTLE_MAX_MS)
  return { phase: 'throttled', level, until: now + wait }
}

/** Transition on the first successful read: the level resets. */
export function onSuccess(_state: ThrottleState): ThrottleState {
  return THROTTLE_OK
}

/** Any failure that is not a 429 leaves the throttle exactly as it was. */
export function onOtherFailure(state: ThrottleState): ThrottleState {
  return state
}

/** The persisted form of one throttled provider. */
export interface ThrottleEntry {
  level: number
  until: number
}

/**
 * Every provider's throttle state, keyed by provider id.
 *
 * Single writer: `ReadingCache`, whose reads for one provider are serialised
 * by its single-flight guard.
 */
export class ThrottleTracker {
  private states = new Map<string, ThrottleState>()

  get(providerId: string): ThrottleState {
    return this.states.get(providerId) ?? THROTTLE_OK
  }

  /** Milliseconds left on the cooldown, or 0 when the provider may be read. */
  remainingMs(providerId: string, now: number): number {
    const state = this.get(providerId)
    return isCoolingDown(state, now) && state.phase === 'throttled' ? state.until - now : 0
  }

  rateLimited(providerId: string, now: number, hintMs: number | null): ThrottleState {
    const next = onRateLimited(this.get(providerId), now, hintMs)
    this.set(providerId, next)
    return next
  }

  succeeded(providerId: string): void {
    this.set(providerId, onSuccess(this.get(providerId)))
  }

  otherFailure(providerId: string): void {
    this.set(providerId, onOtherFailure(this.get(providerId)))
  }

  private set(providerId: string, state: ThrottleState): void {
    if (state.phase === 'ok') this.states.delete(providerId)
    else this.states.set(providerId, state)
  }

  clear(): void {
    this.states.clear()
  }

  /**
   * The entries worth persisting: those still cooling down at `now`. An
   * expired cooldown is dropped on purpose — after a restart a provider whose
   * wait is over should simply be read, and a stale level would only make its
   * next hiccup more expensive.
   */
  snapshot(now: number): Record<string, ThrottleEntry> {
    const out: Record<string, ThrottleEntry> = {}
    for (const [id, state] of this.states) {
      if (state.phase === 'throttled' && state.until > now) {
        out[id] = { level: state.level, until: state.until }
      }
    }
    return out
  }

  /** Replace everything with previously persisted entries (already sanitised). */
  hydrate(entries: Record<string, ThrottleEntry>): void {
    this.states.clear()
    for (const [id, entry] of Object.entries(entries)) {
      this.states.set(id, { phase: 'throttled', level: entry.level, until: entry.until })
    }
  }
}
