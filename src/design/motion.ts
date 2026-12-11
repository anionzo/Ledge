/**
 * Motion runtime — the JS half of the Design & Motion Playbook.
 *
 * CSS carries almost all of Ledge's motion, and reads every duration and curve
 * from `tokens.css`. This module is for the few things CSS cannot do: a spring
 * that keeps its velocity when its target moves mid-flight (the sliding
 * indicator), and reading the token clock from script so a component that has
 * to wait for an exit (a sheet, a toast, a fold) waits exactly as long as the
 * stylesheet animates — and not at all under reduced motion.
 *
 * Everything here is plain TypeScript with no DOM at import time, so the
 * physics and the reduced-motion short-circuit are unit-tested in node.
 */

// ── Reduced motion ─────────────────────────────────────────────────────────

/**
 * True when either reduced-motion signal is on: the OS media query, or the
 * in-app setting that `useThemeAttributes` stamps as `data-reduce-motion` on
 * <html>. Both have to be honoured — the in-app toggle exists precisely for
 * the machines where the OS one is not set.
 */
export function prefersReducedMotion(): boolean {
  if (typeof document === 'undefined') return false
  if (document.documentElement.getAttribute('data-reduce-motion') === 'true') return true
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches
}

/** Duration tokens script is allowed to wait on. */
export type DurationToken =
  | '--bz-dur-fast'
  | '--bz-dur-base'
  | '--bz-dur-slow'
  | '--bz-dur-travel'
  | '--bz-dur-glide'

/** Parse a CSS time (`120ms`, `0.12s`) to milliseconds; null when unparseable. */
export function parseCssTime(raw: string): number | null {
  const value = raw.trim()
  const match = /^(-?\d*\.?\d+)(ms|s)$/.exec(value)
  if (!match) return null
  const n = Number(match[1])
  if (!Number.isFinite(n)) return null
  return Math.max(0, match[2] === 's' ? n * 1000 : n)
}

/**
 * How long, in ms, the stylesheet will animate for a duration token right now.
 *
 * Read live from the computed style rather than mirrored as a TS constant, so
 * the stylesheet stays the single source of truth and the reduced-motion
 * blocks (which zero the tokens) reach script for free. Reduced motion is also
 * checked directly, so a token that failed to resolve can never make script
 * wait on an animation the user turned off. `fallback` only applies when there
 * is no stylesheet at all (tests, a detached document).
 */
export function readDurationMs(token: DurationToken, fallback = 0): number {
  if (prefersReducedMotion()) return 0
  if (typeof document === 'undefined' || typeof getComputedStyle !== 'function') return fallback
  const raw = getComputedStyle(document.documentElement).getPropertyValue(token)
  return parseCssTime(raw) ?? fallback
}

// ── Spring physics ─────────────────────────────────────────────────────────

export interface SpringConfig {
  stiffness: number
  damping: number
  mass: number
}

/**
 * The only two springs in the product.
 *
 * `glide` (zeta ~0.87) is near-critical: decisive, no visible bounce — the
 * sliding indicator, anything dragged. `pop` (zeta ~0.40) bounces ~25% and is
 * reserved for rare confirmations. Never use `pop` for a closing motion or for
 * anything that displays data.
 */
export const SPRING = {
  glide: { stiffness: 380, damping: 34, mass: 1 },
  pop: { stiffness: 500, damping: 18, mass: 1 }
} as const satisfies Record<string, SpringConfig>

export interface SpringState {
  /** Position. */
  x: number
  /** Velocity, units per second. */
  v: number
}

/**
 * Advance a damped spring by `dt` seconds toward `target`, in closed form.
 *
 * Analytic, not integrated: the same `dt` total lands on the same coordinate
 * whether it arrived as eight 60 Hz frames or sixteen 120 Hz ones, so a fast
 * display and a slow one settle identically and a dropped frame does not
 * inject energy.
 */
export function stepSpring(
  state: SpringState,
  target: number,
  dt: number,
  config: SpringConfig = SPRING.glide
): SpringState {
  if (!(dt > 0)) return { x: state.x, v: state.v }
  const { stiffness: k, damping: c, mass: m } = config
  const w0 = Math.sqrt(k / m)
  const zeta = c / (2 * Math.sqrt(k * m))
  const d0 = state.x - target
  const v0 = state.v

  let d: number
  let v: number
  if (zeta < 1) {
    const wd = w0 * Math.sqrt(1 - zeta * zeta)
    const decay = Math.exp(-zeta * w0 * dt)
    const cos = Math.cos(wd * dt)
    const sin = Math.sin(wd * dt)
    d = decay * (d0 * cos + ((v0 + zeta * w0 * d0) / wd) * sin)
    v = decay * (v0 * cos - ((zeta * w0 * v0 + w0 * w0 * d0) / wd) * sin)
  } else if (zeta === 1) {
    const decay = Math.exp(-w0 * dt)
    const b = v0 + w0 * d0
    d = (d0 + b * dt) * decay
    v = (v0 - w0 * b * dt) * decay
  } else {
    const root = Math.sqrt(zeta * zeta - 1)
    const r1 = -w0 * (zeta - root)
    const r2 = -w0 * (zeta + root)
    const c2 = (v0 - r1 * d0) / (r2 - r1)
    const c1 = d0 - c2
    const e1 = Math.exp(r1 * dt)
    const e2 = Math.exp(r2 * dt)
    d = c1 * e1 + c2 * e2
    v = c1 * r1 * e1 + c2 * r2 * e2
  }
  return { x: target + d, v }
}

/** Close enough to stop animating and snap: sub-pixel and nearly still. */
export function springSettled(state: SpringState, target: number, epsilon = 0.25): boolean {
  return Math.abs(state.x - target) < epsilon && Math.abs(state.v) < epsilon * 20
}

/** Longest step one frame may take; a stalled tab resumes, it does not jump. */
export const MAX_FRAME_DT = 1 / 20

export interface SpringDriverOptions {
  from: number[]
  to: number[]
  /** Starting velocities, per channel; zero when omitted. */
  velocity?: number[]
  config?: SpringConfig
  /** Reduced motion: no frames at all, the first and only update is the target. */
  reduced: boolean
  onUpdate: (values: number[], velocities: number[]) => void
  onSettle?: () => void
  /** Injected for tests; default `requestAnimationFrame` / `cancelAnimationFrame`. */
  raf?: (callback: (now: number) => void) => number
  caf?: (handle: number) => void
}

/**
 * Run one multi-channel spring to rest and return a cancel function.
 *
 * Channels share a clock so x, y and width arrive together. Under reduced
 * motion it does not schedule a single frame: it writes the target
 * synchronously and settles — the "jump straight to the end" the Playbook
 * requires of every JS-driven motion.
 */
export function runSpring(options: SpringDriverOptions): () => void {
  const { from, to, config = SPRING.glide, reduced, onUpdate, onSettle } = options
  const zeros = to.map(() => 0)

  if (reduced) {
    onUpdate(to.slice(), zeros)
    onSettle?.()
    return () => {}
  }

  const raf =
    options.raf ?? ((cb: (now: number) => void) => requestAnimationFrame(cb))
  const caf = options.caf ?? ((handle: number) => cancelAnimationFrame(handle))

  let states: SpringState[] = to.map((_, i) => ({
    x: from[i] ?? to[i] ?? 0,
    v: options.velocity?.[i] ?? 0
  }))
  let last: number | null = null
  let handle: number | null = null
  let cancelled = false

  const frame = (now: number): void => {
    if (cancelled) return
    const dt = last === null ? 0 : Math.min(MAX_FRAME_DT, Math.max(0, (now - last) / 1000))
    last = now
    states = states.map((s, i) => stepSpring(s, to[i] ?? 0, dt, config))
    const done = states.every((s, i) => springSettled(s, to[i] ?? 0))
    if (done) {
      onUpdate(to.slice(), zeros)
      handle = null
      onSettle?.()
      return
    }
    onUpdate(
      states.map((s) => s.x),
      states.map((s) => s.v)
    )
    handle = raf(frame)
  }

  handle = raf(frame)
  return () => {
    cancelled = true
    if (handle !== null) caf(handle)
    handle = null
  }
}

/**
 * How far the leading edge of a sliding indicator stretches at velocity `v`
 * (px/s): proportional to speed, capped at 15% of the pill's own size so a
 * fast flick reads as momentum, never as the pill changing shape.
 */
export function indicatorStretch(size: number, v: number): number {
  if (!(size > 0)) return 0
  return Math.min(size * 0.15, Math.abs(v) * 0.006)
}

// ── Presence ───────────────────────────────────────────────────────────────

/**
 * The three states of anything that animates out before it unmounts.
 *
 * `leaving` is still rendered — so it can play its exit — but is already
 * inert and hidden from assistive tech: ARIA and focus change at frame 0, the
 * pixels catch up over the exit duration.
 */
export type PresencePhase = 'closed' | 'open' | 'leaving'

export type PresenceEvent = { type: 'show' } | { type: 'hide' } | { type: 'exited' }

export function presenceReducer(phase: PresencePhase, event: PresenceEvent): PresencePhase {
  switch (event.type) {
    case 'show':
      return 'open'
    case 'hide':
      // Hiding something that is not shown is a no-op, not an exit animation.
      return phase === 'open' ? 'leaving' : phase
    case 'exited':
      // A late timer from an exit that was interrupted by a re-open must not
      // unmount the thing that is now open again.
      return phase === 'leaving' ? 'closed' : phase
  }
}
