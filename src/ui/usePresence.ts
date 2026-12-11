/**
 * Presence hooks — keep a thing rendered just long enough to animate out.
 *
 * React unmounts on the frame a condition turns false, which leaves CSS no
 * element to play an exit on. These hooks hold it for the length of the exit
 * token, flagged as `leaving` from the very first frame so the caller can make
 * it inert and `aria-hidden` immediately: the pixels may still be fading, but
 * focus, pointer and screen reader have already moved on.
 *
 * The wait is read from the stylesheet (`readDurationMs`), so it matches the
 * CSS exactly and is zero under either reduced-motion signal.
 */
import { useEffect, useState } from 'react'
import { presenceReducer, readDurationMs, type DurationToken, type PresencePhase } from '../design/motion'

export interface Presence {
  /** Render it at all. */
  mounted: boolean
  /** Rendered only to play its exit: inert, hidden from assistive tech. */
  leaving: boolean
}

export function usePresence(open: boolean, exitToken: DurationToken = '--bz-dur-fast'): Presence {
  const [phase, setPhase] = useState<PresencePhase>(open ? 'open' : 'closed')

  // Derived during render (React's sanctioned "adjust state on prop change"
  // pattern) rather than in an effect, so the leaving flag is already set on
  // the commit where `open` went false — not one frame later.
  let current = phase
  const next = presenceReducer(phase, { type: open ? 'show' : 'hide' })
  if (next !== phase) {
    current = next
    setPhase(next)
  }

  useEffect(() => {
    if (phase !== 'leaving') return
    const timer = setTimeout(
      () => setPhase((p) => presenceReducer(p, { type: 'exited' })),
      readDurationMs(exitToken)
    )
    return () => clearTimeout(timer)
  }, [phase, exitToken])

  return { mounted: current !== 'closed', leaving: current === 'leaving' }
}

/** Anything with a stable id. */
export interface Keyed {
  id: string
}

/**
 * The last non-null value. A sheet closes by its subject going null, but it
 * still has a few frames of exit to draw — with the subject it was showing,
 * not with an empty body. While `value` is non-null this is just `value`.
 */
export function useLatest<T>(value: T | null): T | null {
  const [kept, setKept] = useState<T | null>(value)
  if (value !== null && value !== kept) {
    setKept(value)
    return value
  }
  return value ?? kept
}

export interface PresenceEntry<T extends Keyed> {
  item: T
  leaving: boolean
}

/**
 * Merge a new list into the rendered one: items still present take their new
 * value; items that disappeared stay where they were, flagged `leaving`.
 * Exported for tests.
 */
export function mergePresence<T extends Keyed>(
  rendered: PresenceEntry<T>[],
  items: T[]
): PresenceEntry<T>[] {
  const live = new Set(items.map((item) => item.id))
  const out: PresenceEntry<T>[] = items.map((item) => ({ item, leaving: false }))
  rendered.forEach((entry, index) => {
    if (live.has(entry.item.id)) return
    out.splice(Math.min(index, out.length), 0, { item: entry.item, leaving: true })
  })
  return out
}

/** The list form of `usePresence`, for stacks like toasts. */
export function usePresenceList<T extends Keyed>(
  items: T[],
  exitToken: DurationToken = '--bz-dur-fast'
): PresenceEntry<T>[] {
  const [entries, setEntries] = useState<PresenceEntry<T>[]>(() =>
    items.map((item) => ({ item, leaving: false }))
  )
  const [source, setSource] = useState(items)

  let view = entries
  if (source !== items) {
    view = mergePresence(entries, items)
    setEntries(view)
    setSource(items)
  }

  useEffect(() => {
    const leavingIds = entries.filter((entry) => entry.leaving).map((entry) => entry.item.id)
    if (leavingIds.length === 0) return
    const timer = setTimeout(
      () =>
        setEntries((current) =>
          current.filter((entry) => !(entry.leaving && leavingIds.includes(entry.item.id)))
        ),
      readDurationMs(exitToken)
    )
    return () => clearTimeout(timer)
  }, [entries, exitToken])

  return view
}
