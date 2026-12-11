/**
 * Odometer planning — which glyphs of a changing figure roll, and which way.
 *
 * Pure so it can be pinned by tests: the component only renders the plan.
 *
 * Rules (Playbook §6.4.4):
 *   - digits are keyed from the units end (`d0`, `d1`, ...), so "9%" -> "10%"
 *     keeps the units digit in the same slot and only adds a new leading one;
 *   - a rise rolls up, a fall rolls down; carries ripple right-to-left, one
 *     step per changed digit (the CSS turns the step into a token delay);
 *   - nothing rolls on the first render, when the text did not change, or
 *     under reduced motion — the plan is simply static.
 */

export type OdometerDirection = 'up' | 'down'

export interface OdometerGlyph {
  /** Stable React key: `d<n>` for the n-th digit from the right, `c<n>` otherwise. */
  key: string
  char: string
  /** The digit this slot showed before, when it rolls. */
  prev?: string
  dir?: OdometerDirection
  /** Carry step: 0 for the right-most rolling digit, 1 for the next, ... */
  step?: number
}

const isDigit = (ch: string): boolean => ch >= '0' && ch <= '9'

/** Digits of `text`, right-most first. */
function digitsFromRight(text: string): string[] {
  const out: string[] = []
  for (let i = text.length - 1; i >= 0; i--) {
    const ch = text[i] as string
    if (isDigit(ch)) out.push(ch)
  }
  return out
}

/**
 * Compare two figures by their digit strings. Locale formatting (separators,
 * a `%` before or after, a currency prefix) is ignored; the same formatter
 * produced both strings, so equal digit counts mean equal decimal places.
 */
function compareDigits(prev: string[], next: string[]): number {
  if (prev.length !== next.length) return next.length - prev.length
  for (let i = next.length - 1; i >= 0; i--) {
    const a = prev[i] as string
    const b = next[i] as string
    if (a !== b) return b > a ? 1 : -1
  }
  return 0
}

/** A plan with nothing moving: what first render and reduced motion get. */
export function staticPlan(text: string): OdometerGlyph[] {
  const glyphs: OdometerGlyph[] = []
  let digit = 0
  let other = 0
  for (let i = text.length - 1; i >= 0; i--) {
    const ch = text[i] as string
    glyphs.push({ key: isDigit(ch) ? `d${digit++}` : `c${other++}`, char: ch })
  }
  return glyphs.reverse()
}

export function planOdometer(
  prev: string | null,
  next: string,
  reduced: boolean
): OdometerGlyph[] {
  const plan = staticPlan(next)
  if (prev === null || reduced || prev === next) return plan

  const before = digitsFromRight(prev)
  const after = digitsFromRight(next)
  const cmp = compareDigits(before, after)
  if (cmp === 0) return plan
  const dir: OdometerDirection = cmp > 0 ? 'up' : 'down'

  let step = 0
  // Assign carry steps right-to-left over the digits that actually changed.
  for (let i = plan.length - 1; i >= 0; i--) {
    const glyph = plan[i] as OdometerGlyph
    if (!glyph.key.startsWith('d')) continue
    const index = Number(glyph.key.slice(1))
    const old = before[index]
    // A brand-new leading digit has nothing to roll from; it just appears.
    if (old === undefined || old === glyph.char) continue
    glyph.prev = old
    glyph.dir = dir
    glyph.step = step++
  }
  return plan
}
