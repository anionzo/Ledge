/**
 * Quota model for the Gauge panel.
 *
 * Ported from agent-notch's flat `scrapers.js`. The shape is deliberately
 * conservative: a provider that cannot prove a number reports `unknown` rather
 * than guessing, and the UI renders an em dash. Never invent a percentage.
 */

/** Provider ids that ship built in. Custom ones are `custom_<slug>`. */
export type BuiltinProviderId =
  | 'claude'
  | 'codex'
  | 'gemini'
  | 'cursor'
  | 'grok'
  | 'opencode'
  // Balance-shaped, not window-shaped: DeepSeek reports money left, not a
  // used-percentage. See QuotaBalance and the note on QuotaReading.balance.
  | 'deepseek'

export type ProviderId = BuiltinProviderId | (string & {})

/**
 * Why a provider has no number.
 *
 * - `ok` — a real reading.
 * - `not-installed` — the CLI is not on this machine.
 * - `logged-out` — installed, but no usable credential.
 * - `permission-required` — the OS blocked the credential read. On macOS this
 *   is the Keychain prompt being dismissed; the UI must offer a retry rather
 *   than showing an empty slot.
 * - `unsupported-platform` — this provider has no reader for the current OS.
 * - `error` — the read was attempted and failed.
 */
export type QuotaState =
  | 'ok'
  | 'not-installed'
  | 'logged-out'
  | 'permission-required'
  | 'unsupported-platform'
  | 'error'

/** Severity band driving the ring colour. Separate from the accent hue. */
export type QuotaSeverity = 'ok' | 'warn' | 'critical'

/**
 * Burn rate relative to the window clock: `hot` = used% is running ahead of
 * elapsed% (on pace to exhaust before reset); `ok` = at or behind the clock.
 */
export type UsagePace = 'ok' | 'hot'

/** One recorded usage sample, for trend sparklines. */
export interface UsageSample {
  /** ISO 8601 instant the sample was taken. */
  at: string
  /** ringPercent at that instant, 0–100. */
  percent: number
}

/** One rate-limit window (a 5-hour session, a rolling week, a billing month). */
export interface QuotaWindow {
  label: string
  /** 0–100, or null when genuinely unknown. */
  usedPercent: number | null
  /** ISO 8601 instant the window resets, or null when unknown. */
  resetsAt: string | null
  /**
   * How long this window runs, in ms — set ONLY when the provider told us,
   * never inferred.
   *
   * A reset instant says when a window ends, not how long it has been running,
   * and pace needs the length to know how far through it we are. `pace.ts`
   * used to recover the length from the label, which works for "5h" and
   * "Weekly" and is a coin-flip for "Billing period" — it guessed weekly
   * whenever the reset was near, so every monthly plan read as "burning fast"
   * for its final week. Where a provider hands over both ends of the period,
   * the length is a fact and belongs here; where it does not, this stays
   * undefined and pace declines to answer.
   */
  lengthMs?: number
}

export interface QuotaReading {
  providerId: ProviderId
  displayName: string
  /** Model the CLI is currently configured to use, when discoverable. */
  modelName: string | null
  state: QuotaState
  /** Short, user-facing explanation when `state` is not `ok`. */
  message: string | null
  session: QuotaWindow | null
  weekly: QuotaWindow | null
  /** The window the ring visualises — whichever is closest to exhaustion. */
  ringPercent: number | null
  severity: QuotaSeverity
  /** ISO 8601. When this reading was actually taken. */
  observedAt: string
  /**
   * True when this is a retained previous reading being shown because the
   * latest refresh failed. Retained for at most STALE_TTL_MS.
   */
  stale: boolean
  /**
   * Prepaid balance, for providers that report money left rather than a
   * used-percentage (DeepSeek, and gateway relays). When present the renderer
   * draws a balance bar instead of a ring, and `ringPercent` is null. This is
   * also the seam the Cost Meter backlog item builds on.
   */
  balance?: QuotaBalance | null
  /**
   * Burn rate: how usage is tracking against the window's clock. `hot` means
   * used% is meaningfully ahead of elapsed% — on pace to exhaust before the
   * reset. Null when it cannot be computed (no reset instant, no percentage).
   */
  pace?: UsagePace | null
  /**
   * Cost of the current window, once the Cost Meter backlog item lands.
   * Present in the type from the start so adding it later is additive only.
   */
  cost?: QuotaCost | null
  /**
   * Present only while this provider is being throttled (HTTP 429). A throttle
   * is not an outage: the provider answered, and asked us to wait. Ledge sends
   * it no request — not even from the manual Refresh button — before
   * `retryAt`.
   *
   * What a throttled provider shows is governed by the Honesty rule: a retained
   * `ok` reading is still shown, marked `stale` and for at most
   * `STALE_TTL_MS`; otherwise the reading is an `error` that says it is
   * rate-limited and when to look again. Never a number we did not read.
   *
   * A provider sets `retryAt` to the server's own hint (the `Retry-After`
   * header) or null when it gave none usable. The cache replaces it with the
   * instant the cooldown really ends, which is never earlier than the hint, so
   * what reaches the renderer is the true time to retry.
   */
  rateLimit?: QuotaRateLimit
}

export interface QuotaRateLimit {
  /** ISO 8601 instant before which no request goes out; null only inside a provider. */
  retryAt: string | null
}

/**
 * A prepaid balance. Amounts are exact decimal strings, never parsed into a
 * binary float — money must not lose a cent to IEEE-754.
 */
export interface QuotaBalance {
  /** `'credits'` is a unit-less token count (Antigravity), rendered "N credits". */
  currency: 'USD' | 'CNY' | 'credits'
  totalBalance: string
  grantedBalance: string | null
  toppedUpBalance: string | null
  /** The provider's own "is there enough to make a call" flag, when given. */
  isAvailable: boolean
}

export interface QuotaCost {
  currency: 'USD' | 'CNY' | 'credits'
  /** Spend since the current session/window began. */
  sessionAmount: number | null
  /** Spend since local midnight. */
  todayAmount: number | null
  /** Spend since the first of the local month. */
  monthAmount: number | null
  /**
   * True when the amounts come from real spend (a prepaid balance falling over
   * time). False for a flat subscription, where per-use cost is meaningless —
   * the UI then says "subscription" rather than a number.
   */
  meteredByToken: boolean
}

/** Per-model list price, USD per million tokens. */
export interface ModelPrice {
  model: string
  inputPerMtok: number
  outputPerMtok: number
  cacheReadPerMtok: number
  cacheWritePerMtok: number
}

export interface QuotaSnapshot {
  readings: QuotaReading[]
  /** ISO 8601 of the last completed refresh cycle. */
  lastUpdated: string
}

/** How long a failed refresh may keep showing the previous reading. */
export const STALE_TTL_MS = 5 * 60 * 1000

/** Map a used-percentage onto a severity band. */
export function severityFor(
  usedPercent: number | null,
  alertThreshold: number
): QuotaSeverity {
  if (usedPercent === null) return 'ok'
  if (usedPercent >= alertThreshold) return 'critical'
  if (usedPercent >= 50) return 'warn'
  return 'ok'
}
